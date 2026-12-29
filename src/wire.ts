/**
 * Minimal binary `fw_rpc` wire codecs for `ra8_emulator serve`
 * (matching `src/interfaces/rpc/session/rpc.zig` and `ext_wire.zig`).
 */

export const HEADER_BYTES = 6;
export const PROTOCOL_MAGIC = 0x52384152; // "RA8R" LE
export const PROTOCOL_VERSION = 1;
export const MAX_PAYLOAD = 16 * 1024 * 1024;
/** Conservative threshold under `ra8-emulator` `ext_wire.max_blob` (~1 MiB) for raw RGBA8888 snapshots. */
export const MAX_RAW_RGBA_SNAPSHOT_BYTES = 900_000;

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
  DisplaySnapshot = 0x01d2,
}

export enum DisplayFormat {
  Png = 0,
  Rgba8888 = 1,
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

export function encodeFrame(kind: Kind, payload: Uint8Array): Uint8Array {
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

export function encodeHello(caps = 0x0000_ffff): Uint8Array {
  const buf = new Uint8Array(10);
  const view = new DataView(buf.buffer);
  view.setUint32(0, PROTOCOL_MAGIC, true);
  view.setUint16(4, PROTOCOL_VERSION, true);
  view.setUint32(6, caps, true);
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
  if (format !== DisplayFormat.Png && format !== DisplayFormat.Rgba8888) {
    throw new Error(`Unknown DisplaySnapshot format: ${format}`);
  }
  const width = view.getUint32(1, true);
  const height = view.getUint32(5, true);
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
  }
  return { format, width, height, frameSeq, virtualNs, bytes };
}

export function chooseSnapshotFormat(width: number, height: number, forcePng = false): DisplayFormat {
  if (forcePng || width <= 0 || height <= 0) return DisplayFormat.Png;
  return width * height * 4 <= MAX_RAW_RGBA_SNAPSHOT_BYTES
    ? DisplayFormat.Rgba8888
    : DisplayFormat.Png;
}

export function decodeDirtyRect(data: Uint8Array): DirtyRect {
  if (data.length < 21) throw new Error("Truncated DirtyRect");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const pixelLen = view.getUint32(17, true);
  if (data.length < 21 + pixelLen) throw new Error("Truncated DirtyRect pixels");
  return {
    core: view.getUint8(0) as Core,
    x: view.getUint16(1, true),
    y: view.getUint16(3, true),
    width: view.getUint16(5, true),
    height: view.getUint16(7, true),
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
  const count = rect.width * rect.height;
  const out = new Uint8Array(count * 4);
  const src = rect.pixels;
  if (src.length === count * 2) {
    // RGB565 LE with exact integer bit-replication to RGB888
    for (let i = 0; i < count; i++) {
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
  } else if (src.length === count * 4) {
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

/** Build the HTTP `/auth/ws-ticket` endpoint URL from a `ws://` or `wss://` URL. */
export function ticketEndpointFor(wsUrl: string, observer = false): string {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = "/auth/ws-ticket";
  u.search = observer ? "?role=observer" : "";
  return u.toString();
}
