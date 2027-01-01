import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { expandHomePath, isLoopbackHost, safeTailSlice, terminateProcess } from "./dap-launch";

export const DEFAULT_PROBE_BIN = "ra8_probe";
export const DEFAULT_PROBE_GDB_HOST = "127.0.0.1";
export const DEFAULT_PROBE_GDB_PORT = 2331;
export const DEFAULT_PROBE_SPEED_KHZ = 1000;

export const SUPPORTED_PROBE_TARGETS = ["ra8d2", "ra8p1", "ra8e1", "ra4t1"] as const;

export const ProbeExitCode = {
  Ok: 0,
  Error: 1,
  Usage: 2,
  SafetyRefused: 3,
  ProbeNotFound: 4,
  VerifyFailed: 5,
  Timeout: 6,
} as const;

const TARGET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const HOST_RE = /^[^\s\x00-\x1f]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const GDB_LISTENING_RE =
  /gdb:\s+listening on\s+(\[[^\]]+\]|[^\s]+):(\d+)(?:\s+\(target=([A-Za-z0-9._-]+)\))?(?:\s|$)/i;
const GDB_ERROR_LINE_RE = /\b(?:failed|error|cannot|unable|refused|addressinuse)\b/i;
const MAX_LINE_BUF = 16_384;
const MAX_DIAG_TAIL = 512;
const MAX_CAPTURE_BYTES = 1024 * 1024;

export interface ProbeEntry {
  vid: string;
  pid: string;
  serial: string;
  transport: string;
  product: string;
  vcom_path: string | null;
}

export interface ProbeListReceipt {
  status: string;
  count: number;
  probes: ProbeEntry[];
}

export interface ProbeFlashReceipt {
  status: string;
  target: string;
  format: string;
  sha256: string;
  segments: number;
  bytes: number;
  stripped_segments: number;
  stripped_bytes: number;
  verified: boolean;
  reset: boolean;
  running: boolean;
}

export interface ProbeFlashConfig {
  image: unknown;
  target: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  verify?: unknown;
  reset?: unknown;
  run?: unknown;
  halt?: unknown;
  json?: unknown;
}

export interface ProbeGdbConfig {
  host?: unknown;
  port?: unknown;
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  once?: unknown;
  json?: unknown;
}

export interface ProbeGdbEndpoint {
  host: string;
  port: number;
  target?: string;
}

export class ProbeCliError extends Error {
  public readonly exitCode: number | null;
  public readonly signal: NodeJS.Signals | null;
  public readonly stdout: string;
  public readonly stderr: string;
  public readonly reason: string;

  public constructor(
    message: string,
    info: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout?: string;
      stderr?: string;
      reason: string;
    }
  ) {
    super(message);
    this.name = "ProbeCliError";
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.stdout = info.stdout ?? "";
    this.stderr = info.stderr ?? "";
    this.reason = info.reason;
  }
}

export function formatProbeExitReason(code: number | null): string {
  switch (code) {
    case ProbeExitCode.Ok:
      return "ok";
    case ProbeExitCode.Error:
      return "runtime, SWD protocol, or target health error";
    case ProbeExitCode.Usage:
      return "invalid CLI arguments";
    case ProbeExitCode.SafetyRefused:
      return "safety fence refused write to protected Option-Setting, OTP, ARC, or DLM region";
    case ProbeExitCode.ProbeNotFound:
      return "no probe found, duplicate serial, or multiple probes attached without --serial";
    case ProbeExitCode.VerifyFailed:
      return "readback verification mismatch";
    case ProbeExitCode.Timeout:
      return "SWD connection or target operation timed out";
    default:
      return code === null ? "terminated by signal" : `exit code ${code}`;
  }
}

