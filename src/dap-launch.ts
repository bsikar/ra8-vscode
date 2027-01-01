import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isLoopbackHostname } from "./wire";

const DAP_LISTENING_RE = /listening on tcp:(\[[^\]]+\]|[^\s:]+):(\d+)(?:\s|$)/i;
const DAP_ERROR_LINE_RE = /\b(?:failed|error|cannot|unable|refused|addressinuse)\b/i;
const PART_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_RE = /^[^\s\x00-\x1f]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const MAX_STDERR_LINE_BUF = 16_384;
const MAX_STDERR_TAIL = 512;

const KNOWN_LAUNCH_KEYS = new Set([
  "type",
  "request",
  "name",
  "program",
  "part",
  "history",
  "historyFrames",
  "cpu1",
  "boardProfile",
  "cwd",
  "port",
  "stopOnEntry",
  "emulatorPath",
  "noDebug",
  "preLaunchTask",
  "postDebugTask",
  "presentation",
  "internalConsoleOptions",
  "suppressMultipleSessionWarning",
  "serverReadyAction",
]);

const KNOWN_ATTACH_KEYS = new Set([
  "type",
  "request",
  "name",
  "host",
  "port",
  "stopOnEntry",
  "preLaunchTask",
  "postDebugTask",
  "presentation",
  "internalConsoleOptions",
  "suppressMultipleSessionWarning",
]);

export type SteppingGranularity = "statement" | "line" | "instruction";

export type DapExitKind = "legacy-unsupported-flags" | "usage-error" | "exit";

export interface DapExitClassification {
  kind: DapExitKind;
  unsupportedFlags: string[];
  canRetryWithoutHistory: boolean;
  hint?: string;
}

export class DapLaunchError extends Error {
  public readonly exitCode: number | null;
  public readonly signal: NodeJS.Signals | null;
  public readonly stderr: string;
  public readonly kind: DapExitKind;
  public readonly unsupportedFlags: string[];
  public readonly canRetryWithoutHistory: boolean;

  public constructor(
    message: string,
    info: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
      kind: DapExitKind;
      unsupportedFlags: string[];
      canRetryWithoutHistory: boolean;
    }
  ) {
    super(message);
    this.name = "DapLaunchError";
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.stderr = info.stderr;
    this.kind = info.kind;
    this.unsupportedFlags = info.unsupportedFlags;
    this.canRetryWithoutHistory = info.canRetryWithoutHistory;
  }
}

const DAP_USAGE_RE = /usage:\s+ra8_emulator\s+dap\b/i;
const EXTENDED_DAP_FLAGS = ["--history", "--cpu1", "--board-profile"] as const;
const FLAG_TO_LAUNCH_OPTION: Record<string, string> = {
  "--history": '"history"',
  "--cpu1": '"cpu1"',
  "--board-profile": '"boardProfile"',
};

export interface DapLaunchConfig {
  part?: unknown;
  port?: unknown;
  history?: unknown;
  historyFrames?: unknown;
  cpu1?: unknown;
  boardProfile?: unknown;
  cwd?: unknown;
  image?: unknown;
}

export interface StepBackArgsOptions {
  /** Force `"instruction"` granularity for legacy `ra8_emulator` builds that reject statement stepping. */
  instructionOnly?: boolean;
}

export interface DapAttachConfig {
  host?: unknown;
  port?: unknown;
}

export interface DapEndpoint {
  host: string;
  port: number;
}

/**
 * Expand leading `~`, `~/...`, or `~\...` to the user's home directory.
 */
export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function isLoopbackHost(host: string): boolean {
  return isLoopbackHostname(host);
}

/**
 * Surrogate-pair-safe tail slice so multi-byte UTF-8 / astral characters
 * are never split into an orphaned low surrogate when truncating diagnostics.
 */
export function safeTailSlice(text: string, maxUnits = MAX_STDERR_TAIL): string {
  if (text.length <= maxUnits) return text;
  let start = text.length - maxUnits;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start++;
  }
  return text.slice(start);
}

