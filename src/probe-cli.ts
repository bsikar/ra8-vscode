import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { expandHomePath, isLoopbackHost, safeTailSlice, terminateProcess } from "./dap-launch";

export const DEFAULT_PROBE_BIN = "ra8_probe";
export const DEFAULT_PROBE_GDB_HOST = "127.0.0.1";
export const DEFAULT_PROBE_GDB_PORT = 2331;
export const DEFAULT_PROBE_SPEED_KHZ = 1000;

export const SUPPORTED_PROBE_TARGETS = ["ra8d2", "ra8p1", "ra8e1", "ra4t1"] as const;
export const SUPPORTED_PROBE_BOARD_ALIASES = [
  "ek-ra8d2",
  "ek-ra8p1",
  "fpb-ra8e1",
  "fpb-ra4t1",
] as const;

export type ProbeTargetId = (typeof SUPPORTED_PROBE_TARGETS)[number];
export type ProbeBoardAlias = (typeof SUPPORTED_PROBE_BOARD_ALIASES)[number];
export type ProbeCoreSelection = "cpu0" | "cpu1" | "both";
export type ProbeResetMode = "sysresetreq" | "nsrst" | "connect-under-reset";

export interface ProbeTargetPreset {
  id: ProbeTargetId;
  board: ProbeBoardAlias;
  label: string;
  cores: number;
  coreNames: readonly string[];
  nvKind: "mram" | "faci_flash";
  defaultSpeedKhz: number;
}

export const PROBE_TARGET_PRESETS: readonly ProbeTargetPreset[] = [
  {
    id: "ra8d2",
    board: "ek-ra8d2",
    label: "EK-RA8D2 (RA8D2, CM85+CM33, MRAM)",
    cores: 2,
    coreNames: ["cpu0 (CM85)", "cpu1 (CM33)"],
    nvKind: "mram",
    defaultSpeedKhz: 1000,
  },
  {
    id: "ra8p1",
    board: "ek-ra8p1",
    label: "EK-RA8P1 (RA8P1, CM85+CM33+U55, MRAM)",
    cores: 2,
    coreNames: ["cpu0 (CM85)", "cpu1 (CM33)"],
    nvKind: "mram",
    defaultSpeedKhz: 1000,
  },
  {
    id: "ra8e1",
    board: "fpb-ra8e1",
    label: "FPB-RA8E1 (RA8E1, CM85, Flash)",
    cores: 1,
    coreNames: ["cpu0 (CM85)"],
    nvKind: "faci_flash",
    defaultSpeedKhz: 1000,
  },
  {
    id: "ra4t1",
    board: "fpb-ra4t1",
    label: "FPB-RA4T1 (RA4T1, CM33, Flash)",
    cores: 1,
    coreNames: ["cpu0 (CM33)"],
    nvKind: "faci_flash",
    defaultSpeedKhz: 1000,
  },
] as const;

export const SUPPORTED_PROBE_TARGETS_AND_BOARDS = [
  ...SUPPORTED_PROBE_TARGETS,
  ...SUPPORTED_PROBE_BOARD_ALIASES,
] as const;

export function resolveProbePreset(raw?: string | null): ProbeTargetPreset | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/_/g, "-");
  return PROBE_TARGET_PRESETS.find((p) => p.id === key || p.board === key);
}

export function normalizeProbeTarget(raw: string): string {
  const preset = resolveProbePreset(raw);
  return preset ? preset.id : raw.trim();
}

export function isDualCoreTarget(raw?: string | null): boolean {
  const preset = resolveProbePreset(raw);
  return preset ? preset.cores > 1 : false;
}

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
const SYMBOL_RE = /^[A-Za-z_][A-Za-z0-9_.$]*$/;
const HOST_RE = /^[^\s\x00-\x1f]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;
const IMAGE_FORMATS = new Set(["elf", "ihex", "hex", "bin"]);
const RESET_MODES = new Set<ProbeResetMode>(["sysresetreq", "nsrst", "connect-under-reset"]);
const GDB_LISTENING_RE =
  /gdb:\s+listening on\s+(\[[^\]]+\]|[^\s]+):(\d+)(?:\s+\(target=([A-Za-z0-9._-]+)\))?(?:\s|$)/i;
const GDB_ERROR_LINE_RE = /\b(?:failed|error|cannot|unable|refused|addressinuse)\b/i;
const MAX_LINE_BUF = 16_384;
const MAX_DIAG_TAIL = 512;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

export interface ProbeErrorReceipt {
  status: "ERROR";
  code: number;
  reason: string;
  detail?: string;
}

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

export interface ProbeTargetEntry {
  id: string;
  board: string;
  part_number: string;
  cores: number;
  nv_kind: string;
  code_base: number;
  code_size: number;
  sram_base: number;
  sram_size: number;
}

