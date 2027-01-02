import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import { expandHomePath, isLoopbackHost, terminateProcess } from "./dap-launch";
import {
  DEFAULT_PROBE_BIN,
  DEFAULT_PROBE_GDB_HOST,
  DEFAULT_PROBE_SPEED_KHZ,
  type ProbeCoreSelection,
  type ProbeGdbEndpoint,
  buildProbeFlashArgs,
  buildProbeGdbArgs,
  isDualCoreTarget,
  normalizeProbeTarget,
  parseProbeFlashJson,
  resolveProbePreset,
  runProbeCommand,
  waitForProbeGdbEndpoint,
} from "./probe-cli";

export const PROBE_DEBUG_TYPE = "ra8-probe";
export const DEFAULT_GDB_BIN = "arm-none-eabi-gdb";

const KNOWN_PROBE_LAUNCH_KEYS = new Set([
  "type",
  "name",
  "request",
  "program",
  "target",
  "board",
  "serial",
  "core",
  "speedKhz",
  "host",
  "port",
  "flashOnLaunch",
  "verifyOnFlash",
  "resetOnLaunch",
  "stopOnEntry",
  "cwd",
  "probePath",
  "gdbPath",
  "gdbBackend",
  "svdFile",
  "preLaunchTask",
  "postDebugTask",
  "presentation",
  "internalConsoleOptions",
  "__configurationTarget",
  "__sessionId",
]);

const KNOWN_PROBE_ATTACH_KEYS = new Set([
  "type",
  "name",
  "request",
  "program",
  "target",
  "board",
  "serial",
  "core",
  "speedKhz",
  "host",
  "port",
  "stopOnEntry",
  "cwd",
  "probePath",
  "gdbPath",
  "gdbBackend",
  "svdFile",
  "preLaunchTask",
  "postDebugTask",
  "presentation",
  "internalConsoleOptions",
  "__configurationTarget",
  "__sessionId",
]);

export interface ResolvedProbeDebugConfig {
  request: "launch" | "attach";
  program?: string;
  target: string;
  board?: string;
  serial?: string;
  core: ProbeCoreSelection;
  speedKhz: number;
  host: string;
  port: number;
  flashOnLaunch: boolean;
  verifyOnFlash: boolean;
  resetOnLaunch: boolean;
  stopOnEntry: boolean;
  cwd?: string;
  probePath: string;
  gdbPath: string;
  gdbBackend: "auto" | "cortex-debug" | "mi-dap";
  svdFile?: string;
}

export function findUnknownProbeDebugKeys(
  config: Record<string, unknown>,
  request: "launch" | "attach"
): string[] {
  const allowed = request === "attach" ? KNOWN_PROBE_ATTACH_KEYS : KNOWN_PROBE_LAUNCH_KEYS;
  return Object.keys(config).filter((k) => !allowed.has(k));
}

export function resolveCoreSelection(
  rawCore: unknown,
  target: string
): ProbeCoreSelection {
  if (rawCore === "cpu0" || rawCore === "cpu1" || rawCore === "both") {
    return rawCore;
  }
  return isDualCoreTarget(target) ? "both" : "cpu0";
}

export function formatDualCoreThreadName(threadId: number, target?: string): string {
  const preset = resolveProbePreset(target);
  if (preset && preset.cores > 1) {
    if (threadId === 1) return "CPU0 (Cortex-M85)";
    if (threadId === 2) return "CPU1 (Cortex-M33)";
  }
  if (preset && threadId === 1) {
    return preset.coreNames[0] ?? "CPU0";
  }
  return `Thread ${threadId}`;
}

export function buildCortexDebugDelegateConfig(
  cfg: ResolvedProbeDebugConfig,
  endpoint: ProbeGdbEndpoint
): vscode.DebugConfiguration {
  const preset = resolveProbePreset(cfg.target);
  const gdbTarget = endpoint.host.includes(":")
    ? `[${endpoint.host}]:${endpoint.port}`
    : `${endpoint.host}:${endpoint.port}`;
  const coreCommands: string[] = [];
  if (cfg.core === "cpu1" && preset && preset.cores > 1) {
    coreCommands.push("thread 2");
  }
  return {
    type: "cortex-debug",
    request: "attach",
    name: `RA8 Hardware (${preset?.board ?? cfg.target})`,
    servertype: "external",
    gdbTarget,
    executable: cfg.program ?? "",
    cwd: cfg.cwd ?? "",
    gdbPath: cfg.gdbPath,
    svdFile: cfg.svdFile,
    postAttachCommands: coreCommands.length > 0 ? coreCommands : undefined,
    runToEntryPoint: cfg.stopOnEntry ? undefined : "main",
  };
}

