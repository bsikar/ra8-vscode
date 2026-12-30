/**
 * Minimal binary `fw_rpc` wire codecs for `ra8_emulator serve`
 * (matching `src/interfaces/rpc/session/rpc.zig`, `ext_wire.zig`,
 * `coverage_handlers.zig`, and `lab_handlers.zig`).
 */

export const HEADER_BYTES = 6;
export const PROTOCOL_MAGIC = 0x52384152; // "RA8R" LE
export const PROTOCOL_VERSION = 1;
/** Matches `rpc.zig` `max_payload` (1 MiB) + response envelope headroom. */
export const MAX_PAYLOAD = 1_048_576 + 1024;
/** Conservative threshold under `ra8-emulator` `ext_wire.max_blob` (~1 MiB) for raw RGBA8888 snapshots. */
export const MAX_RAW_RGBA_SNAPSHOT_BYTES = 900_000;
/** Maximum accepted display dimension on either axis (prevents OOM on malformed frames). */
export const MAX_DISPLAY_DIM = 4096;
/** Maximum bytes per `ConsoleInput` (`0x0136`) RPC call (`intervene.zig`). */
export const MAX_CONSOLE_INPUT_BYTES = 4096;
/** Default client capability mask (`rpc.zig` `0x0048_7FFF` | `transport_cap 0x8000`). */
export const DEFAULT_HELLO_CAPS = 0x0048_ffff;
/** Capability bit 26 indicating server assigned observer (read-only) role (`rpc.zig`). */
export const OBSERVER_CAP = 1 << 26;

export const UART_CHANNEL_ITM = 254;
export const UART_CHANNEL_ALL = 255;

const RFC6455_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_QUERY_PARAMS = new Set(["ticket", "token", "access_token", "auth", "bearer"]);

export enum Kind {
  Hello = 1,
  Request = 2,
  Response = 3,
  Event = 4,
  Fault = 5,
}

export enum RpcCode {
  UnknownMethod = 1,
  BadArgs = 2,
  Failed = 3,
  VersionMismatch = 4,
  BadMagic = 5,
  NotReady = 6,
}

export enum AppCode {
  Refused = 0x0100,
  NoCore = 0x0101,
  TooLong = 0x0102,
  History = 0x0103,
  NoSession = 0x0104,
  ReadOnly = 0x0105,
  Forbidden = 0x0106,
  LeaseRequired = 0x0107,
  QuotaExceeded = 0x0108,
  EpochMismatch = 0x0109,
}

export enum Core {
  Cpu0 = 0,
  Cpu1 = 1,
}

export enum RunMode {
  Run = 0,
  Cont = 1,
  Step = 2,
  Next = 3,
  Finish = 4,
}

export enum Direction {
  Fwd = 0,
  Back = 1,
}

export enum InputKind {
  Tap = 0,
  Swipe = 1,
  LongPress = 2,
  Button = 3,
}

export enum EventKind {
  LedChanged = 15,
}

export enum Topic {
  Stop = 0x0100,
  Uart = 0x0101,
  LcdDirty = 0x0103,
  Session = 0x0105,
}

export enum Method {
  Run = 0x0101,
  Pause = 0x0102,
  Subscribe = 0x010d,
  Now = 0x010f,
  Interrupt = 0x0110,
  Input = 0x011f,
  BoardParts = 0x0127,
  Seek = 0x012c,
  ConsoleInput = 0x0136,
  Play = 0x0138,
  ResetImage = 0x013f,
  CoverageSnapshot = 0x01ab,
  CoverageReset = 0x01ac,
  LabLogicSnapshot = 0x01ad,
  LabAudioPoll = 0x01ae,
  DisplaySnapshot = 0x01d2,
  UartTail = 0x01d8,
}

export enum DisplayFormat {
  Png = 0,
  Rgba8888 = 1,
  Rgb565 = 2,
}

export enum LogicFormat {
  Json = 0,
  Vcd = 1,
}

export interface Hello {
  magic: number;
  version: number;
  caps: number;
}

export interface ResponseEnvelope {
  id: number;
  ok: boolean;
  code?: number;
  payload: Uint8Array;
}

export interface EventEnvelope {
  topic: number;
  payload: Uint8Array;
}

export interface FaultEnvelope {
  code: number;
  version: number;
}