export function findUnknownConfigKeys(
  cfg: Record<string, unknown>,
  request: "launch" | "attach"
): string[] {
  const allowed = request === "attach" ? KNOWN_ATTACH_KEYS : KNOWN_LAUNCH_KEYS;
  return Object.keys(cfg).filter((k) => !k.startsWith("__") && !allowed.has(k));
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

function parseOptionalPathArg(raw: unknown, label: string): string | null {
  const val = parseOptionalString(raw, label);
  if (!val) return null;
  const expanded = expandHomePath(val);
  if (expanded.startsWith("-") || CONTROL_CHAR_RE.test(expanded)) {
    throw new Error(`Invalid DAP ${label}: path must not start with '-' or contain control characters`);
  }
  return expanded;
}

export function validateAttachConfig(
  cfg: DapAttachConfig,
  opts?: { trusted?: boolean }
): { host: string; port: number } {
  const port = parseAttachPort(cfg.port);
  const hostRaw = cfg.host === undefined || cfg.host === null ? "127.0.0.1" : cfg.host;
  if (typeof hostRaw !== "string" || !HOST_RE.test(hostRaw.trim())) {
    throw new Error(`Invalid DAP attach host: ${String(hostRaw)}`);
  }
  const host = hostRaw.trim();
  if (opts?.trusted === false && !isLoopbackHost(host)) {
    throw new Error(
      `Attaching to non-loopback DAP host "${host}" requires a trusted workspace (restricted to 127.0.0.1, localhost, or ::1 in Restricted Mode)`
    );
  }
  return { host, port };
}

/**
 * Build CLI arguments for:
 * `ra8_emulator dap [--part NAME] [--history N] [--cpu1 IMAGE] [--board-profile PATH] PORT [IMAGE]`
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
  const rawHistory = cfg.history !== undefined ? cfg.history : cfg.historyFrames;
  const history = parseHistory(rawHistory);
  if (history !== null && history > 0) args.push("--history", String(history));
  const cpu1 = parseOptionalPathArg(cfg.cpu1, "cpu1");
  if (cpu1) args.push("--cpu1", cpu1);
  const boardProfile = parseOptionalPathArg(cfg.boardProfile, "boardProfile");
  if (boardProfile) args.push("--board-profile", boardProfile);
  args.push(String(parseLaunchPort(cfg.port)));
  const image = parseOptionalPathArg(cfg.image, "image");
  if (image) args.push(image);
  return args;
}

/**
 * Return extended DAP CLI flags (`--history`, `--cpu1`, `--board-profile`) present in `args`.
 */
export function getExtendedDapFlags(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const flag of EXTENDED_DAP_FLAGS) {
    if (args.includes(flag)) found.push(flag);
  }
  return found;
}

/**
 * Remove `--history <N>` from a DAP argv array while preserving all other flags and positional args.
 */