export function resolveProbeDebugConfig(
  raw: Record<string, unknown>,
  defaults: {
    cwd?: string;
    probePath: string;
    gdbPath: string;
    defaultTarget?: string;
    defaultHost?: string;
    defaultSpeedKhz?: number;
    defaultCore?: string;
    trusted: boolean;
  }
): ResolvedProbeDebugConfig {
  const request: "launch" | "attach" = raw.request === "attach" ? "attach" : "launch";
  const hostRaw =
    typeof raw.host === "string" && raw.host.trim().length > 0
      ? raw.host.trim()
      : (defaults.defaultHost ?? DEFAULT_PROBE_GDB_HOST);

  if (!defaults.trusted) {
    if (request === "launch") {
      throw new Error(
        "Launching ra8_probe hardware debug requires a trusted workspace. Trust this workspace or attach to a running loopback GDB server."
      );
    }
    if (!isLoopbackHost(hostRaw)) {
      throw new Error(
        `Attaching to non-loopback GDB host "${hostRaw}" requires a trusted workspace (use 127.0.0.1, localhost, or ::1).`
      );
    }
  }

  const rawTargetOrBoard =
    (typeof raw.target === "string" && raw.target.trim()) ||
    (typeof raw.board === "string" && raw.board.trim()) ||
    (defaults.defaultTarget ?? "").trim() ||
    "ek-ra8d2";
  const preset = resolveProbePreset(rawTargetOrBoard);
  const target = normalizeProbeTarget(rawTargetOrBoard);
  const board = preset?.board;

  const program =
    typeof raw.program === "string" && raw.program.trim().length > 0
      ? expandHomePath(raw.program.trim())
      : undefined;
  if (request === "launch" && !program) {
    throw new Error('Missing "program" path to firmware .elf in ra8-probe launch configuration');
  }

  const port =
    raw.port === undefined || raw.port === null || raw.port === ""
      ? request === "launch"
        ? 0
        : 2331
      : Number(raw.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ra8-probe port: ${String(raw.port)} (expected 0..65535)`);
  }

  const speedKhz =
    raw.speedKhz === undefined || raw.speedKhz === null || raw.speedKhz === ""
      ? (defaults.defaultSpeedKhz ?? preset?.defaultSpeedKhz ?? DEFAULT_PROBE_SPEED_KHZ)
      : Number(raw.speedKhz);
  if (!Number.isInteger(speedKhz) || speedKhz < 1 || speedKhz > 50_000) {
    throw new Error(`Invalid ra8-probe speedKhz: ${String(raw.speedKhz)} (expected 1..50000)`);
  }

  const probePath =
    defaults.trusted && typeof raw.probePath === "string" && raw.probePath.trim().length > 0
      ? expandHomePath(raw.probePath.trim())
      : expandHomePath(defaults.probePath || DEFAULT_PROBE_BIN);

  const gdbPath =
    defaults.trusted && typeof raw.gdbPath === "string" && raw.gdbPath.trim().length > 0
      ? expandHomePath(raw.gdbPath.trim())
      : expandHomePath(defaults.gdbPath || DEFAULT_GDB_BIN);

  const rawBackend = typeof raw.gdbBackend === "string" ? raw.gdbBackend : "auto";
  const gdbBackend: "auto" | "cortex-debug" | "mi-dap" =
    rawBackend === "cortex-debug" || rawBackend === "mi-dap" ? rawBackend : "auto";

  const core = resolveCoreSelection(raw.core ?? defaults.defaultCore, target);
  const serial =
    typeof raw.serial === "string" && raw.serial.trim().length > 0 ? raw.serial.trim() : undefined;
  const cwd =
    typeof raw.cwd === "string" && raw.cwd.trim().length > 0
      ? expandHomePath(raw.cwd.trim())
      : defaults.cwd;
  const svdFile =
    typeof raw.svdFile === "string" && raw.svdFile.trim().length > 0
      ? expandHomePath(raw.svdFile.trim())
      : undefined;

  return {
    request,
    program,
    target,
    board,
    serial,
    core,
    speedKhz,
    host: hostRaw,
    port,
    flashOnLaunch: raw.flashOnLaunch !== undefined ? Boolean(raw.flashOnLaunch) : request === "launch",
    verifyOnFlash: raw.verifyOnFlash !== undefined ? Boolean(raw.verifyOnFlash) : true,
    resetOnLaunch: raw.resetOnLaunch !== undefined ? Boolean(raw.resetOnLaunch) : request === "launch",
    stopOnEntry: raw.stopOnEntry !== undefined ? Boolean(raw.stopOnEntry) : true,
    cwd,
    probePath,
    gdbPath,
    gdbBackend,
    svdFile,
  };
}

/**
 * Minimal, self-contained GDB/MI response parser used by the built-in `ra8-probe`
 * inline Debug Adapter when `cortex-debug` is not installed.
 */
export function parseGdbMiRecord(line: string): {
  token: number | null;
  type: "^" | "*" | "+" | "=" | "~" | "@" | "&" | "other";
  cls: string;
  body: string;
} {
  const trimmed = line.trim();
  const m = /^(\d*)([\^*+=~@&])(.*)$/.exec(trimmed);
  if (!m) {
    return { token: null, type: "other", cls: "", body: trimmed };
  }
  const token = m[1] ? Number.parseInt(m[1], 10) : null;
  const type = m[2] as "^" | "*" | "+" | "=" | "~" | "@" | "&";
  const rest = m[3] ?? "";
  if (type === "~" || type === "@" || type === "&") {
    return { token, type, cls: "", body: unescapeMiCString(rest) };
  }
  const comma = rest.indexOf(",");
  if (comma === -1) {
    return { token, type, cls: rest, body: "" };
  }
  return { token, type, cls: rest.slice(0, comma), body: rest.slice(comma + 1) };
}

export function unescapeMiCString(raw: string): string {
  const s = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return s
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

export function extractMiField(body: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|[,{])${key}="((?:[^"\\\\]|\\\\.)*)"`);
  const m = re.exec(body);
  return m ? unescapeMiCString(m[1]!) : undefined;
}