export interface DirtyRect {
  core: Core;
  x: number;
  y: number;
  width: number;
  height: number;
  virtualNs: bigint;
  pixels: Uint8Array;
}

export interface DisplaySnapshot {
  format: DisplayFormat;
  width: number;
  height: number;
  frameSeq: bigint;
  virtualNs: bigint;
  bytes: Uint8Array;
}

export interface CoverageSnapshot {
  json: string;
}

export interface LabLogicSnapshot {
  format: LogicFormat;
  nowNs: bigint;
  totalEvents: bigint;
  returnedEvents: number;
  truncated: boolean;
  data: Uint8Array;
}

export interface LabAudioPoll {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  nextSeq: bigint;
  droppedSamples: bigint;
  pcmLe16: Uint8Array;
}

export interface UartTailReply {
  channel: number;
  nextSeq: bigint;
  dropped: bigint;
  bytes: Uint8Array;
}

export interface UartEvent {
  core: Core;
  channel: number;
  virtualNs: bigint;
  bytes: Uint8Array;
}

export interface SessionEvent {
  core: Core;
  kind: number;
  address: number;
}

export interface BoardParts {
  panel: string;
  panelWidth: number;
  panelHeight: number;
  ledNames: string[];
  ledColors: number[];
  switchNames: string[];
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function isLoopbackUrl(url: string | URL): boolean {
  try {
    const parsed = typeof url === "string" ? new URL(url.trim()) : url;
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isObserverCaps(caps: number): boolean {
  return ((caps >>> 0) & OBSERVER_CAP) !== 0;
}

export function isValidWsSubprotocolToken(token: string): boolean {
  return token.length > 0 && RFC6455_TOKEN_RE.test(token);
}

export function buildAuthSubprotocols(
  kind: "ticket" | "bearer",
  secret: string
): string[] | null {
  const entry = `ra8-${kind}.${secret}`;
  if (!isValidWsSubprotocolToken(entry)) return null;
  return ["ra8-rpc", entry];
}

export function validateServeWsUrl(wsUrl: string): URL {
  let u: URL;
  try {
    u = new URL(wsUrl.trim());
  } catch {
    throw new Error(`Invalid serve WebSocket URL: ${wsUrl}`);
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    throw new Error(`Unsupported serve URL scheme "${u.protocol}" (expected ws: or wss:)`);
  }
  return u;
}

export function normalizePoolKey(wsUrl: string): string {
  try {
    return validateServeWsUrl(wsUrl).href;
  } catch {
    return wsUrl.trim();
  }
}

export function validateWebWorkbenchUrl(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid web workbench URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported web workbench URL scheme "${u.protocol}" (expected http: or https:)`);
  }
  // Never propagate embedded credentials, auth query tokens (any casing), or fragments into browser/iframe URLs.
  u.username = "";
  u.password = "";
  for (const key of Array.from(u.searchParams.keys())) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      u.searchParams.delete(key);
    }
  }
  u.hash = "";
  return u;
}

export function rgb565ToRgba(src: Uint8Array, pixelCount: number): Uint8Array {
  const out = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const val = (src[i * 2] ?? 0) | ((src[i * 2 + 1] ?? 0) << 8);
    const r5 = (val >> 11) & 0x1f;
    const g6 = (val >> 5) & 0x3f;
    const b5 = val & 0x1f;
    const o = i * 4;
    out[o] = (r5 << 3) | (r5 >> 2);
    out[o + 1] = (g6 << 2) | (g6 >> 4);
    out[o + 2] = (b5 << 3) | (b5 >> 2);
    out[o + 3] = 255;
  }
  return out;
}

export function rgb565ToCssHex(rgb565: number): string {
  const val = rgb565 & 0xffff;
  const r5 = (val >> 11) & 0x1f;
  const g6 = (val >> 5) & 0x3f;
  const b5 = val & 0x1f;
  const r = (r5 << 3) | (r5 >> 2);
  const g = (g6 << 2) | (g6 >> 4);
  const b = (b5 << 3) | (b5 >> 2);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/**
 * Compute WCAG 2.1 contrasting foreground (`#000000` or `#ffffff`) for a `#rrggbb` background.
 */
export function contrastTextForHex(hex: string): "#000000" | "#ffffff" {
  const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!match) return "#ffffff";
  const linearize = (channelHex: string): number => {
    const s = parseInt(channelHex, 16) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const r = linearize(match[1]!);
  const g = linearize(match[2]!);
  const b = linearize(match[3]!);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const contrastWhite = (1.0 + 0.05) / (lum + 0.05);
  const contrastBlack = (lum + 0.05) / (0.0 + 0.05);
  return contrastBlack >= contrastWhite ? "#000000" : "#ffffff";
}

export function encodeFrame(kind: Kind, payload: Uint8Array): Uint8Array {
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(`Oversize RPC frame: ${payload.length}`);
  }
  const frame = new Uint8Array(HEADER_BYTES + payload.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, payload.length, true);
  view.setUint16(4, kind, true);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

export function splitFrames(buffer: Uint8Array): {
  frames: Array<{ kind: Kind; payload: Uint8Array }>;
  remainder: Uint8Array;
} {
  const frames: Array<{ kind: Kind; payload: Uint8Array }> = [];
  let offset = 0;
  while (buffer.length - offset >= HEADER_BYTES) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + offset, HEADER_BYTES);
    const length = view.getUint32(0, true);
    const kind = view.getUint16(4, true) as Kind;
    if (length > MAX_PAYLOAD) throw new Error(`Oversize RPC frame: ${length}`);
    const total = HEADER_BYTES + length;
    if (buffer.length - offset < total) break;
    frames.push({ kind, payload: buffer.subarray(offset + HEADER_BYTES, offset + total) });
    offset += total;
  }
  return {
    frames,
    remainder: offset < buffer.length ? buffer.subarray(offset) : new Uint8Array(0),
  };
}

export function encodeHello(caps = DEFAULT_HELLO_CAPS): Uint8Array {
  const buf = new Uint8Array(10);
  const view = new DataView(buf.buffer);
  view.setUint32(0, PROTOCOL_MAGIC, true);
  view.setUint16(4, PROTOCOL_VERSION, true);
  view.setUint32(6, caps >>> 0, true);
  return buf;
}

export function decodeHello(payload: Uint8Array): Hello {
  if (payload.length < 10) throw new Error("Truncated Hello");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    magic: view.getUint32(0, true),
    version: view.getUint16(4, true),
    caps: view.getUint32(6, true),
  };
}

export function encodeRequest(id: number, method: Method, args?: Uint8Array): Uint8Array {
  const len = args ? args.length : 0;
  const buf = new Uint8Array(10 + len);
  const view = new DataView(buf.buffer);
  view.setUint32(0, id, true);
  view.setUint16(4, method, true);
  view.setUint32(6, len, true);
  if (args && len > 0) buf.set(args, 10);
  return buf;
}

export function decodeResponse(payload: Uint8Array): ResponseEnvelope {
  if (payload.length < 5) throw new Error("Truncated Response");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const id = view.getUint32(0, true);
  const tag = view.getUint8(4);
  if (tag === 0) {
    if (payload.length < 9) throw new Error("Truncated Response ok header");
    const len = view.getUint32(5, true);
    if (payload.length < 9 + len) throw new Error("Truncated Response ok body");
    return { id, ok: true, payload: payload.subarray(9, 9 + len) };
  }
  if (tag === 1) {
    if (payload.length < 7) throw new Error("Truncated Response err code");
    return { id, ok: false, code: view.getUint16(5, true), payload: new Uint8Array(0) };
  }
  throw new Error(`Unknown Response tag ${tag}`);
}

export function decodeEvent(payload: Uint8Array): EventEnvelope {
  if (payload.length < 6) throw new Error("Truncated Event");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const topic = view.getUint16(0, true);
  const len = view.getUint32(2, true);
  if (payload.length < 6 + len) throw new Error("Truncated Event body");
  return { topic, payload: payload.subarray(6, 6 + len) };
}

export function decodeFault(payload: Uint8Array): FaultEnvelope {
  if (payload.length < 4) throw new Error("Truncated Fault");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    code: view.getUint16(0, true),
    version: view.getUint16(2, true),
  };
}