export function stripHistoryDapArg(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--history") {
      i++;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

/**
 * True when `stderr` contains the legacy `ra8_emulator dap` usage line that omits
 * `--history`, `--cpu1`, and `--board-profile`.
 */
export function isLegacyDapUsage(stderr: string): boolean {
  if (!DAP_USAGE_RE.test(stderr)) return false;
  return (
    !stderr.includes("--history") &&
    !stderr.includes("--cpu1") &&
    !stderr.includes("--board-profile")
  );
}

/**
 * Classify an early `ra8_emulator dap` process exit so callers can surface
 * actionable diagnostics or recover cleanly from legacy CLI flag rejections.
 */
export function classifyDapExit(
  stderr: string,
  args?: readonly string[]
): DapExitClassification {
  const extended = args ? getExtendedDapFlags(args) : [];
  if (isLegacyDapUsage(stderr) && extended.length > 0) {
    const optionNames = extended.map((f) => FLAG_TO_LAUNCH_OPTION[f] ?? f).join(", ");
    return {
      kind: "legacy-unsupported-flags",
      unsupportedFlags: extended,
      canRetryWithoutHistory: extended.length === 1 && extended[0] === "--history",
      hint: `Installed ra8_emulator does not support ${extended.join(", ")}. Update ra8_emulator or remove ${optionNames} from launch.json.`,
    };
  }
  if (DAP_USAGE_RE.test(stderr)) {
    const hasCpu1 = extended.includes("--cpu1");
    return {
      kind: "usage-error",
      unsupportedFlags: [],
      canRetryWithoutHistory: false,
      hint: hasCpu1
        ? 'Verify that "part" is a valid dual-core target (such as ra8d2, ra8p1, or hx6538) when using "cpu1", and check launch.json options.'
        : 'Verify that "part" and all launch.json options are supported by your ra8_emulator build.',
    };
  }
  return {
    kind: "exit",
    unsupportedFlags: [],
    canRetryWithoutHistory: false,
  };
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
 * When `opts.instructionOnly` is true (legacy builds that reject statement stepping),
 * forces `granularity: "instruction"`.
 * Safely ignores non-granularity arguments (such as VS Code context menu objects).
 */
export function buildStepBackArgs(
  threadId: number,
  granularity?: unknown,
  opts?: StepBackArgsOptions
): { threadId: number; granularity?: SteppingGranularity } {
  if (opts?.instructionOnly) {
    return { threadId, granularity: "instruction" };
  }
  const normalized = normalizeGranularity(granularity);
  return normalized ? { threadId, granularity: normalized } : { threadId };
}

export function parseDapListeningEndpoint(line: string): DapEndpoint | null {
  if (DAP_ERROR_LINE_RE.test(line)) return null;
  const match = DAP_LISTENING_RE.exec(line);
  if (!match) return null;
  const rawHost = match[1]!;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!HOST_RE.test(host)) return null;
  return { host, port };
}

export function parseDapListeningPort(line: string): number | null {
  return parseDapListeningEndpoint(line)?.port ?? null;
}

/**
 * Gracefully terminate a child DAP process (`SIGTERM`), escalating to `SIGKILL`
 * after `graceMs` if it does not exit. Registers the `exit` listener before
 * calling `kill()` so synchronous exits or failed kills never leak timers.
 */
export function terminateProcess(
  proc: Pick<ChildProcess, "kill" | "once" | "off" | "exitCode" | "signalCode">,
  graceMs = 1500
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      proc.off("exit", onExit);
      resolve();
    };

    const onExit = () => finish();

    // Register exit handler BEFORE invoking kill() to avoid missing synchronous exits.
    proc.once("exit", onExit);

    let killed = false;
    try {
      killed = proc.kill("SIGTERM") !== false;
    } catch {
      finish();
      return;
    }

    if (settled || !killed || proc.exitCode !== null || proc.signalCode !== null) {
      finish();
      return;
    }

    timer = setTimeout(() => {
      timer = null;
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore already-exited child.
        }
      }
      finish();
    }, graceMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * Wait for `ra8_emulator dap` to print its complete newline-terminated readiness
 * line on stderr instead of opening a TCP probe socket (which would consume its
 * single `accept()` call).
 */
export function waitForDapEndpoint(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs: number,
  opts?: { keepStderrOpen?: boolean; args?: readonly string[] }
): Promise<DapEndpoint> {
  return new Promise((resolve, reject) => {
    let done = false;
    let buf = "";
    let stderrTail = "";
    const decoder = new StringDecoder("utf8");
    const stderr = proc.stderr;

    const cleanup = () => {
      clearTimeout(timer);
      proc.off("error", onError);
      proc.off("exit", onExit);
      if (stderr) stderr.off("data", onData);
    };

    const finishOk = (endpoint: DapEndpoint) => {
      if (done) return;
      done = true;
      cleanup();
      if (!opts?.keepStderrOpen) {
        stderr?.resume();
      }
      resolve(endpoint);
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
      const remaining = decoder.end();
      if (remaining) stderrTail = safeTailSlice(stderrTail + remaining, MAX_STDERR_TAIL);
      const detail = stderrTail.trim();
      const classified = classifyDapExit(detail, opts?.args);
      const suffix = detail ? `: ${detail}` : "";
      const hintSuffix = classified.hint ? ` (${classified.hint})` : "";
      finishErr(
        new DapLaunchError(
          `ra8_emulator dap exited early (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}${hintSuffix}`,
          {
            exitCode: code,
            signal: sig,
            stderr: detail,
            kind: classified.kind,
            unsupportedFlags: classified.unsupportedFlags,
            canRetryWithoutHistory: classified.canRetryWithoutHistory,
          }
        )
      );
    };

    const checkCompleteLine = (line: string): boolean => {
      const parsed = parseDapListeningEndpoint(line);
      if (parsed !== null) {
        finishOk(parsed);
        return true;
      }
      return false;
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (!text) return;
      stderrTail = safeTailSlice(stderrTail + text, MAX_STDERR_TAIL);
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      if (buf.length > MAX_STDERR_LINE_BUF) {
        buf = safeTailSlice(buf, MAX_STDERR_LINE_BUF);
      }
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

export async function waitForDapReady(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs: number
): Promise<number> {
  const endpoint = await waitForDapEndpoint(proc, requestedPort, timeoutMs);
  return endpoint.port;
}