function parseOptionalString(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new Error(`Invalid ra8_probe ${label}: expected string`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseRequiredPath(raw: unknown, label: string): string {
  const val = parseOptionalString(raw, label);
  if (!val) {
    throw new Error(`Missing ra8_probe ${label}`);
  }
  const expanded = expandHomePath(val);
  if (expanded.startsWith("-") || CONTROL_CHAR_RE.test(expanded)) {
    throw new Error(`Invalid ra8_probe ${label}: path must not start with '-' or contain control characters`);
  }
  return expanded;
}

function parseTarget(raw: unknown, required: boolean): string | null {
  const val = parseOptionalString(raw, "target");
  if (!val) {
    if (required) throw new Error("Missing ra8_probe target");
    return null;
  }
  if (!TARGET_NAME_RE.test(val)) {
    throw new Error(`Invalid ra8_probe target: ${val}`);
  }
  return val;
}

function parseSerial(raw: unknown): string | null {
  const val = parseOptionalString(raw, "serial");
  if (!val) return null;
  if (!SERIAL_RE.test(val)) {
    throw new Error(`Invalid ra8_probe serial: ${val}`);
  }
  return val;
}

function parseSpeedKhz(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const speed = Number(raw);
  if (!Number.isInteger(speed) || speed < 1 || speed > 50_000) {
    throw new Error(`Invalid ra8_probe SWD speed: ${String(raw)} (expected integer 1..50000 kHz)`);
  }
  return speed;
}

function parseGdbPort(raw: unknown): number {
  const port = raw === undefined || raw === null || raw === "" ? DEFAULT_PROBE_GDB_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ra8_probe gdb port: ${String(raw)} (expected integer 0..65535)`);
  }
  return port;
}

function parseGdbHost(raw: unknown, trusted?: boolean): string {
  const hostRaw = raw === undefined || raw === null || raw === "" ? DEFAULT_PROBE_GDB_HOST : raw;
  if (typeof hostRaw !== "string" || !HOST_RE.test(hostRaw.trim())) {
    throw new Error(`Invalid ra8_probe gdb host: ${String(hostRaw)}`);
  }
  const host = hostRaw.trim();
  if (host.startsWith("-")) {
    throw new Error(`Invalid ra8_probe gdb host: ${host}`);
  }
  if (trusted === false && !isLoopbackHost(host)) {
    throw new Error(
      `Binding ra8_probe gdb to non-loopback host "${host}" requires a trusted workspace (use 127.0.0.1, localhost, or ::1)`
    );
  }
  return host;
}

/**
 * Build CLI arguments for `ra8_probe list --json`.
 */
export function buildProbeListArgs(): string[] {
  return ["list", "--json"];
}

/**
 * Build CLI arguments for:
 * `ra8_probe flash <IMAGE> --target <TARGET> [--serial <SERIAL>] [--speed <KHZ>] [--verify|--no-verify] [--reset] [--run|--halt] [--json]`
 */
export function buildProbeFlashArgs(cfg: ProbeFlashConfig): string[] {
  const image = parseRequiredPath(cfg.image, "image");
  const target = parseTarget(cfg.target, true)!;
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);

  const args: string[] = ["flash", image, "--target", target];
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));

  if (cfg.verify === false) {
    args.push("--no-verify");
  } else if (cfg.verify !== undefined) {
    args.push("--verify");
  }
  if (cfg.reset === true) args.push("--reset");
  if (cfg.halt === true) {
    args.push("--halt");
  } else if (cfg.run === true) {
    args.push("--run");
  }
  if (cfg.json === true) args.push("--json");
  return args;
}

/**
 * Build CLI arguments for:
 * `ra8_probe gdb --host <HOST> --port <PORT> [--target <TARGET>] [--serial <SERIAL>] [--speed <KHZ>] [--once] [--json]`
 */
export function buildProbeGdbArgs(cfg: ProbeGdbConfig, opts?: { trusted?: boolean }): string[] {
  const host = parseGdbHost(cfg.host, opts?.trusted);
  const port = parseGdbPort(cfg.port);
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);

  const args: string[] = ["gdb", "--host", host, "--port", String(port)];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (cfg.once === true) args.push("--once");
  if (cfg.json === true) args.push("--json");
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractLastJsonLine(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error("Empty JSON output from ra8_probe");
  }
  return lines[lines.length - 1]!;
}

/**
 * Parse single-line JSON output from `ra8_probe list --json`.
 */
export function parseProbeListJson(stdout: string): ProbeListReceipt {
  let raw: unknown;
  try {
    raw = JSON.parse(extractLastJsonLine(stdout));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON from ra8_probe list --json: ${msg}`);
  }
  if (!isRecord(raw) || typeof raw["status"] !== "string" || !Array.isArray(raw["probes"])) {
    throw new Error("Unexpected ra8_probe list --json schema");
  }
  const probes: ProbeEntry[] = [];
  for (const item of raw["probes"]) {
    if (!isRecord(item)) throw new Error("Invalid probe entry in ra8_probe list --json");
    const vid = item["vid"];
    const pid = item["pid"];
    const serial = item["serial"];
    const transport = item["transport"];
    const product = item["product"];
    const vcom = item["vcom_path"];
    if (
      typeof vid !== "string" ||
      typeof pid !== "string" ||
      typeof serial !== "string" ||
      typeof transport !== "string" ||
      typeof product !== "string" ||
      (vcom !== undefined && vcom !== null && typeof vcom !== "string")
    ) {
      throw new Error("Malformed probe fields in ra8_probe list --json");
    }
    probes.push({
      vid,
      pid,
      serial,
      transport,
      product,
      vcom_path: typeof vcom === "string" ? vcom : null,
    });
  }
  const count = typeof raw["count"] === "number" ? raw["count"] : probes.length;
  return {
    status: raw["status"],
    count,
    probes,
  };
}