export interface ProbeTargetsReceipt {
  status: string;
  targets: ProbeTargetEntry[];
}

export interface ProbeInfoReceipt {
  status: string;
  target: string | null;
  vtref_mv: number | null;
  dpidr: number;
  cpuid: number;
  dhcsr: number;
  lockup: boolean;
  halted: boolean;
  pnr: string | null;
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

export interface ProbeVerifyReceipt {
  status: string;
  target: string;
  segments: number;
  bytes: number;
  mismatch_addr: number | null;
  expected: number | null;
  actual: number | null;
}

export interface ProbeEraseReceipt {
  status: string;
  target: string;
  kind: string;
  addr: number;
  bytes: number;
}

export interface ProbeResetReceipt {
  status: string;
  halted: boolean;
}

export interface ProbeWakeReceipt {
  status: string;
  target: string;
  attempts: number;
  lpscr_cleared: boolean;
  flashed_recovery: boolean;
}

export interface ProbeMemprobeReceipt {
  status: string;
  board: string;
  serial: number | string;
  cpuid: number;
  elf_sha256: string;
  symbol: string;
  addr: number;
  before: number;
  after: number;
  delta: number;
  min_advance: number;
  flashed_segments: number;
  skipped_option_segments: number;
  failure_symbol?: string | null;
  failure_before?: number | null;
  failure_after?: number | null;
  failure_delta?: number | null;
}

export interface ProbeMem32Receipt {
  status: string;
  op: string;
  addr: number;
  words: number[];
}

export interface ProbeRttReceipt {
  status: string;
  mode: string;
  target: string;
  addr: number;
  bytes_read: number;
  overwritten: boolean;
  elapsed_ms: number;
  text: string;
}

export interface ProbeFaultCoreState {
  core: number;
  name?: string;
  halted?: boolean;
  lockup?: boolean;
  pc: number;
  lr: number;
  sp: number;
  xpsr: number;
  dhcsr: number;
  cfsr: number;
  hfsr: number;
  mmfar: number;
  bfar: number;
  shcsr: number;
  sfsr?: number;
  sfar?: number;
}

export interface ProbeFaultDumpReceipt {
  status: string;
  target: string | null;
  cores: ProbeFaultCoreState[];
}

export interface ProbeInfoConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  minVtrefMv?: unknown;
  core?: unknown;
  json?: unknown;
}

export interface ProbeFlashConfig {
  image: unknown;
  target: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  addr?: unknown;
  format?: unknown;
  verify?: unknown;
  reset?: unknown;
  run?: unknown;
  halt?: unknown;
  json?: unknown;
}

export interface ProbeVerifyConfig {
  image: unknown;
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  addr?: unknown;
  format?: unknown;
  json?: unknown;
}

export interface ProbeEraseConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  addr?: unknown;
  len?: unknown;
  chip?: unknown;
  dataFlash?: unknown;
  json?: unknown;
}

export interface ProbeResetConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  halt?: unknown;
  core?: unknown;
  resetMode?: unknown;
  json?: unknown;
}

export interface ProbeWakeConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  attempts?: unknown;
  delayMs?: unknown;
  elf?: unknown;
  powerCycle?: unknown;
  json?: unknown;
}

export interface ProbeMemprobeRead32Config {
  mode: "read32";
  addr: unknown;
  words?: unknown;
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  core?: unknown;
  json?: unknown;
}

export interface ProbeMemprobeWrite32Config {
  mode: "write32";
  addr: unknown;
  value: unknown;
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  core?: unknown;
  json?: unknown;
}

export interface ProbeMemprobePollConfig {
  mode: "poll";
  elf: unknown;
  symbol: unknown;
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  core?: unknown;
  minAdvance?: unknown;
  seconds?: unknown;
  failureSymbol?: unknown;
  maxFailureAdvance?: unknown;
  noFlash?: unknown;
  json?: unknown;
}

export type ProbeMemprobeConfig =
  | ProbeMemprobeRead32Config
  | ProbeMemprobeWrite32Config
  | ProbeMemprobePollConfig;

export interface ProbeRttConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  elf?: unknown;
  channel?: unknown;
  cbAddr?: unknown;
  bufSymbol?: unknown;
  bufBytes?: unknown;
  untilPattern?: unknown;
  negativePattern?: unknown;
  timeoutMs?: unknown;
  pollMs?: unknown;
  flashBefore?: unknown;
  shortOk?: unknown;
  stream?: unknown;
  sendText?: unknown;
  core?: unknown;
  json?: unknown;
}

export interface ProbeFaultDumpConfig {
  target?: unknown;
  serial?: unknown;
  speedKhz?: unknown;
  core?: unknown;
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
  public readonly errorReceipt: ProbeErrorReceipt | null;