export function faultCodeName(code: number): string {
  switch (code) {
    case RpcCode.UnknownMethod:
      return "unknown_method";
    case RpcCode.BadArgs:
      return "bad_args";
    case RpcCode.Failed:
      return "failed";
    case RpcCode.VersionMismatch:
      return "version_mismatch";
    case RpcCode.BadMagic:
      return "bad_magic";
    case RpcCode.NotReady:
      return "not_ready";
    default:
      return `code_${code}`;
  }
}

export function rpcErrorMessage(code: number): string {
  switch (code) {
    case RpcCode.UnknownMethod:
      return "Unknown RPC method";
    case RpcCode.BadArgs:
      return "Invalid RPC arguments";
    case RpcCode.Failed:
      return "RPC call failed";
    case RpcCode.VersionMismatch:
      return "Protocol version mismatch";
    case RpcCode.BadMagic:
      return "Invalid protocol magic";
    case RpcCode.NotReady:
      return "Target session not ready";
    case AppCode.Refused:
      return "Operation refused by emulator";
    case AppCode.NoCore:
      return "Requested CPU core is not available";
    case AppCode.TooLong:
      return "Payload too large (TooLong)";
    case AppCode.History:
      return "Time-travel history is not enabled (pass --history to ra8_emulator serve)";
    case AppCode.NoSession:
      return "No active emulator session";
    case AppCode.ReadOnly:
      return "Session is read-only (observer)";
    case AppCode.Forbidden:
      return "Operation forbidden";
    case AppCode.LeaseRequired:
      return "Controller lease required";
    case AppCode.QuotaExceeded:
      return "Execution quota exceeded";
    case AppCode.EpochMismatch:
      return "Session epoch mismatch";
    default:
      return `RPC error`;
  }
}