export function parseMiThreads(body: string, target?: string): Array<{ id: number; name: string }> {
  const threads: Array<{ id: number; name: string }> = [];
  const re = /\{[^{}]*id="(\d+)"[^{}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const id = Number.parseInt(m[1]!, 10);
    const block = m[0];
    const targetId = extractMiField(block, "target-id");
    const name = targetId ? `${formatDualCoreThreadName(id, target)} [${targetId}]` : formatDualCoreThreadName(id, target);
    threads.push({ id, name });
  }
  if (threads.length === 0) {
    threads.push({ id: 1, name: formatDualCoreThreadName(1, target) });
  }
  return threads;
}

export function parseMiStackFrames(body: string): Array<{
  id: number;
  name: string;
  source?: { name: string; path: string };
  line: number;
  column: number;
  instructionPointerReference?: string;
}> {
  const frames: Array<{
    id: number;
    name: string;
    source?: { name: string; path: string };
    line: number;
    column: number;
    instructionPointerReference?: string;
  }> = [];
  const re = /frame=\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const block = m[1]!;
    const level = Number.parseInt(extractMiField(block, "level") ?? "0", 10);
    const func = extractMiField(block, "func") ?? "??";
    const addr = extractMiField(block, "addr");
    const fullname = extractMiField(block, "fullname") ?? extractMiField(block, "file");
    const line = Number.parseInt(extractMiField(block, "line") ?? "0", 10) || 0;
    frames.push({
      id: level,
      name: func,
      source: fullname ? { name: path.basename(fullname), path: fullname } : undefined,
      line,
      column: 0,
      instructionPointerReference: addr,
    });
  }
  return frames;
}

export function parseMiMemoryRead(body: string): { address: string; data: string } | null {
  const begin = extractMiField(body, "begin");
  const contents = extractMiField(body, "contents");
  if (!begin || !contents) return null;
  const bytes = Buffer.from(contents, "hex");
  return { address: begin, data: bytes.toString("base64") };
}

interface DapMessage {
  seq: number;
  type: "request" | "response" | "event";
  command?: string;
  request_seq?: number;
  success?: boolean;
  message?: string;
  event?: string;
  arguments?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

/**
 * Built-in inline DAP <-> GDB/MI adapter for `type: "ra8-probe"`.
 * Automatically manages the `ra8_probe gdb` lifecycle, optional flash-on-launch,
 * dual-core thread reporting (`cpu0`/`cpu1`), breakpoints, stepping, and
 * `readMemory`/`writeMemory` (used by the SVD Peripheral Inspector).
 */
export class Ra8ProbeInlineDebugAdapter implements vscode.DebugAdapter {
  private readonly sendEmitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  public readonly onDidSendMessage = this.sendEmitter.event;

