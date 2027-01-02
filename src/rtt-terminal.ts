import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import { expandHomePath, terminateProcess } from "./dap-launch";
import {
  DEFAULT_PROBE_BIN,
  DEFAULT_PROBE_SPEED_KHZ,
  ProbeCliError,
  ProbeExitCode,
  buildProbeRttArgs,
  parseProbeRttJson,
  runProbeCommand,
} from "./probe-cli";

const ANSI_RESET = "\x1b[0m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_RED = "\x1b[31m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_CYAN = "\x1b[36m";

const VCOM_POSIX_RE = /^\/dev\/(?:tty|cu)\.[A-Za-z0-9._-]+$|^\/dev\/tty(?:ACM|USB|S)\d+$/;
const VCOM_WIN_RE = /^(?:\\\\\.\\)?COM\d{1,3}$/i;

export interface RttHighlightRule {
  pattern: RegExp;
  ansiColor: string;
}

export const DEFAULT_RTT_HIGHLIGHT_RULES: readonly RttHighlightRule[] = [
  { pattern: /\b(?:PASS|PASSED|OK)\b/g, ansiColor: ANSI_GREEN },
  {
    pattern: /\b(?:FAIL|FAILED|ERROR|HardFault|BusFault|MemManage|UsageFault|SecureFault|PANIC)\b/g,
    ansiColor: ANSI_RED,
  },
  { pattern: /\b(?:WARN|WARNING|TIMEOUT)\b/g, ansiColor: ANSI_YELLOW },
];

export function highlightRttText(
  text: string,
  rules: readonly RttHighlightRule[] = DEFAULT_RTT_HIGHLIGHT_RULES
): string {
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.pattern, (match) => `${rule.ansiColor}${match}${ANSI_RESET}`);
  }
  return out;
}