export function encodeCoreOnly(core: Core): Uint8Array {
  return new Uint8Array([core]);
}

export function encodeRun(core: Core, mode: RunMode, budget = 0n): Uint8Array {
  const buf = new Uint8Array(10);
  const view = new DataView(buf.buffer);
  view.setUint8(0, core);
  view.setUint8(1, mode);
  view.setBigUint64(2, budget, true);
  return buf;
}

export function encodePlay(dir: Direction = Direction.Fwd, speedMilli = 0n): Uint8Array {
  const buf = new Uint8Array(9);
  const view = new DataView(buf.buffer);
  view.setUint8(0, dir);
  view.setBigUint64(1, speedMilli, true);
  return buf;
}

export function decodeNow(data: Uint8Array): bigint {
  if (data.length < 8) throw new Error("Truncated Now response");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return view.getBigUint64(0, true);
}

export function encodeSubscribe(core: Core, topic: Topic, rateHz = 0): Uint8Array {
  const buf = new Uint8Array(5);
  const view = new DataView(buf.buffer);
  view.setUint8(0, core);
  view.setUint16(1, topic, true);
  view.setUint16(3, rateHz, true);
  return buf;
}

export function encodeInput(args: {
  core: Core;
  atNs?: bigint;
  kind: InputKind;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  durationNs?: bigint;
  button?: number;
}): Uint8Array {
  const buf = new Uint8Array(27);
  const view = new DataView(buf.buffer);
  view.setUint8(0, args.core);
  view.setBigUint64(1, args.atNs ?? 0n, true);
  view.setUint8(9, args.kind);
  view.setUint16(10, args.x ?? 0, true);
  view.setUint16(12, args.y ?? 0, true);
  view.setUint16(14, args.toX ?? 0, true);
  view.setUint16(16, args.toY ?? 0, true);
  view.setBigUint64(18, args.durationNs ?? 0n, true);
  view.setUint8(26, args.button ?? 0);
  return buf;
}

export function encodeSeek(target: string): Uint8Array {
  const raw = textEnc.encode(target);
  if (raw.length > 256) throw new Error("Seek target too long");
  const buf = new Uint8Array(4 + raw.length);
  new DataView(buf.buffer).setUint32(0, raw.length, true);
  buf.set(raw, 4);
  return buf;
}

export function encodeConsoleInput(core: Core, bytes: Uint8Array): Uint8Array {
  if (bytes.length > MAX_CONSOLE_INPUT_BYTES) {
    throw new Error(`ConsoleInput payload exceeds ${MAX_CONSOLE_INPUT_BYTES} bytes (${bytes.length})`);
  }
  const buf = new Uint8Array(5 + bytes.length);
  const view = new DataView(buf.buffer);
  view.setUint8(0, core);
  view.setUint32(1, bytes.length, true);
  buf.set(bytes, 5);
  return buf;
}