  private seq = 1;
  private miToken = 1;
  private gdbProc: ChildProcess | null = null;
  private probeProc: ChildProcess | null = null;
  private disposed = false;
  private miBuf = "";
  private readonly miDecoder = new StringDecoder("utf8");
  private readonly pendingMi = new Map<
    number,
    { resolve: (rec: ReturnType<typeof parseGdbMiRecord>) => void; reject: (err: Error) => void }
  >();
  private readonly breakpointsByFile = new Map<string, number[]>();

  public constructor(
    private readonly cfg: ResolvedProbeDebugConfig,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  private sendEvent(event: string, body?: Record<string, unknown>): void {
    if (this.disposed) return;
    const msg: DapMessage = { seq: this.seq++, type: "event", event, body };
    this.sendEmitter.fire(msg);
  }

  private sendResponse(
    req: DapMessage,
    success: boolean,
    body?: Record<string, unknown>,
    message?: string
  ): void {
    if (this.disposed) return;
    const msg: DapMessage = {
      seq: this.seq++,
      type: "response",
      request_seq: req.seq,
      command: req.command,
      success,
      body,
      message,
    };
    this.sendEmitter.fire(msg);
  }

  private sendMi(cmd: string): Promise<ReturnType<typeof parseGdbMiRecord>> {
    const proc = this.gdbProc;
    if (!proc || !proc.stdin || proc.killed) {
      return Promise.reject(new Error("GDB MI process is not running"));
    }
    const token = this.miToken++;
    return new Promise((resolve, reject) => {
      this.pendingMi.set(token, { resolve, reject });
      proc.stdin!.write(`${token}${cmd}\n`);
    });
  }

  private handleMiLine(line: string): void {
    const rec = parseGdbMiRecord(line);
    if (rec.type === "~" && rec.body) {
      this.sendEvent("output", { category: "console", output: rec.body });
      return;
    }
    if (rec.type === "&" && rec.body) {
      this.outputChannel.append(`[gdb-mi] ${rec.body}`);
      return;
    }
    if (rec.type === "^" && rec.token !== null) {
      const pending = this.pendingMi.get(rec.token);
      if (pending) {
        this.pendingMi.delete(rec.token);
        if (rec.cls === "error") {
          pending.reject(new Error(extractMiField(rec.body, "msg") ?? rec.body));
        } else {
          pending.resolve(rec);
        }
      }
      return;
    }
    if (rec.type === "*") {
      if (rec.cls === "stopped") {
        const reason = extractMiField(rec.body, "reason") ?? "pause";
        const threadId = Number.parseInt(extractMiField(rec.body, "thread-id") ?? "1", 10) || 1;
        this.sendEvent("stopped", {
          reason:
            reason.includes("breakpoint")
              ? "breakpoint"
              : reason.includes("step")
                ? "step"
                : reason.includes("signal")
                  ? "pause"
                  : "entry",
          threadId,
          allThreadsStopped: true,
        });
      } else if (rec.cls === "running") {
        this.sendEvent("continued", { threadId: 1, allThreadsContinued: true });
      }
    }
  }

  private async startBackend(): Promise<void> {
    if (this.cfg.request === "launch" && this.cfg.flashOnLaunch && this.cfg.program) {
      const flashArgs = buildProbeFlashArgs({
        image: this.cfg.program,
        target: this.cfg.target,
        serial: this.cfg.serial,
        speedKhz: this.cfg.speedKhz,
        verify: this.cfg.verifyOnFlash,
        reset: this.cfg.resetOnLaunch,
        halt: true,
        json: true,
      });
      this.outputChannel.appendLine(`[probe-debug] ${this.cfg.probePath} ${flashArgs.join(" ")}`);
      const res = await runProbeCommand(this.cfg.probePath, flashArgs, {
        cwd: this.cfg.cwd,
        timeoutMs: 120_000,
        spawnFn: this.spawnFn,
      });
      const receipt = parseProbeFlashJson(res.stdout);
      this.sendEvent("output", {
        category: "console",
        output: `Flashed ${receipt.bytes} bytes to ${receipt.target} (verified=${receipt.verified})\n`,
      });
    }

    let endpoint: ProbeGdbEndpoint = {
      host: this.cfg.host,
      port: this.cfg.port || 2331,
      target: this.cfg.target,
    };

    if (this.cfg.request === "launch") {
      const gdbServerArgs = buildProbeGdbArgs(
        {
          host: this.cfg.host,
          port: this.cfg.port,
          target: this.cfg.target,
          serial: this.cfg.serial,
          speedKhz: this.cfg.speedKhz,
          once: true,
        },
        { trusted: true }
      );
      this.outputChannel.appendLine(
        `[probe-debug] ${this.cfg.probePath} ${gdbServerArgs.join(" ")}`
      );
      const probeProc = this.spawnFn(this.cfg.probePath, gdbServerArgs, {
        cwd: this.cfg.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.probeProc = probeProc;
      endpoint = await waitForProbeGdbEndpoint(probeProc, this.cfg.port, 10_000, {
        keepStreamsOpen: true,
      });
    }

    const gdbArgs = ["--interpreter=mi3", "--quiet"];
    if (this.cfg.program) gdbArgs.push(this.cfg.program);
    this.outputChannel.appendLine(`[probe-debug] ${this.cfg.gdbPath} ${gdbArgs.join(" ")}`);
    const gdbProc = this.spawnFn(this.cfg.gdbPath, gdbArgs, {
      cwd: this.cfg.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.gdbProc = gdbProc;

    gdbProc.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : this.miDecoder.write(chunk);
      this.miBuf += text;
      const lines = this.miBuf.split(/\r?\n/);
      this.miBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) this.handleMiLine(line);
      }
    });
    gdbProc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text) this.outputChannel.append(text);
    });
    gdbProc.once("exit", () => {
      for (const [, p] of this.pendingMi) {
        p.reject(new Error("GDB exited"));
      }
      this.pendingMi.clear();
      this.sendEvent("terminated");
    });