export function normalizeTerminalNewlines(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

export function validateVcomPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("Missing VCOM serial device path");
  }
  if (/[\x00-\x1f\s;|&$`]/.test(trimmed)) {
    throw new Error(`Invalid VCOM serial path: ${trimmed}`);
  }
  if (VCOM_POSIX_RE.test(trimmed) || VCOM_WIN_RE.test(trimmed)) {
    return trimmed;
  }
  throw new Error(
    `Unsupported VCOM serial path "${trimmed}" (expected /dev/ttyACM*, /dev/ttyUSB*, /dev/cu.*, or COM*)`
  );
}

export function discoverWorkspaceElfForRtt(folderPath?: string): string | undefined {
  if (!folderPath) return undefined;
  for (const relDir of [path.join("zig-out", "bin"), "build"]) {
    const dir = path.join(folderPath, relDir);
    try {
      const entries = fs.readdirSync(dir);
      const elf = entries.find((name) => name.toLowerCase().endsWith(".elf"));
      if (elf) return path.join(dir, elf);
    } catch {
      // Directory missing or unreadable.
    }
  }
  return undefined;
}

export interface RttControllerOptions {
  probeBin: string;
  target?: string;
  serial?: string;
  speedKhz?: number;
  elf?: string;
  channel?: number;
  cbAddr?: number;
  cwd?: string;
  pollIntervalMs?: number;
  spawnFn?: typeof spawn;
  write: (text: string) => void;
  onDispose?: () => void;
}

export interface RttController {
  open(): void;
  handleInput(data: string): void;
  close(): void;
  setChannel(channel: number): void;
}

/**
 * Pure, testable controller for a live SEGGER RTT Pseudoterminal backed by `ra8_probe rtt`.
 * Attempts `v0.1.4` `--stream` continuous mode first, and seamlessly falls back to `v0.1.3`
 * periodic polling if `--stream` is rejected with exit code 2 (usage).
 */
export function createRttController(opts: RttControllerOptions): RttController {
  const spawnFn = opts.spawnFn ?? spawn;
  let channel = opts.channel ?? 0;
  let closed = false;
  let streamProc: ChildProcess | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let inputLine = "";
  let usePollingFallback = false;

  const stopTransport = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const proc = streamProc;
    streamProc = null;
    if (proc) {
      void terminateProcess(proc, 1000);
    }
  };

  const emitChunk = (raw: string) => {
    if (closed || !raw) return;
    opts.write(normalizeTerminalNewlines(highlightRttText(raw)));
  };

  const runPollOnce = async () => {
    if (closed || polling) return;
    polling = true;
    try {
      const args = buildProbeRttArgs({
        target: opts.target,
        serial: opts.serial,
        speedKhz: opts.speedKhz ?? DEFAULT_PROBE_SPEED_KHZ,
        elf: opts.elf,
        channel,
        cbAddr: opts.cbAddr,
        timeoutMs: 1500,
        pollMs: 50,
        shortOk: true,
        json: true,
      });
      const res = await runProbeCommand(opts.probeBin, args, {
        cwd: opts.cwd,
        timeoutMs: 5000,
        spawnFn,
      });
      const receipt = parseProbeRttJson(res.stdout);
      if (receipt.text) {
        emitChunk(receipt.text);
      }
    } catch (err) {
      if (!closed) {
        const isTimeout = err instanceof ProbeCliError && err.exitCode === ProbeExitCode.Timeout;
        if (!isTimeout) {
          const msg = err instanceof Error ? err.message : String(err);
          opts.write(`\r\n${ANSI_YELLOW}[rtt] ${msg}${ANSI_RESET}\r\n`);
        }
      }
    } finally {
      polling = false;
      if (!closed && usePollingFallback) {
        pollTimer = setTimeout(() => void runPollOnce(), opts.pollIntervalMs ?? 400);
      }
    }
  };

  const startStream = () => {
    if (closed) return;
    stopTransport();

    const header =
      `${ANSI_CYAN}[RA8 RTT] ch=${channel}` +
      `${opts.target ? ` target=${opts.target}` : ""}` +
      `${opts.serial ? ` serial=${opts.serial}` : ""}` +
      `${opts.elf ? ` elf=${path.basename(opts.elf)}` : ""}${ANSI_RESET}\r\n`;
    opts.write(header);

    if (usePollingFallback) {
      void runPollOnce();
      return;
    }

    const args = buildProbeRttArgs({
      target: opts.target,
      serial: opts.serial,
      speedKhz: opts.speedKhz ?? DEFAULT_PROBE_SPEED_KHZ,
      elf: opts.elf,
      channel,
      cbAddr: opts.cbAddr,
      stream: true,
    });

    const proc = spawnFn(opts.probeBin, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    streamProc = proc;

    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let stderrTail = "";

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : outDecoder.write(chunk);
      emitChunk(text);
    });
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : errDecoder.write(chunk);
      stderrTail = (stderrTail + text).slice(-512);
    });
    proc.once("error", (err) => {
      if (closed) return;
      opts.write(`\r\n${ANSI_RED}[rtt] failed to spawn ${opts.probeBin}: ${err.message}${ANSI_RESET}\r\n`);
    });
    proc.once("close", (code) => {
      if (closed || streamProc !== proc) return;
      streamProc = null;
      const tail = (stderrTail + errDecoder.end()).trim();
      if (code === ProbeExitCode.Usage && /--stream|unknown|argument/i.test(tail)) {
        usePollingFallback = true;
        opts.write(
          `${ANSI_YELLOW}[rtt] ra8_probe does not support --stream yet; falling back to periodic polling.${ANSI_RESET}\r\n`
        );
        void runPollOnce();
        return;
      }
      if (code !== 0 && code !== null) {
        opts.write(
          `\r\n${ANSI_YELLOW}[rtt] stream exited (code=${code})${tail ? `: ${tail}` : ""}${ANSI_RESET}\r\n`
        );
      }
    });
  };

  const sendDownChannel = async (line: string) => {
    if (closed) return;
    if (streamProc && streamProc.stdin && !streamProc.killed) {
      try {
        streamProc.stdin.write(line);
        return;
      } catch {
        // Fall through to CLI --send.
      }
    }
    try {
      const args = buildProbeRttArgs({
        target: opts.target,
        serial: opts.serial,
        speedKhz: opts.speedKhz ?? DEFAULT_PROBE_SPEED_KHZ,
        elf: opts.elf,
        channel,
        cbAddr: opts.cbAddr,
        sendText: line,
      });
      await runProbeCommand(opts.probeBin, args, {
        cwd: opts.cwd,
        timeoutMs: 5000,
        spawnFn,
      });
    } catch (err) {
      if (err instanceof ProbeCliError && err.exitCode === ProbeExitCode.Usage) {
        opts.write(
          `\r\n${ANSI_YELLOW}[rtt] down-channel TX requires ra8_probe v0.1.4+ (--send / --stream stdin).${ANSI_RESET}\r\n`
        );
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        opts.write(`\r\n${ANSI_RED}[rtt] TX failed: ${msg}${ANSI_RESET}\r\n`);
      }
    }
  };

  return {
    open() {
      if (closed) return;
      startStream();
    },
    handleInput(data: string) {
      if (closed) return;
      for (const ch of data) {
        if (ch === "\r" || ch === "\n") {
          opts.write("\r\n");
          const payload = `${inputLine}\n`;
          inputLine = "";
          void sendDownChannel(payload);
        } else if (ch === "\x7f" || ch === "\b") {
          if (inputLine.length > 0) {
            inputLine = inputLine.slice(0, -1);
            opts.write("\b \b");
          }
        } else if (ch === "\x03") {
          inputLine = "";
          opts.write("^C\r\n");
        } else {
          inputLine += ch;
          opts.write(ch);
        }
      }
    },
    setChannel(nextChannel: number) {
      if (closed || nextChannel === channel) return;
      channel = nextChannel;
      startStream();
    },
    close() {
      if (closed) return;
      closed = true;
      stopTransport();
      opts.onDispose?.();
    },
  };
}

export interface VcomControllerOptions {
  vcomPath: string;
  baudRate?: number;
  write: (text: string) => void;
  onDispose?: () => void;
  openSerialStreams?: (
    devicePath: string,
    baudRate: number
  ) => Promise<{
    readStream: NodeJS.ReadableStream;
    writeChunk: (data: Buffer | string) => void;
    close: () => void;
  }>;
}

export interface VcomController {
  open(): void;
  handleInput(data: string): void;
  close(): void;
}

async function defaultOpenSerialStreams(
  devicePath: string,
  baudRate: number
): Promise<{
  readStream: NodeJS.ReadableStream;
  writeChunk: (data: Buffer | string) => void;
  close: () => void;
}> {
  if (process.platform === "linux" || process.platform === "darwin") {
    const flag = process.platform === "darwin" ? "-f" : "-F";
    await new Promise<void>((resolve) => {
      const stty = spawn("stty", [flag, devicePath, String(baudRate), "raw", "-echo"], {
        stdio: "ignore",
      });
      stty.once("close", () => resolve());
      stty.once("error", () => resolve());
    });
  }
  const fd = fs.openSync(devicePath, fs.constants.O_RDWR | fs.constants.O_NOCTTY);
  const readStream = fs.createReadStream("", { fd, autoClose: false });
  return {
    readStream,
    writeChunk: (data: Buffer | string) => {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      fs.writeSync(fd, buf);
    },
    close: () => {
      readStream.destroy();
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore already-closed fd.
      }
    },
  };
}

export function createVcomController(opts: VcomControllerOptions): VcomController {
  const safePath = validateVcomPath(opts.vcomPath);
  const baudRate = opts.baudRate ?? 115_200;
  const openFn = opts.openSerialStreams ?? defaultOpenSerialStreams;
  let closed = false;
  let handle: {
    readStream: NodeJS.ReadableStream;
    writeChunk: (data: Buffer | string) => void;
    close: () => void;
  } | null = null;

  return {
    open() {
      if (closed) return;
      opts.write(`${ANSI_CYAN}[RA8 VCOM] Opening ${safePath} @ ${baudRate} baud...${ANSI_RESET}\r\n`);
      void openFn(safePath, baudRate)
        .then((opened) => {
          if (closed) {
            opened.close();
            return;
          }
          handle = opened;
          opts.write(`${ANSI_GREEN}[RA8 VCOM] Connected to ${safePath}.${ANSI_RESET}\r\n`);
          const decoder = new StringDecoder("utf8");
          opened.readStream.on("data", (chunk: Buffer | string) => {
            if (closed) return;
            const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
            opts.write(normalizeTerminalNewlines(text));
          });
          opened.readStream.on("error", (err: Error) => {
            if (closed) return;
            opts.write(`\r\n${ANSI_RED}[RA8 VCOM] Serial error: ${err.message}${ANSI_RESET}\r\n`);
          });
          opened.readStream.on("end", () => {
            if (closed) return;
            opts.write(`\r\n${ANSI_YELLOW}[RA8 VCOM] Serial port closed.${ANSI_RESET}\r\n`);
          });
        })
        .catch((err) => {
          if (closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          opts.write(`${ANSI_RED}[RA8 VCOM] Failed to open ${safePath}: ${msg}${ANSI_RESET}\r\n`);
        });
    },
    handleInput(data: string) {
      if (closed || !handle) return;
      try {
        handle.writeChunk(data);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.write(`\r\n${ANSI_RED}[RA8 VCOM] Write failed: ${msg}${ANSI_RESET}\r\n`);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      const cur = handle;
      handle = null;
      cur?.close();
      opts.onDispose?.();
    },
  };
}

let activeRtt: { term: vscode.Terminal; controller: RttController } | null = null;
let activeVcom: { term: vscode.Terminal; controller: VcomController; vcomPath: string } | null = null;

export function openRttTerminal(opts: {
  target?: string;
  serial?: string;
  elf?: string;
  channel?: number;
  cbAddr?: number;
}): vscode.Terminal | undefined {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t("Opening the RA8 RTT Viewer requires a trusted workspace.")
    );
    return undefined;
  }
  disposeRttTerminal();

  const cfg = vscode.workspace.getConfiguration("ra8");
  const probeBin = expandHomePath(cfg.get<string>("probePath", DEFAULT_PROBE_BIN));
  const speedKhz = cfg.get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ);
  const channel = opts.channel ?? cfg.get<number>("rttChannel", 0);
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const elf = opts.elf ?? discoverWorkspaceElfForRtt(cwd);

  const writeEmitter = new vscode.EventEmitter<string>();
  const controller = createRttController({
    probeBin,
    target: opts.target || cfg.get<string>("probeTarget", "") || undefined,
    serial: opts.serial,
    speedKhz,
    elf,
    channel,
    cbAddr: opts.cbAddr,
    cwd,
    write: (text) => writeEmitter.fire(text),
    onDispose: () => {
      writeEmitter.dispose();
      if (activeRtt?.controller === controller) activeRtt = null;
    },
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => controller.open(),
    handleInput: (data: string) => controller.handleInput(data),
    close: () => controller.close(),
  };

  const term = vscode.window.createTerminal({ name: `RA8 RTT (ch${channel})`, pty });
  activeRtt = { term, controller };
  term.show();
  return term;
}

export function openVcomTerminal(vcomPath: string, baudRate?: number): vscode.Terminal | undefined {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t("Opening a hardware VCOM serial terminal requires a trusted workspace.")
    );
    return undefined;
  }
  const safePath = validateVcomPath(vcomPath);
  if (activeVcom && activeVcom.vcomPath === safePath) {
    activeVcom.term.show();
    return activeVcom.term;
  }
  disposeVcomTerminal();

  const cfg = vscode.workspace.getConfiguration("ra8");
  const baud = baudRate ?? cfg.get<number>("vcomBaudRate", 115_200);
  const writeEmitter = new vscode.EventEmitter<string>();
  const controller = createVcomController({
    vcomPath: safePath,
    baudRate: baud,
    write: (text) => writeEmitter.fire(text),
    onDispose: () => {
      writeEmitter.dispose();
      if (activeVcom?.controller === controller) activeVcom = null;
    },
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => controller.open(),
    handleInput: (data: string) => controller.handleInput(data),
    close: () => controller.close(),
  };

  const term = vscode.window.createTerminal({ name: `RA8 VCOM (${path.basename(safePath)})`, pty });
  activeVcom = { term, controller, vcomPath: safePath };
  term.show();
  return term;
}

export function disposeRttTerminal(): void {
  const cur = activeRtt;
  activeRtt = null;
  if (!cur) return;
  cur.controller.close();
  cur.term.dispose();
}

export function disposeVcomTerminal(): void {
  const cur = activeVcom;
  activeVcom = null;
  if (!cur) return;
  cur.controller.close();
  cur.term.dispose();
}