  public constructor(
    message: string,
    info: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout?: string;
      stderr?: string;
      reason: string;
      errorReceipt?: ProbeErrorReceipt | null;
    }
  ) {
    super(message);
    this.name = "ProbeCliError";
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.stdout = info.stdout ?? "";
    this.stderr = info.stderr ?? "";
    this.reason = info.reason;
    this.errorReceipt = info.errorReceipt ?? null;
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
    throw new Error(
      `Invalid ra8_probe ${label}: path must not start with '-' or contain control characters`
    );
  }
  return expanded;
}

function parseOptionalPath(raw: unknown, label: string): string | null {
  const val = parseOptionalString(raw, label);
  if (!val) return null;
  return parseRequiredPath(val, label);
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

function parseU32(raw: unknown, label: string): number {
  let n: number;
  if (typeof raw === "number") {
    n = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error(`Missing ra8_probe ${label}`);
    if (/^0x[0-9a-fA-F_]+$/.test(trimmed)) {
      n = Number.parseInt(trimmed.slice(2).replace(/_/g, ""), 16);
    } else if (/^\d[\d_]*$/.test(trimmed)) {
      n = Number.parseInt(trimmed.replace(/_/g, ""), 10);
    } else {
      throw new Error(`Invalid ra8_probe ${label}: ${trimmed}`);
    }
  } else {
    throw new Error(`Invalid ra8_probe ${label}: ${String(raw)}`);
  }
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) {
    throw new Error(`Invalid ra8_probe ${label}: ${String(raw)} (expected u32)`);
  }
  return n;
}

function parseOptionalU32(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  return parseU32(raw, label);
}

function parseCoreIndex(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "" || raw === "auto" || raw === "both") {
    return null;
  }
  if (raw === "cpu0" || raw === 0 || raw === "0") return 0;
  if (raw === "cpu1" || raw === 1 || raw === "1") return 1;
  throw new Error(`Invalid ra8_probe core: ${String(raw)} (expected 0, 1, cpu0, or cpu1)`);
}

function parseSymbol(raw: unknown, label: string, required: boolean): string | null {
  const val = parseOptionalString(raw, label);
  if (!val) {
    if (required) throw new Error(`Missing ra8_probe ${label}`);
    return null;
  }
  if (!SYMBOL_RE.test(val)) {
    throw new Error(`Invalid ra8_probe ${label}: ${val}`);
  }
  return val;
}

function parseFormat(raw: unknown): string | null {
  const val = parseOptionalString(raw, "format");
  if (!val) return null;
  const lower = val.toLowerCase();
  if (!IMAGE_FORMATS.has(lower)) {
    throw new Error(`Invalid ra8_probe image format: ${val}`);
  }
  return lower;
}