    const targetSpec = endpoint.host.includes(":")
      ? `[${endpoint.host}]:${endpoint.port}`
      : `${endpoint.host}:${endpoint.port}`;
    await this.sendMi(`-target-select extended-remote ${targetSpec}`);
    if (this.cfg.core === "cpu1" && isDualCoreTarget(this.cfg.target)) {
      await this.sendMi("-thread-select 2").catch(() => undefined);
    }
  }

  public handleMessage(message: vscode.DebugProtocolMessage): void {
    const req = message as DapMessage;
    if (req.type !== "request" || !req.command) return;
    void this.dispatchRequest(req);
  }

  private async dispatchRequest(req: DapMessage): Promise<void> {
    const args = req.arguments ?? {};
    try {
      switch (req.command) {
        case "initialize": {
          this.sendResponse(req, true, {
            supportsConfigurationDoneRequest: true,
            supportsReadMemoryRequest: true,
            supportsWriteMemoryRequest: true,
            supportsEvaluateForHovers: true,
            supportsTerminateRequest: true,
          });
          this.sendEvent("initialized");
          return;
        }
        case "launch":
        case "attach": {
          await this.startBackend();
          this.sendResponse(req, true);
          return;
        }
        case "configurationDone": {
          this.sendResponse(req, true);
          if (this.cfg.stopOnEntry) {
            this.sendEvent("stopped", {
              reason: "entry",
              threadId: this.cfg.core === "cpu1" ? 2 : 1,
              allThreadsStopped: true,
            });
          } else {
            await this.sendMi("-exec-continue");
          }
          return;
        }
        case "threads": {
          const rec = await this.sendMi("-thread-info");
          const threads = parseMiThreads(rec.body, this.cfg.target);
          this.sendResponse(req, true, { threads });
          return;
        }
        case "stackTrace": {
          const threadId = typeof args.threadId === "number" ? args.threadId : 1;
          const rec = await this.sendMi(`-stack-list-frames --thread ${threadId} 0 32`);
          const stackFrames = parseMiStackFrames(rec.body);
          this.sendResponse(req, true, { stackFrames, totalFrames: stackFrames.length });
          return;
        }
        case "scopes": {
          const frameId = typeof args.frameId === "number" ? args.frameId : 0;
          this.sendResponse(req, true, {
            scopes: [
              { name: "Registers", variablesReference: 1000 + frameId, expensive: false },
              { name: "Locals", variablesReference: 2000 + frameId, expensive: false },
            ],
          });
          return;
        }
        case "variables": {
          const ref = typeof args.variablesReference === "number" ? args.variablesReference : 0;
          if (ref >= 1000 && ref < 2000) {
            const rec = await this.sendMi("-data-list-register-values x");
            const vars: Array<{ name: string; value: string; variablesReference: number }> = [];
            const re = /\{number="(\d+)",value="([^"]+)"\}/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(rec.body)) !== null) {
              vars.push({ name: `r${m[1]}`, value: m[2]!, variablesReference: 0 });
            }
            this.sendResponse(req, true, { variables: vars });
            return;
          }
          const rec = await this.sendMi("-stack-list-variables --simple-values");
          const vars: Array<{ name: string; value: string; variablesReference: number }> = [];
          const re = /\{name="([^"]+)"(?:,type="[^"]*")?(?:,value="([^"]*)")?\}/g;
          let m: RegExpExecArray | null;
          while ((m = re.exec(rec.body)) !== null) {
            vars.push({ name: m[1]!, value: m[2] ?? "", variablesReference: 0 });
          }
          this.sendResponse(req, true, { variables: vars });
          return;
        }
        case "setBreakpoints": {
          const source = args.source as { path?: string } | undefined;
          const filePath = source?.path ?? "";
          const prev = this.breakpointsByFile.get(filePath) ?? [];
          if (prev.length > 0) {
            await this.sendMi(`-break-delete ${prev.join(" ")}`).catch(() => undefined);
          }
          const requested = Array.isArray(args.breakpoints)
            ? (args.breakpoints as Array<{ line: number }>)
            : [];
          const createdIds: number[] = [];
          const breakpoints: Array<{ verified: boolean; line: number }> = [];
          for (const bp of requested) {
            try {
              const rec = await this.sendMi(`-break-insert -h "${filePath}:${bp.line}"`);
              const num = Number.parseInt(extractMiField(rec.body, "number") ?? "0", 10);
              if (num > 0) createdIds.push(num);
              breakpoints.push({ verified: true, line: bp.line });
            } catch {
              breakpoints.push({ verified: false, line: bp.line });
            }
          }
          this.breakpointsByFile.set(filePath, createdIds);
          this.sendResponse(req, true, { breakpoints });
          return;
        }
        case "continue": {
          const threadId = typeof args.threadId === "number" ? args.threadId : 1;
          await this.sendMi(`-exec-continue --thread ${threadId}`);
          this.sendResponse(req, true, { allThreadsContinued: true });
          return;
        }
        case "next": {
          const threadId = typeof args.threadId === "number" ? args.threadId : 1;
          await this.sendMi(`-exec-next --thread ${threadId}`);
          this.sendResponse(req, true);
          return;
        }
        case "stepIn": {
          const threadId = typeof args.threadId === "number" ? args.threadId : 1;
          await this.sendMi(`-exec-step --thread ${threadId}`);
          this.sendResponse(req, true);
          return;
        }
        case "stepOut": {
          const threadId = typeof args.threadId === "number" ? args.threadId : 1;
          await this.sendMi(`-exec-finish --thread ${threadId}`);
          this.sendResponse(req, true);
          return;
        }
        case "pause": {
          await this.sendMi("-exec-interrupt --all");
          this.sendResponse(req, true);
          return;
        }
        case "readMemory": {
          const ref = String(args.memoryReference ?? "0x0");
          const offset = typeof args.offset === "number" ? args.offset : 0;
          const count = typeof args.count === "number" ? args.count : 4;
          const rec = await this.sendMi(`-data-read-memory-bytes -o ${offset} ${ref} ${count}`);
          const parsed = parseMiMemoryRead(rec.body);
          if (!parsed) {
            this.sendResponse(req, false, undefined, `Failed to read memory at ${ref}`);
            return;
          }
          this.sendResponse(req, true, {
            address: parsed.address,
            unreadableBytes: 0,
            data: parsed.data,
          });
          return;
        }
        case "writeMemory": {
          const ref = String(args.memoryReference ?? "0x0");
          const dataB64 = String(args.data ?? "");
          const hex = Buffer.from(dataB64, "base64").toString("hex");
          await this.sendMi(`-data-write-memory-bytes ${ref} "${hex}"`);
          this.sendResponse(req, true, { bytesWritten: hex.length / 2 });
          return;
        }
        case "evaluate": {
          const expr = String(args.expression ?? "").trim();
          if (!expr) {
            this.sendResponse(req, true, { result: "", variablesReference: 0 });
            return;
          }
          if (expr.startsWith("monitor ") || expr.startsWith("mon ")) {
            const rec = await this.sendMi(`-interpreter-exec console "${expr.replace(/"/g, '\\"')}"`);
            this.sendResponse(req, true, { result: rec.cls, variablesReference: 0 });
            return;
          }
          const rec = await this.sendMi(`-data-evaluate-expression "${expr.replace(/"/g, '\\"')}"`);
          const val = extractMiField(rec.body, "value") ?? rec.body;
          this.sendResponse(req, true, { result: val, variablesReference: 0 });
          return;
        }
        case "disconnect":
        case "terminate": {
          this.sendResponse(req, true);
          await this.disposeAsync();
          return;
        }
        default: {
          this.sendResponse(req, false, undefined, `Unsupported DAP request: ${req.command}`);
        }
      }
    } catch (err) {
      this.sendResponse(req, false, undefined, err instanceof Error ? err.message : String(err));
    }
  }

  public async disposeAsync(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const gdb = this.gdbProc;
    const probe = this.probeProc;
    this.gdbProc = null;
    this.probeProc = null;
    for (const [, p] of this.pendingMi) {
      p.reject(new Error("Debug session terminated"));
    }
    this.pendingMi.clear();
    if (gdb) {
      try {
        gdb.stdin?.write("-gdb-exit\n");
      } catch {
        // Ignore pipe errors on shutdown.
      }
      await terminateProcess(gdb, 1000);
    }
    if (probe) {
      await terminateProcess(probe, 1500);
    }
    this.sendEmitter.dispose();
  }

  public dispose(): void {
    void this.disposeAsync();
  }
}