export function encodeDisplaySnapshot(format: DisplayFormat = DisplayFormat.Png): Uint8Array {
  return new Uint8Array([format]);
}

export function decodeDisplaySnapshot(data: Uint8Array): DisplaySnapshot {
  if (data.length < 29) throw new Error("Truncated DisplaySnapshot");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const format = view.getUint8(0);
  if (
    format !== DisplayFormat.Png &&
    format !== DisplayFormat.Rgba8888 &&
    format !== DisplayFormat.Rgb565
  ) {
    throw new Error(`Unknown DisplaySnapshot format: ${format}`);
  }
  const width = view.getUint32(1, true);
  const height = view.getUint32(5, true);
  if (width > MAX_DISPLAY_DIM || height > MAX_DISPLAY_DIM) {
    throw new Error(`DisplaySnapshot dimensions exceed limit: ${width}x${height}`);
  }
  const frameSeq = view.getBigUint64(9, true);
  const virtualNs = view.getBigUint64(17, true);
  const byteLen = view.getUint32(25, true);
  if (data.length < 29 + byteLen) throw new Error("Truncated DisplaySnapshot bytes");
  const bytes = data.subarray(29, 29 + byteLen);
  if (format === DisplayFormat.Rgba8888) {
    const expected = width * height * 4;
    if (bytes.length !== expected) {
      throw new Error(
        `Invalid RGBA8888 DisplaySnapshot byte length: got ${bytes.length}, expected ${expected} for ${width}x${height}`
      );
    }
  } else if (format === DisplayFormat.Rgb565) {
    const expected = width * height * 2;
    if (bytes.length !== expected) {
      throw new Error(
        `Invalid RGB565 DisplaySnapshot byte length: got ${bytes.length}, expected ${expected} for ${width}x${height}`
      );
    }
  }
  return { format, width, height, frameSeq, virtualNs, bytes };
}

export function displaySnapshotToRgba(snap: DisplaySnapshot): Uint8Array | null {
  if (snap.format === DisplayFormat.Rgba8888) {
    return snap.bytes;
  }
  if (snap.format === DisplayFormat.Rgb565) {
    return rgb565ToRgba(snap.bytes, snap.width * snap.height);
  }
  return null;
}

export function chooseSnapshotFormat(width: number, height: number, forcePng = false): DisplayFormat {
  if (forcePng || width <= 0 || height <= 0) return DisplayFormat.Png;
  return width * height * 4 <= MAX_RAW_RGBA_SNAPSHOT_BYTES
    ? DisplayFormat.Rgba8888
    : DisplayFormat.Png;
}

export function decodeCoverageSnapshot(data: Uint8Array): CoverageSnapshot {
  const off = { pos: 0 };
  const raw = readSlice(data, off);
  return { json: textDec.decode(raw) };
}

export function encodeLabLogicSnapshot(args?: {
  sinceNs?: bigint;
  untilNs?: bigint;
  maxEvents?: number;
  format?: LogicFormat;
}): Uint8Array {
  const buf = new Uint8Array(21);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, args?.sinceNs ?? 0n, true);
  view.setBigUint64(8, args?.untilNs ?? 0n, true);
  view.setUint32(16, (args?.maxEvents ?? 4096) >>> 0, true);
  view.setUint8(20, args?.format ?? LogicFormat.Json);
  return buf;
}

export function decodeLabLogicSnapshot(data: Uint8Array): LabLogicSnapshot {
  if (data.length < 26) throw new Error("Truncated LabLogicSnapshot");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const format = view.getUint8(0);
  if (format !== LogicFormat.Json && format !== LogicFormat.Vcd) {
    throw new Error(`Unknown LabLogicSnapshot format: ${format}`);
  }
  const nowNs = view.getBigUint64(1, true);
  const totalEvents = view.getBigUint64(9, true);
  const returnedEvents = view.getUint32(17, true);
  const truncated = view.getUint8(21) !== 0;
  const len = view.getUint32(22, true);
  if (data.length < 26 + len) throw new Error("Truncated LabLogicSnapshot data");
  return {
    format,
    nowNs,
    totalEvents,
    returnedEvents,
    truncated,
    data: data.subarray(26, 26 + len),
  };
}