function parseResetMode(raw: unknown): ProbeResetMode | null {
  const val = parseOptionalString(raw, "resetMode");
  if (!val) return null;
  const lower = val.toLowerCase() as ProbeResetMode;
  if (!RESET_MODES.has(lower)) {
    throw new Error(`Invalid ra8_probe reset mode: ${val}`);
  }
  return lower;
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

function formatHexU32(val: number): string {
  return `0x${(val >>> 0).toString(16).padStart(8, "0")}`;
}

export function buildProbeListArgs(): string[] {
  return ["list", "--json"];
}

export function buildProbeTargetsArgs(): string[] {
  return ["targets", "--json"];
}

export function buildProbeInfoArgs(cfg: ProbeInfoConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const minVtref = parseOptionalU32(cfg.minVtrefMv, "minVtrefMv");
  const core = parseCoreIndex(cfg.core);

  const args: string[] = ["info"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (minVtref !== null) {
    if (minVtref > 65535) throw new Error(`Invalid ra8_probe minVtrefMv: ${minVtref}`);
    args.push("--min-vtref-mv", String(minVtref));
  }
  if (core !== null) args.push("--core", String(core));
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeFlashArgs(cfg: ProbeFlashConfig): string[] {
  const image = parseRequiredPath(cfg.image, "image");
  const target = parseTarget(cfg.target, true)!;
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const addr = parseOptionalU32(cfg.addr, "addr");
  const format = parseFormat(cfg.format);

  const args: string[] = ["flash", image, "--target", target];
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (addr !== null) args.push("--addr", formatHexU32(addr));
  if (format) args.push("--format", format);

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

export function buildProbeVerifyArgs(cfg: ProbeVerifyConfig): string[] {
  const image = parseRequiredPath(cfg.image, "image");
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const addr = parseOptionalU32(cfg.addr, "addr");
  const format = parseFormat(cfg.format);

  const args: string[] = ["verify", image];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (addr !== null) args.push("--addr", formatHexU32(addr));
  if (format) args.push("--format", format);
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeEraseArgs(cfg: ProbeEraseConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const addr = parseOptionalU32(cfg.addr, "addr");
  const len = parseOptionalU32(cfg.len, "len");

  if (addr !== null || len !== null) {
    if (addr === null || len === null || len === 0) {
      throw new Error("Range erase requires both non-zero addr and len");
    }
  }

  const args: string[] = ["erase"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (addr !== null && len !== null) {
    args.push("--addr", formatHexU32(addr), "--len", String(len));
  } else if (cfg.chip !== false) {
    args.push("--chip");
  }
  if (cfg.dataFlash === true) args.push("--data-flash");
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeResetArgs(cfg: ProbeResetConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const core = parseCoreIndex(cfg.core);
  const resetMode = parseResetMode(cfg.resetMode);

  const args: string[] = ["reset"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  args.push(cfg.halt === true ? "--halt" : "--run");
  if (core !== null) args.push("--core", String(core));
  if (resetMode) args.push("--reset-mode", resetMode);
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeWakeArgs(cfg: ProbeWakeConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const attempts = parseOptionalU32(cfg.attempts, "attempts");
  const delayMs = parseOptionalU32(cfg.delayMs, "delayMs");
  const elf = parseOptionalPath(cfg.elf, "elf");

  const args: string[] = ["wake"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (attempts !== null) {
    if (attempts === 0) throw new Error("Invalid ra8_probe wake attempts: must be >= 1");
    args.push("--attempts", String(attempts));
  }
  if (delayMs !== null) args.push("--delay-ms", String(delayMs));
  if (elf) args.push("--elf", elf);
  if (cfg.powerCycle === false) args.push("--no-power-cycle");
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeMemprobeArgs(cfg: ProbeMemprobeConfig): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const core = parseCoreIndex(cfg.core);

  const args: string[] = ["memprobe"];

  if (cfg.mode === "read32") {
    const addr = parseU32(cfg.addr, "addr");
    const words = parseOptionalU32(cfg.words, "words") ?? 1;
    if (words === 0 || words > 1024) {
      throw new Error(`Invalid ra8_probe memprobe read32 words: ${words} (expected 1..1024)`);
    }
    args.push("read32", formatHexU32(addr), String(words));
  } else if (cfg.mode === "write32") {
    const addr = parseU32(cfg.addr, "addr");
    const value = parseU32(cfg.value, "value");
    args.push("write32", formatHexU32(addr), formatHexU32(value));
  } else {
    const elf = parseRequiredPath(cfg.elf, "elf");
    const symbol = parseSymbol(cfg.symbol, "symbol", true)!;
    const minAdvance = parseOptionalU32(cfg.minAdvance, "minAdvance");
    const seconds = parseOptionalU32(cfg.seconds, "seconds");
    const failureSymbol = parseSymbol(cfg.failureSymbol, "failureSymbol", false);
    const maxFailureAdvance = parseOptionalU32(cfg.maxFailureAdvance, "maxFailureAdvance");

    if (seconds !== null && (seconds === 0 || seconds > 300)) {
      throw new Error(`Invalid ra8_probe memprobe seconds: ${seconds} (expected 1..300)`);
    }
    args.push("--elf", elf, "--symbol", symbol);
    if (minAdvance !== null) args.push("--min-advance", String(minAdvance));
    if (seconds !== null) args.push("--seconds", String(seconds));
    if (failureSymbol) args.push("--failure-symbol", failureSymbol);
    if (maxFailureAdvance !== null) args.push("--max-failure-advance", String(maxFailureAdvance));
    if (cfg.noFlash === true) args.push("--no-flash");
  }

  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (core !== null) args.push("--core", String(core));
  if (cfg.json !== false) args.push("--json");
  return args;
}

export function buildProbeRttArgs(cfg: ProbeRttConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const elf = parseOptionalPath(cfg.elf, "elf");
  const channel = parseOptionalU32(cfg.channel, "channel");
  const cbAddr = parseOptionalU32(cfg.cbAddr, "cbAddr");
  const bufSymbol = parseSymbol(cfg.bufSymbol, "bufSymbol", false);
  const bufBytes = parseOptionalU32(cfg.bufBytes, "bufBytes");
  const untilPattern = parseOptionalString(cfg.untilPattern, "untilPattern");
  const negativePattern = parseOptionalString(cfg.negativePattern, "negativePattern");
  const timeoutMs = parseOptionalU32(cfg.timeoutMs, "timeoutMs");
  const pollMs = parseOptionalU32(cfg.pollMs, "pollMs");
  const sendText = cfg.sendText === undefined || cfg.sendText === null ? null : String(cfg.sendText);
  const core = parseCoreIndex(cfg.core);

  if (bufSymbol && !elf) {
    throw new Error("ra8_probe rtt --buf-symbol requires --elf");
  }
  if (bufBytes !== null && (bufBytes === 0 || bufBytes > 65536)) {
    throw new Error(`Invalid ra8_probe rtt bufBytes: ${bufBytes} (expected 1..65536)`);
  }
  if (cfg.flashBefore === true && !elf) {
    throw new Error("ra8_probe rtt --flash requires --elf");
  }

  const args: string[] = ["rtt"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (elf) args.push("--elf", elf);
  if (channel !== null) args.push("--channel", String(channel));
  if (cbAddr !== null) args.push("--addr", formatHexU32(cbAddr));
  if (bufSymbol) args.push("--buf-symbol", bufSymbol);
  if (bufBytes !== null) args.push("--buf-bytes", String(bufBytes));
  if (untilPattern) args.push("--until", untilPattern);
  if (negativePattern) args.push("--expect-negative", negativePattern);
  if (timeoutMs !== null) args.push("--timeout-ms", String(timeoutMs));
  if (pollMs !== null) args.push("--poll-ms", String(pollMs));
  if (cfg.flashBefore === true) args.push("--flash");
  if (cfg.shortOk === true) args.push("--short-ok");
  if (cfg.stream === true) args.push("--stream");
  if (sendText !== null) args.push("--send", sendText);
  if (core !== null) args.push("--core", String(core));
  if (cfg.json === true) args.push("--json");
  return args;
}

export function buildProbeFaultDumpArgs(cfg: ProbeFaultDumpConfig = {}): string[] {
  const target = parseTarget(cfg.target, false);
  const serial = parseSerial(cfg.serial);
  const speed = parseSpeedKhz(cfg.speedKhz);
  const core = parseCoreIndex(cfg.core);

  const args: string[] = ["fault-dump"];
  if (target) args.push("--target", target);
  if (serial) args.push("--serial", serial);
  if (speed !== null) args.push("--speed", String(speed));
  if (core !== null) args.push("--core", String(core));
  if (cfg.json !== false) args.push("--json");
  return args;
}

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

export function parseProbeErrorReceipt(text: string): ProbeErrorReceipt | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!isRecord(parsed)) continue;
      if (parsed.status === "ERROR" && typeof parsed.reason === "string") {
        const code = typeof parsed.code === "number" ? parsed.code : ProbeExitCode.Error;
        const detail = typeof parsed.detail === "string" ? parsed.detail : undefined;
        return { status: "ERROR", code, reason: parsed.reason, detail };
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return null;
}

function parseJsonObject(stdout: string, label: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(extractLastJsonLine(stdout));
  } catch (err) {
    throw new Error(
      `Invalid JSON from ra8_probe ${label}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isRecord(raw)) {
    throw new Error(`Unexpected ra8_probe ${label} JSON receipt`);
  }
  if (raw.status === "ERROR" && typeof raw.reason === "string") {
    const code = typeof raw.code === "number" ? raw.code : ProbeExitCode.Error;
    throw new ProbeCliError(`ra8_probe ${label} error (code=${code}): ${raw.reason}`, {
      exitCode: code,
      signal: null,
      stdout,
      reason: raw.reason,
      errorReceipt: {
        status: "ERROR",
        code,
        reason: raw.reason,
        detail: typeof raw.detail === "string" ? raw.detail : undefined,
      },
    });
  }
  return raw;
}

export function parseProbeListJson(stdout: string): ProbeListReceipt {
  const raw = parseJsonObject(stdout, "list");
  if (typeof raw.status !== "string" || !Array.isArray(raw.probes)) {
    throw new Error("Unexpected ra8_probe list JSON receipt");
  }
  const probes: ProbeEntry[] = [];
  for (const entry of raw.probes) {
    if (!isRecord(entry) || typeof entry.serial !== "string" || typeof entry.transport !== "string") {
      throw new Error("Invalid probe entry in ra8_probe list JSON");
    }
    probes.push({
      vid: typeof entry.vid === "string" ? entry.vid : "0000",
      pid: typeof entry.pid === "string" ? entry.pid : "0000",
      serial: entry.serial,
      transport: entry.transport,
      product: typeof entry.product === "string" ? entry.product : entry.transport,
      vcom_path: typeof entry.vcom_path === "string" ? entry.vcom_path : null,
    });
  }
  return {
    status: raw.status,
    count: typeof raw.count === "number" ? raw.count : probes.length,
    probes,
  };
}

export function parseProbeTargetsJson(stdout: string): ProbeTargetsReceipt {
  const raw: unknown = JSON.parse(extractLastJsonLine(stdout));
  if (isRecord(raw) && raw.status === "ERROR" && typeof raw.reason === "string") {
    const code = typeof raw.code === "number" ? raw.code : ProbeExitCode.Error;
    throw new ProbeCliError(`ra8_probe targets error (code=${code}): ${raw.reason}`, {
      exitCode: code,
      signal: null,
      stdout,
      reason: raw.reason,
      errorReceipt: { status: "ERROR", code, reason: raw.reason },
    });
  }
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.targets)
      ? raw.targets
      : null;
  if (!list) {
    throw new Error("Invalid ra8_probe targets JSON receipt");
  }
  const targets: ProbeTargetEntry[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== "string") {
      throw new Error("Invalid target entry in ra8_probe targets JSON");
    }
    targets.push({
      id: item.id,
      board: typeof item.board === "string" ? item.board : item.id,
      part_number: typeof item.part_number === "string" ? item.part_number : "",
      cores: typeof item.cores === "number" ? item.cores : 1,
      nv_kind: typeof item.nv_kind === "string" ? item.nv_kind : "unknown",
      code_base: typeof item.code_base === "number" ? item.code_base : 0,
      code_size: typeof item.code_size === "number" ? item.code_size : 0,
      sram_base: typeof item.sram_base === "number" ? item.sram_base : 0,
      sram_size: typeof item.sram_size === "number" ? item.sram_size : 0,
    });
  }
  return {
    status: isRecord(raw) && typeof raw.status === "string" ? raw.status : "OK",
    targets,
  };
}

export function parseProbeInfoJson(stdout: string): ProbeInfoReceipt {
  const raw = parseJsonObject(stdout, "info");
  if (typeof raw.status !== "string" || typeof raw.cpuid !== "number") {
    throw new Error("Invalid ra8_probe info JSON receipt");
  }
  return {
    status: raw.status,
    target: typeof raw.target === "string" ? raw.target : null,
    vtref_mv: typeof raw.vtref_mv === "number" ? raw.vtref_mv : null,
    dpidr: typeof raw.dpidr === "number" ? raw.dpidr : 0,
    cpuid: raw.cpuid,
    dhcsr: typeof raw.dhcsr === "number" ? raw.dhcsr : 0,
    lockup: Boolean(raw.lockup),
    halted: Boolean(raw.halted),
    pnr: typeof raw.pnr === "string" ? raw.pnr : null,
  };
}

export function parseProbeFlashJson(stdout: string): ProbeFlashReceipt {
  const raw = parseJsonObject(stdout, "flash");
  if (
    typeof raw.status !== "string" ||
    typeof raw.target !== "string" ||
    typeof raw.bytes !== "number"
  ) {
    throw new Error("Unexpected ra8_probe flash JSON receipt");
  }
  return {
    status: raw.status,
    target: raw.target,
    format: typeof raw.format === "string" ? raw.format : "elf",
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : "",
    segments: typeof raw.segments === "number" ? raw.segments : 0,
    bytes: raw.bytes,
    stripped_segments: typeof raw.stripped_segments === "number" ? raw.stripped_segments : 0,
    stripped_bytes: typeof raw.stripped_bytes === "number" ? raw.stripped_bytes : 0,
    verified: Boolean(raw.verified),
    reset: Boolean(raw.reset),
    running: Boolean(raw.running),
  };
}

export function parseProbeVerifyJson(stdout: string): ProbeVerifyReceipt {
  const raw = parseJsonObject(stdout, "verify");
  if (typeof raw.status !== "string" || typeof raw.target !== "string") {
    throw new Error("Invalid ra8_probe verify JSON receipt");
  }
  return {
    status: raw.status,
    target: raw.target,
    segments: typeof raw.segments === "number" ? raw.segments : 0,
    bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
    mismatch_addr: typeof raw.mismatch_addr === "number" ? raw.mismatch_addr : null,
    expected: typeof raw.expected === "number" ? raw.expected : null,
    actual: typeof raw.actual === "number" ? raw.actual : null,
  };
}

export function parseProbeEraseJson(stdout: string): ProbeEraseReceipt {
  const raw = parseJsonObject(stdout, "erase");
  if (typeof raw.status !== "string" || typeof raw.target !== "string") {
    throw new Error("Invalid ra8_probe erase JSON receipt");
  }
  return {
    status: raw.status,
    target: raw.target,
    kind: typeof raw.kind === "string" ? raw.kind : "chip",
    addr: typeof raw.addr === "number" ? raw.addr : 0,
    bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
  };
}

export function parseProbeResetJson(stdout: string): ProbeResetReceipt {
  const raw = parseJsonObject(stdout, "reset");
  if (typeof raw.status !== "string") {
    throw new Error("Invalid ra8_probe reset JSON receipt");
  }
  return {
    status: raw.status,
    halted: Boolean(raw.halted),
  };
}

export function parseProbeWakeJson(stdout: string): ProbeWakeReceipt {
  const raw = parseJsonObject(stdout, "wake");
  if (typeof raw.status !== "string" || typeof raw.target !== "string") {
    throw new Error("Invalid ra8_probe wake JSON receipt");
  }
  return {
    status: raw.status,
    target: raw.target,
    attempts: typeof raw.attempts === "number" ? raw.attempts : 0,
    lpscr_cleared: Boolean(raw.lpscr_cleared),
    flashed_recovery: Boolean(raw.flashed_recovery),
  };
}

export function parseProbeMemprobeJson(stdout: string): ProbeMemprobeReceipt {
  const raw = parseJsonObject(stdout, "memprobe");
  if (
    typeof raw.status !== "string" ||
    typeof raw.symbol !== "string" ||
    typeof raw.delta !== "number"
  ) {
    throw new Error("Invalid ra8_probe memprobe JSON receipt");
  }
  return {
    status: raw.status,
    board: typeof raw.board === "string" ? raw.board : "",
    serial: typeof raw.serial === "number" || typeof raw.serial === "string" ? raw.serial : 0,
    cpuid: typeof raw.cpuid === "number" ? raw.cpuid : 0,
    elf_sha256: typeof raw.elf_sha256 === "string" ? raw.elf_sha256 : "",
    symbol: raw.symbol,
    addr: typeof raw.addr === "number" ? raw.addr : 0,
    before: typeof raw.before === "number" ? raw.before : 0,
    after: typeof raw.after === "number" ? raw.after : 0,
    delta: raw.delta,
    min_advance: typeof raw.min_advance === "number" ? raw.min_advance : 0,
    flashed_segments: typeof raw.flashed_segments === "number" ? raw.flashed_segments : 0,
    skipped_option_segments:
      typeof raw.skipped_option_segments === "number" ? raw.skipped_option_segments : 0,
    failure_symbol: typeof raw.failure_symbol === "string" ? raw.failure_symbol : null,
    failure_before: typeof raw.failure_before === "number" ? raw.failure_before : null,
    failure_after: typeof raw.failure_after === "number" ? raw.failure_after : null,
    failure_delta: typeof raw.failure_delta === "number" ? raw.failure_delta : null,
  };
}

export function parseProbeMem32Json(stdout: string): ProbeMem32Receipt {
  const raw = parseJsonObject(stdout, "memprobe");
  if (
    typeof raw.status !== "string" ||
    typeof raw.addr !== "number" ||
    !Array.isArray(raw.words)
  ) {
    throw new Error("Invalid ra8_probe mem32 JSON receipt");
  }
  const words: number[] = [];
  for (const w of raw.words) {
    if (typeof w !== "number") {
      throw new Error("Invalid word in ra8_probe mem32 JSON receipt");
    }
    words.push(w >>> 0);
  }
  return {
    status: raw.status,
    op: typeof raw.op === "string" ? raw.op : "read32",
    addr: raw.addr >>> 0,
    words,
  };
}

export function parseProbeRttJson(stdout: string): ProbeRttReceipt {
  const raw = parseJsonObject(stdout, "rtt");
  if (typeof raw.status !== "string" || typeof raw.text !== "string") {
    throw new Error("Invalid ra8_probe rtt JSON receipt");
  }
  return {
    status: raw.status,
    mode: typeof raw.mode === "string" ? raw.mode : "live",
    target: typeof raw.target === "string" ? raw.target : "",
    addr: typeof raw.addr === "number" ? raw.addr >>> 0 : 0,
    bytes_read: typeof raw.bytes_read === "number" ? raw.bytes_read : raw.text.length,
    overwritten: Boolean(raw.overwritten),
    elapsed_ms: typeof raw.elapsed_ms === "number" ? raw.elapsed_ms : 0,
    text: raw.text,
  };
}

function parseFaultCoreEntry(
  entry: Record<string, unknown>,
  fallbackCore: number
): ProbeFaultCoreState {
  const num = (k: string): number =>
    typeof entry[k] === "number" ? (entry[k] as number) >>> 0 : 0;
  return {
    core: typeof entry.core === "number" ? entry.core : fallbackCore,
    name: typeof entry.name === "string" ? entry.name : `cpu${fallbackCore}`,
    halted: typeof entry.halted === "boolean" ? entry.halted : undefined,
    lockup: typeof entry.lockup === "boolean" ? entry.lockup : undefined,
    pc: num("pc"),
    lr: num("lr"),
    sp: num("sp"),
    xpsr: num("xpsr"),
    dhcsr: num("dhcsr"),
    cfsr: num("cfsr"),
    hfsr: num("hfsr"),
    mmfar: num("mmfar"),
    bfar: num("bfar"),
    shcsr: num("shcsr"),
    sfsr: typeof entry.sfsr === "number" ? entry.sfsr >>> 0 : undefined,
    sfar: typeof entry.sfar === "number" ? entry.sfar >>> 0 : undefined,
  };
}

export function parseProbeFaultDumpJson(stdout: string): ProbeFaultDumpReceipt {
  const raw = parseJsonObject(stdout, "fault-dump");
  if (typeof raw.status !== "string") {
    throw new Error("Invalid ra8_probe fault-dump JSON receipt");
  }
  const cores: ProbeFaultCoreState[] = [];
  if (Array.isArray(raw.cores)) {
    raw.cores.forEach((item, idx) => {
      if (isRecord(item)) cores.push(parseFaultCoreEntry(item, idx));
    });
  } else if (isRecord(raw.cpu0) || isRecord(raw.cpu1)) {
    if (isRecord(raw.cpu0)) cores.push(parseFaultCoreEntry(raw.cpu0, 0));
    if (isRecord(raw.cpu1)) cores.push(parseFaultCoreEntry(raw.cpu1, 1));
  } else if (typeof raw.pc === "number" || typeof raw.cfsr === "number") {
    cores.push(parseFaultCoreEntry(raw, 0));
  } else {
    throw new Error("Invalid ra8_probe fault-dump JSON receipt: missing core register state");
  }
  return {
    status: raw.status,
    target: typeof raw.target === "string" ? raw.target : null,
    cores,
  };
}

export function decodeCfsrFlags(cfsr: number): string[] {
  const flags: string[] = [];
  const bits: Array<[number, string]> = [
    [0, "IACCVIOL"],
    [1, "DACCVIOL"],
    [3, "MUNSTKERR"],
    [4, "MSTKERR"],
    [5, "MLSPERR"],
    [7, "MMARVALID"],
    [8, "IBUSERR"],
    [9, "PRECISERR"],
    [10, "IMPRECISERR"],
    [11, "UNSTKERR"],
    [12, "STKERR"],
    [13, "LSPERR"],
    [15, "BFARVALID"],
    [16, "UNDEFINSTR"],
    [17, "INVSTATE"],
    [18, "INVPC"],
    [19, "NOCP"],
    [20, "STKOF"],
    [24, "UNALIGNED"],
    [25, "DIVBYZERO"],
  ];
  for (const [bit, name] of bits) {
    if (((cfsr >>> bit) & 1) !== 0) flags.push(name);
  }
  return flags;
}

export function parseProbeGdbListeningLine(line: string): ProbeGdbEndpoint | null {
  const trimmed = line.trim();
  if (!trimmed || GDB_ERROR_LINE_RE.test(trimmed)) return null;

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        isRecord(parsed) &&
        typeof parsed.host === "string" &&
        typeof parsed.port === "number" &&
        Number.isInteger(parsed.port) &&
        parsed.port >= 1 &&
        parsed.port <= 65535
      ) {
        return {
          host: parsed.host,
          port: parsed.port,
          target: typeof parsed.target === "string" ? parsed.target : undefined,
        };
      }
    } catch {
      // Not JSON; fall through to text regex.
    }
  }

  const m = GDB_LISTENING_RE.exec(trimmed);
  if (!m) return null;
  let host = m[1]!;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const target = m[3];
  return target ? { host, port, target } : { host, port };
}

export function waitForProbeGdbEndpoint(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs = 10_000,
  opts?: { keepStreamsOpen?: boolean }
): Promise<ProbeGdbEndpoint> {
  return new Promise((resolve, reject) => {
    let settled = false;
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
      if (!opts?.keepStreamsOpen) {
        stdout?.destroy();
        stderr?.destroy();
      }
    };

    const finishOk = (endpoint: ProbeGdbEndpoint) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(endpoint);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onError = (err: Error) => finishErr(err);

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      const tail = (errBuf + outDecoder.end() + errDecoder.end()).trim();
      if (tail) {
        for (const line of tail.split(/\r?\n/)) {
          const parsed = parseProbeGdbListeningLine(line);
          if (parsed && code === 0) {
            finishOk(parsed);
            return;
          }
        }
        diagTail = safeTailSlice(diagTail + "\n" + tail, MAX_DIAG_TAIL);
      }
      const errReceipt = parseProbeErrorReceipt(diagTail);
      const reason = errReceipt?.reason ?? formatProbeExitReason(code);
      const detailLines = diagTail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const matchingError = detailLines.find((l) => GDB_ERROR_LINE_RE.test(l));
      const detail = errReceipt?.reason ?? matchingError ?? diagTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(
        new ProbeCliError(
          `ra8_probe gdb exited prematurely (${reason}; code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`,
          {
            exitCode: code,
            signal: sig,
            stderr: detail,
            reason,
            errorReceipt: errReceipt,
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
      const errReceipt = parseProbeErrorReceipt(stderr) ?? parseProbeErrorReceipt(stdout);
      const reason = errReceipt?.reason ?? formatProbeExitReason(code);
      const detail = errReceipt?.reason ?? safeTailSlice((stderr || stdout).trim(), MAX_DIAG_TAIL);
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
            errorReceipt: errReceipt,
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