/**
 * Parse single-line JSON receipt from `ra8_probe flash --json`.
 */
export function parseProbeFlashJson(stdout: string): ProbeFlashReceipt {
  let raw: unknown;
  try {
    raw = JSON.parse(extractLastJsonLine(stdout));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON from ra8_probe flash --json: ${msg}`);
  }
  if (
    !isRecord(raw) ||
    typeof raw["status"] !== "string" ||
    typeof raw["target"] !== "string" ||
    typeof raw["format"] !== "string" ||
    typeof raw["sha256"] !== "string" ||
    typeof raw["segments"] !== "number" ||
    typeof raw["bytes"] !== "number" ||
    typeof raw["stripped_segments"] !== "number" ||
    typeof raw["stripped_bytes"] !== "number" ||
    typeof raw["verified"] !== "boolean" ||
    typeof raw["reset"] !== "boolean" ||
    typeof raw["running"] !== "boolean"
  ) {
    throw new Error("Unexpected ra8_probe flash --json receipt schema");
  }
  return {
    status: raw["status"],
    target: raw["target"],
    format: raw["format"],
    sha256: raw["sha256"],
    segments: raw["segments"],
    bytes: raw["bytes"],
    stripped_segments: raw["stripped_segments"],
    stripped_bytes: raw["stripped_bytes"],
    verified: raw["verified"],
    reset: raw["reset"],
    running: raw["running"],
  };
}

/**
 * Parse `gdb: listening on <host>:<port> (target=<name>)` emitted by `ra8_probe gdb`.
 */
export function parseProbeGdbListeningLine(line: string): ProbeGdbEndpoint | null {
  if (GDB_ERROR_LINE_RE.test(line)) return null;
  const match = GDB_LISTENING_RE.exec(line);
  if (!match) return null;
  const rawHost = match[1]!;
  const port = Number(match[2]);
  const target = match[3];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!HOST_RE.test(host)) return null;
  return target ? { host, port, target } : { host, port };
}

/**
 * Wait for `ra8_probe gdb` to print its readiness line on stdout (default) or stderr (`--json`).
 */
export function waitForProbeGdbEndpoint(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs = 10_000,
  opts?: { keepStreamsOpen?: boolean }
): Promise<ProbeGdbEndpoint> {
  return new Promise((resolve, reject) => {
    let done = false;
    let outBuf = "";
    let errBuf = "";
    let diagTail = "";
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const stdout = proc.stdout;
    const stderr = proc.stderr;

    const cleanup = () => {
      clearTimeout(timer);
      proc.off("error", onError);
      proc.off("exit", onExit);
      stdout?.off("data", onStdout);
      stderr?.off("data", onStderr);
    };

    const finishOk = (endpoint: ProbeGdbEndpoint) => {
      if (done) return;
      done = true;
      cleanup();
      if (!opts?.keepStreamsOpen) {
        stdout?.resume();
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

    const onError = (err: NodeJS.ErrnoException) => {
      const wrapped: NodeJS.ErrnoException = new Error(
        `Failed to launch ra8_probe gdb: ${err.message}`
      );
      if (err.code) wrapped.code = err.code;
      finishErr(wrapped);
    };

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      const remOut = outDecoder.end();
      const remErr = errDecoder.end();
      if (remErr) diagTail = safeTailSlice(diagTail + remErr, MAX_DIAG_TAIL);
      else if (remOut) diagTail = safeTailSlice(diagTail + remOut, MAX_DIAG_TAIL);
      const reason = formatProbeExitReason(code);
      const detail = diagTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(
        new ProbeCliError(
          `ra8_probe gdb exited early (${reason}; code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`,
          {
            exitCode: code,
            signal: sig,
            stderr: detail,
            reason,
          }
        )
      );
    };

    const processChunk = (
      chunk: Buffer | string,
      decoder: StringDecoder,
      isStderr: boolean
    ): void => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (!text) return;
      if (isStderr || diagTail.length === 0) {
        diagTail = safeTailSlice(diagTail + text, MAX_DIAG_TAIL);
      }
      let buf = (isStderr ? errBuf : outBuf) + text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      if (buf.length > MAX_LINE_BUF) {
        buf = safeTailSlice(buf, MAX_LINE_BUF);
      }
      if (isStderr) errBuf = buf;
      else outBuf = buf;

      for (const line of lines) {
        const parsed = parseProbeGdbListeningLine(line);
        if (parsed) {
          finishOk(parsed);
          return;
        }
      }
    };

    const onStdout = (chunk: Buffer | string) => processChunk(chunk, outDecoder, false);
    const onStderr = (chunk: Buffer | string) => processChunk(chunk, errDecoder, true);

    const timer = setTimeout(() => {
      const detail = diagTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(new Error(`Timed out waiting for ra8_probe gdb on port ${requestedPort}${suffix}`));
    }, timeoutMs);

    proc.once("error", onError);
    proc.once("exit", onExit);
    if (!stdout && !stderr) {
      finishErr(new Error("ra8_probe gdb must be spawned with piped stdout or stderr"));
      return;
    }
    stdout?.on("data", onStdout);
    stderr?.on("data", onStderr);
  });
}

/**
 * Execute a short-lived `ra8_probe` subcommand (`list`, `flash`, etc.) and capture output.
 */
export function runProbeCommand(
  bin: string,
  args: readonly string[],
  opts?: {
    cwd?: string;
    timeoutMs?: number;
    spawnFn?: typeof spawn;
  }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const spawnFn = opts?.spawnFn ?? spawn;
  const timeoutMs = opts?.timeoutMs ?? 60_000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");

    const proc = spawnFn(bin, [...args], {
      cwd: opts?.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanup = () => {
      clearTimeout(timer);
      proc.off("error", onError);
      proc.off("close", onClose);
      proc.stdout?.off("data", onOut);
      proc.stderr?.off("data", onErr);
    };

    const onOut = (chunk: Buffer | string) => {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      if (stdoutBytes + len > MAX_CAPTURE_BYTES) return;
      stdoutBytes += len;
      stdout += typeof chunk === "string" ? chunk : outDecoder.write(chunk);
    };

    const onErr = (chunk: Buffer | string) => {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      if (stderrBytes + len > MAX_CAPTURE_BYTES) return;
      stderrBytes += len;
      stderr += typeof chunk === "string" ? chunk : errDecoder.write(chunk);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      if (code === 0) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      const reason = formatProbeExitReason(code);
      const detail = safeTailSlice((stderr || stdout).trim(), MAX_DIAG_TAIL);
      const suffix = detail ? `: ${detail}` : "";
      reject(
        new ProbeCliError(
          `ra8_probe ${args[0] ?? ""} failed (${reason}; code=${code ?? "null"}, signal=${signal ?? "null"})${suffix}`,
          {
            exitCode: code,
            signal,
            stdout,
            stderr,
            reason,
          }
        )
      );
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateProcess(proc, 1500);
      reject(new Error(`Timed out running ra8_probe ${args[0] ?? ""} after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.once("error", onError);
    proc.once("close", onClose);
    proc.stdout?.on("data", onOut);
    proc.stderr?.on("data", onErr);
  });
}

export function formatProbeLabel(probe: ProbeEntry): string {
  const title = probe.product.trim() || probe.transport;
  return `${title} (${probe.serial})`;
}