export function encodeLabAudioPoll(sinceSeq = 0n, maxSamples = 8192): Uint8Array {
  const buf = new Uint8Array(12);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, sinceSeq, true);
  view.setUint32(8, maxSamples >>> 0, true);
  return buf;
}

export function decodeLabAudioPoll(data: Uint8Array): LabAudioPoll {
  if (data.length < 26) throw new Error("Truncated LabAudioPoll");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sampleRate = view.getUint32(0, true);
  const channels = view.getUint8(4);
  const bitsPerSample = view.getUint8(5);
  const nextSeq = view.getBigUint64(6, true);
  const droppedSamples = view.getBigUint64(14, true);
  const len = view.getUint32(22, true);
  if (data.length < 26 + len) throw new Error("Truncated LabAudioPoll PCM payload");
  return {
    sampleRate,
    channels,
    bitsPerSample,
    nextSeq,
    droppedSamples,
    pcmLe16: data.subarray(26, 26 + len),
  };
}

export function encodeUartTail(
  channel = UART_CHANNEL_ALL,
  sinceSeq = 0n,
  maxBytes = 16_384
): Uint8Array {
  const buf = new Uint8Array(13);
  const view = new DataView(buf.buffer);
  view.setUint8(0, channel & 0xff);
  view.setBigUint64(1, sinceSeq, true);
  view.setUint32(9, maxBytes >>> 0, true);
  return buf;
}

export function decodeUartTail(data: Uint8Array): UartTailReply {
  if (data.length < 21) throw new Error("Truncated UartTail reply");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const channel = view.getUint8(0);
  const nextSeq = view.getBigUint64(1, true);
  const dropped = view.getBigUint64(9, true);
  const len = view.getUint32(17, true);
  if (data.length < 21 + len) throw new Error("Truncated UartTail bytes");
  return {
    channel,
    nextSeq,
    dropped,
    bytes: data.subarray(21, 21 + len),
  };
}

export function decodeDirtyRect(data: Uint8Array): DirtyRect {
  if (data.length < 21) throw new Error("Truncated DirtyRect");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const x = view.getUint16(1, true);
  const y = view.getUint16(3, true);
  const width = view.getUint16(5, true);
  const height = view.getUint16(7, true);
  if (
    width > MAX_DISPLAY_DIM ||
    height > MAX_DISPLAY_DIM ||
    x + width > MAX_DISPLAY_DIM ||
    y + height > MAX_DISPLAY_DIM
  ) {
    throw new Error(
      `DirtyRect bounds exceed limit: (${x},${y})+${width}x${height} (max ${MAX_DISPLAY_DIM}x${MAX_DISPLAY_DIM})`
    );
  }
  const pixelLen = view.getUint32(17, true);
  if (data.length < 21 + pixelLen) throw new Error("Truncated DirtyRect pixels");
  return {
    core: view.getUint8(0) as Core,
    x,
    y,
    width,
    height,
    virtualNs: view.getBigUint64(9, true),
    pixels: data.subarray(21, 21 + pixelLen),
  };
}

export function isGrayscaleDirtyRect(rect: DirtyRect): boolean {
  const count = rect.width * rect.height;
  return count > 0 && rect.pixels.length === count;
}

export function decodeUart(data: Uint8Array): UartEvent {
  if (data.length < 14) throw new Error("Truncated Uart event");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const len = view.getUint32(10, true);
  if (data.length < 14 + len) throw new Error("Truncated Uart payload");
  return {
    core: view.getUint8(0) as Core,
    channel: view.getUint8(1),
    virtualNs: view.getBigUint64(2, true),
    bytes: data.subarray(14, 14 + len),
  };
}

export function decodeSessionEvent(data: Uint8Array): SessionEvent {
  if (data.length < 6) throw new Error("Truncated SessionEvent");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    core: view.getUint8(0) as Core,
    kind: view.getUint8(1),
    address: view.getUint32(2, true),
  };
}

export function decodeLedEvent(address: number): { index: number; on: boolean } {
  return { index: address & 0xff, on: (address & 0x100) !== 0 };
}

