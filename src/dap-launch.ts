import type { ChildProcess } from "node:child_process";

const DAP_LISTENING_RE = /listening on tcp:(?:\[[^\]]+\]|[^\s:]+):(\d+)(?:\s|$)/i;
const PART_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_RE = /^[^\s\x00-\x1f]+$/;

export type SteppingGranularity = "statement" | "line" | "instruction";

export interface DapLaunchConfig {
  part?: unknown;
  port?: unknown;
  history?: unknown;
  cpu1?: unknown;
  boardProfile?: unknown;
  cwd?: unknown;
}

export interface DapAttachConfig {
  host?: unknown;
  port?: unknown;
}

function parseLaunchPort(raw: unknown): number {
  const port = raw === undefined || raw === null ? 0 : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid DAP launch port: ${String(raw)} (expected integer 0..65535)`);
  }
  return port;
}

function parseAttachPort(raw: unknown): number {
  const port = raw === undefined || raw === null ? 4711 : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DAP attach port: ${String(raw)} (expected integer 1..65535)`);
  }
  return port;
}

function parseHistory(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 0xffff_ffff) {
    throw new Error(`Invalid DAP history frame count: ${String(raw)} (expected non-negative uint32 integer)`);
  }
  return raw;
}

function parseOptionalString(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error(`Invalid DAP ${label}: expected string`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function validateAttachConfig(cfg: DapAttachConfig): { host: string; port: number } {
  const port = parseAttachPort(cfg.port);
  const hostRaw = cfg.host === undefined || cfg.host === null ? "127.0.0.1" : cfg.host;
  if (typeof hostRaw !== "string" || !HOST_RE.test(hostRaw.trim())) {
    throw new Error(`Invalid DAP attach host: ${String(hostRaw)}`);
  }
  return { host: hostRaw.trim(), port };
}

/**
 * Build CLI arguments for:
 * `ra8_emulator dap [--part NAME] [--history N] [--cpu1 IMAGE] [--board-profile PATH] PORT`
 */
export function buildDapArgs(cfg: DapLaunchConfig): string[] {
  const args: string[] = ["dap"];
  const part = parseOptionalString(cfg.part, "part");
  if (part) {
    if (!PART_NAME_RE.test(part)) {
      throw new Error(`Invalid DAP part: ${part}`);
    }
    args.push("--part", part);
  }
  const history = parseHistory(cfg.history);
  if (history !== null && history > 0) args.push("--history", String(history));
  const cpu1 = parseOptionalString(cfg.cpu1, "cpu1");
  if (cpu1) args.push("--cpu1", cpu1);
  const boardProfile = parseOptionalString(cfg.boardProfile, "boardProfile");
  if (boardProfile) args.push("--board-profile", boardProfile);
  args.push(String(parseLaunchPort(cfg.port)));
  return args;
}

export function normalizeGranularity(raw: unknown): SteppingGranularity | undefined {
  if (raw === "statement" || raw === "line" || raw === "instruction") {
    return raw;
  }
  return undefined;
}

/**
 * Build DAP `stepBack` request arguments.
 * Omits `granularity` by default so `ra8_emulator dap` uses statement-level stepping.
 * Safely ignores non-granularity arguments (such as VS Code context menu objects).
 */
export function buildStepBackArgs(
  threadId: number,
  granularity?: unknown
): { threadId: number; granularity?: SteppingGranularity } {
  const normalized = normalizeGranularity(granularity);
  return normalized ? { threadId, granularity: normalized } : { threadId };
}

export function parseDapListeningPort(line: string): number | null {
  const match = DAP_LISTENING_RE.exec(line);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/**
 * Gracefully terminate a child DAP process (`SIGTERM`), escalating to `SIGKILL`
 * after `graceMs` if it does not exit.
 */
export function terminateProcess(
  proc: Pick<ChildProcess, "kill" | "once" | "off" | "exitCode" | "signalCode">,
  graceMs = 1500
): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    proc.off("exit", onExit);
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
    }
  }, graceMs);
  if (typeof timer.unref === "function") timer.unref();
  const onExit = () => clearTimeout(timer);
  proc.once("exit", onExit);
}

/**
 * Wait for `ra8_emulator dap` to print its complete newline-terminated readiness
 * line on stderr instead of opening a TCP probe socket (which would consume its
 * single `accept()` call).
 */
export function waitForDapReady(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    let done = false;
    let buf = "";
    let stderrTail = "";
    const stderr = proc.stderr;

    const cleanup = () => {
      clearTimeout(timer);
      proc.off("error", onError);
      proc.off("exit", onExit);
      if (stderr) stderr.off("data", onData);
    };

    const finishOk = (port: number) => {
      if (done) return;
      done = true;
      cleanup();
      stderr?.resume();
      resolve(port);
    };

    const finishErr = (err: Error) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };

    const onError = (err: Error) =>
      finishErr(new Error(`Failed to launch ra8_emulator dap: ${err.message}`));

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      const detail = stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(
        new Error(`ra8_emulator dap exited early (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`)
      );
    };

    const checkCompleteLine = (line: string): boolean => {
      const parsed = parseDapListeningPort(line);
      if (parsed !== null) {
        finishOk(parsed);
        return true;
      }
      if (/listening on tcp:/i.test(line) && requestedPort > 0 && requestedPort <= 65535) {
        finishOk(requestedPort);
        return true;
      }
      return false;
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-512);
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (checkCompleteLine(line)) return;
      }
    };

    const timer = setTimeout(() => {
      const detail = stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(new Error(`Timed out waiting for ra8_emulator dap on port ${requestedPort}${suffix}`));
    }, timeoutMs);

    proc.once("error", onError);
    proc.once("exit", onExit);
    if (stderr) stderr.on("data", onData);
    else finishErr(new Error("ra8_emulator dap must be spawned with piped stderr"));
  });
}