function discoverFirstWorkspaceElf(folderPath: string): string | null {
  for (const relDir of [path.join("zig-out", "bin"), "build"]) {
    const dir = path.join(folderPath, relDir);
    try {
      const entries = fs.readdirSync(dir);
      const elf = entries.find((name) => name.toLowerCase().endsWith(".elf"));
      if (elf) return path.join(dir, elf);
    } catch {
      // Directory does not exist or is unreadable.
    }
  }
  return null;
}

export class Ra8ProbeDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  public constructor(private readonly outputChannel: vscode.OutputChannel) {}

  public resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    const wsCfg = vscode.workspace.getConfiguration("ra8");

    if (!config.type && !config.request && !config.name) {
      if (!folder) return undefined;
      const discovered = discoverFirstWorkspaceElf(folder.uri.fsPath);
      if (!discovered) return undefined;
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Launching ra8_probe hardware debug requires a trusted workspace. Trust this workspace or attach to a loopback GDB server."
          )
        );
        return undefined;
      }
      return {
        type: PROBE_DEBUG_TYPE,
        request: "launch",
        name: "RA8 Hardware: Flash & Debug",
        program: discovered,
        target: wsCfg.get<string>("probeTarget", "") || "ek-ra8d2",
        flashOnLaunch: true,
        stopOnEntry: true,
        cwd: folder.uri.fsPath,
      };
    }

    const request: "launch" | "attach" = config.request === "attach" ? "attach" : "launch";
    const unknown = findUnknownProbeDebugKeys(config as Record<string, unknown>, request);
    if (unknown.length > 0) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          "RA8 probe launch.json contains unrecognized option(s): {0}",
          unknown.join(", ")
        )
      );
    }

    try {
      const resolved = resolveProbeDebugConfig(config as Record<string, unknown>, {
        cwd: folder?.uri.fsPath,
        probePath: wsCfg.get<string>("probePath", DEFAULT_PROBE_BIN),
        gdbPath: wsCfg.get<string>("gdbPath", DEFAULT_GDB_BIN),
        defaultTarget: wsCfg.get<string>("probeTarget", ""),
        defaultHost: wsCfg.get<string>("probeGdbHost", DEFAULT_PROBE_GDB_HOST),
        defaultSpeedKhz: wsCfg.get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ),
        defaultCore: wsCfg.get<string>("probeCore", "auto"),
        trusted: vscode.workspace.isTrusted,
      });
      this.outputChannel.appendLine(
        `[probe-debug] resolved ${resolved.request} config target=${resolved.target} core=${resolved.core} host=${resolved.host}:${resolved.port}`
      );
      return {
        ...config,
        type: PROBE_DEBUG_TYPE,
        request: resolved.request,
        program: resolved.program,
        target: resolved.target,
        board: resolved.board,
        serial: resolved.serial,
        core: resolved.core,
        speedKhz: resolved.speedKhz,
        host: resolved.host,
        port: resolved.port,
        flashOnLaunch: resolved.flashOnLaunch,
        verifyOnFlash: resolved.verifyOnFlash,
        resetOnLaunch: resolved.resetOnLaunch,
        stopOnEntry: resolved.stopOnEntry,
        cwd: resolved.cwd,
        probePath: resolved.probePath,
        gdbPath: resolved.gdbPath,
        gdbBackend: resolved.gdbBackend,
        svdFile: resolved.svdFile,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`RA8 Probe Debug: ${msg}`);
      return undefined;
    }
  }
}