function readSlice(data: Uint8Array, off: { pos: number }): Uint8Array {
  if (off.pos + 4 > data.length) throw new Error("Truncated slice length");
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(off.pos, true);
  off.pos += 4;
  if (off.pos + len > data.length) throw new Error("Truncated slice data");
  const out = data.subarray(off.pos, off.pos + len);
  off.pos += len;
  return out;
}

export function decodeBoardParts(data: Uint8Array): BoardParts {
  const off = { pos: 0 };
  const panel = textDec.decode(readSlice(data, off));
  if (off.pos + 8 > data.length) throw new Error("Truncated BoardParts dims");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const panelWidth = view.getUint32(off.pos, true);
  const panelHeight = view.getUint32(off.pos + 4, true);
  if (panelWidth > MAX_DISPLAY_DIM || panelHeight > MAX_DISPLAY_DIM) {
    throw new Error(
      `BoardParts dimensions exceed limit: ${panelWidth}x${panelHeight} (max ${MAX_DISPLAY_DIM}x${MAX_DISPLAY_DIM})`
    );
  }
  off.pos += 8;
  const ledNamesRaw = textDec.decode(readSlice(data, off));
  const ledColorsRaw = readSlice(data, off);
  const ledColors: number[] = [];
  const cv = new DataView(ledColorsRaw.buffer, ledColorsRaw.byteOffset, ledColorsRaw.byteLength);
  for (let i = 0; i + 1 < ledColorsRaw.length; i += 2) ledColors.push(cv.getUint16(i, true));
  const switchNamesRaw = textDec.decode(readSlice(data, off));
  return {
    panel,
    panelWidth,
    panelHeight,
    ledNames: ledNamesRaw ? ledNamesRaw.split("\n") : [],
    ledColors,
    switchNames: switchNamesRaw ? switchNamesRaw.split("\n") : [],
  };
}

export function dirtyRectToRgba(rect: DirtyRect): Uint8Array {
  if (
    !Number.isInteger(rect.x) ||
    !Number.isInteger(rect.y) ||
    !Number.isInteger(rect.width) ||
    !Number.isInteger(rect.height) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width < 0 ||
    rect.height < 0 ||
    rect.width > MAX_DISPLAY_DIM ||
    rect.height > MAX_DISPLAY_DIM ||
    rect.x + rect.width > MAX_DISPLAY_DIM ||
    rect.y + rect.height > MAX_DISPLAY_DIM
  ) {
    throw new Error(
      `Invalid DirtyRect dimensions: (${rect.x},${rect.y})+${rect.width}x${rect.height} (max ${MAX_DISPLAY_DIM}x${MAX_DISPLAY_DIM})`
    );
  }
  const count = rect.width * rect.height;
  const src = rect.pixels;
  if (src.length === count * 2) {
    return rgb565ToRgba(src, count);
  }
  const out = new Uint8Array(count * 4);
  if (src.length === count * 4) {
    out.set(src);
  } else if (src.length === count * 3) {
    for (let i = 0; i < count; i++) {
      out[i * 4] = src[i * 3] ?? 0;
      out[i * 4 + 1] = src[i * 3 + 1] ?? 0;
      out[i * 4 + 2] = src[i * 3 + 2] ?? 0;
      out[i * 4 + 3] = 255;
    }
  } else if (src.length === count) {
    for (let i = 0; i < count; i++) {
      const g = src[i] ?? 0;
      out[i * 4] = g;
      out[i * 4 + 1] = g;
      out[i * 4 + 2] = g;
      out[i * 4 + 3] = 255;
    }
  } else {
    throw new Error(
      `Invalid DirtyRect pixel payload length: got ${src.length} bytes for ${rect.width}x${rect.height} (${count} pixels)`
    );
  }
  return out;
}

/**
 * Build the HTTP `/auth/ws-ticket` endpoint URL from a `ws://` or `wss://` URL,
 * validating the scheme and preserving any reverse-proxy base path.
 */
export function ticketEndpointFor(wsUrl: string, observer = false): string {
  const u = validateServeWsUrl(wsUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  const stripped = u.pathname.replace(/\/+$/, "").replace(/\/(?:ws|rpc)$/i, "");
  u.pathname = `${stripped}/auth/ws-ticket`;
  u.search = observer ? "?role=observer" : "";
  u.hash = "";
  return u.toString();
}