export class Ra8ProbeDebugAdapterFactory
  implements vscode.DebugAdapterDescriptorFactory, vscode.Disposable
{
  private readonly adapters = new Map<string, Ra8ProbeInlineDebugAdapter>();
  private readonly externalProbeProcs = new Map<string, ChildProcess>();

  public constructor(
    private readonly outputChannel: vscode.OutputChannel,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  public async createDebugAdapterDescriptor(
    session: vscode.DebugSession
  ): Promise<vscode.DebugAdapterDescriptor | undefined> {
    const wsCfg = vscode.workspace.getConfiguration("ra8");
    const resolved = resolveProbeDebugConfig(
      session.configuration as Record<string, unknown>,
      {
        cwd: session.workspaceFolder?.uri.fsPath,
        probePath: wsCfg.get<string>("probePath", DEFAULT_PROBE_BIN),
        gdbPath: wsCfg.get<string>("gdbPath", DEFAULT_GDB_BIN),
        defaultTarget: wsCfg.get<string>("probeTarget", ""),
        defaultHost: wsCfg.get<string>("probeGdbHost", DEFAULT_PROBE_GDB_HOST),
        defaultSpeedKhz: wsCfg.get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ),
        defaultCore: wsCfg.get<string>("probeCore", "auto"),
        trusted: vscode.workspace.isTrusted,
      }
    );

    const hasCortexDebug =
      typeof vscode.extensions?.getExtension === "function" &&
      Boolean(vscode.extensions.getExtension("marus25.cortex-debug"));

    if (
      resolved.gdbBackend === "cortex-debug" ||
      (resolved.gdbBackend === "auto" && hasCortexDebug)
    ) {
      await this.launchCortexDebugDelegation(session, resolved);
      return undefined;
    }

    const adapter = new Ra8ProbeInlineDebugAdapter(resolved, this.outputChannel, this.spawnFn);
    this.adapters.set(session.id, adapter);
    return new vscode.DebugAdapterInlineImplementation(adapter);
  }

  private async launchCortexDebugDelegation(
    session: vscode.DebugSession,
    resolved: ResolvedProbeDebugConfig
  ): Promise<void> {
    if (resolved.request === "launch" && resolved.flashOnLaunch && resolved.program) {
      const flashArgs = buildProbeFlashArgs({
        image: resolved.program,
        target: resolved.target,
        serial: resolved.serial,
        speedKhz: resolved.speedKhz,
        verify: resolved.verifyOnFlash,
        reset: resolved.resetOnLaunch,
        halt: true,
        json: true,
      });
      await runProbeCommand(resolved.probePath, flashArgs, {
        cwd: resolved.cwd,
        timeoutMs: 120_000,
        spawnFn: this.spawnFn,
      });
    }

    let endpoint: ProbeGdbEndpoint = {
      host: resolved.host,
      port: resolved.port || 2331,
      target: resolved.target,
    };

    if (resolved.request === "launch") {
      const gdbArgs = buildProbeGdbArgs(
        {
          host: resolved.host,
          port: resolved.port,
          target: resolved.target,
          serial: resolved.serial,
          speedKhz: resolved.speedKhz,
          once: true,
        },
        { trusted: vscode.workspace.isTrusted }
      );
      const proc = this.spawnFn(resolved.probePath, gdbArgs, {
        cwd: resolved.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.externalProbeProcs.set(session.id, proc);
      endpoint = await waitForProbeGdbEndpoint(proc, resolved.port, 10_000, {
        keepStreamsOpen: true,
      });
    }

    const delegateCfg = buildCortexDebugDelegateConfig(resolved, endpoint);
    const started = await vscode.debug.startDebugging(session.workspaceFolder, delegateCfg);
    if (!started) {
      this.cleanupSession(session.id);
      throw new Error("Failed to start Cortex-Debug session attached to ra8_probe gdb");
    }
  }

  public cleanupSession(sessionId: string): void {
    const adapter = this.adapters.get(sessionId);
    if (adapter) {
      this.adapters.delete(sessionId);
      adapter.dispose();
    }
    const proc = this.externalProbeProcs.get(sessionId);
    if (proc) {
      this.externalProbeProcs.delete(sessionId);
      void terminateProcess(proc, 1500);
    }
  }

  public dispose(): void {
    for (const adapter of this.adapters.values()) {
      adapter.dispose();
    }
    this.adapters.clear();
    for (const proc of this.externalProbeProcs.values()) {
      void terminateProcess(proc, 1500);
    }
    this.externalProbeProcs.clear();
  }
}
