import assert from "node:assert/strict";
import test from "node:test";
import wire from "../dist/wire.js";
const {
  Core,
  EventKind,
  Kind,
  Method,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  RunMode,
  decodeDirtyRect,
  decodeHello,
  decodeLedEvent,
  decodeResponse,
  decodeUart,
  dirtyRectToRgba,
  encodeFrame,
  encodeHello,
  encodeRequest,
  encodeRun,
  splitFrames,
  ticketEndpointFor,
} = wire;

test("wire constants match fw_rpc envelope and session/rpc.zig", () => {
  assert.equal(PROTOCOL_MAGIC, 0x52384152);
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(Kind.Hello, 1);
  assert.equal(Kind.Request, 2);
  assert.equal(Kind.Response, 3);
  assert.equal(Kind.Event, 4);
  assert.equal(Kind.Fault, 5);
  assert.equal(EventKind.LedChanged, 15);
  assert.equal(RunMode.Run, 0);
  assert.equal(RunMode.Cont, 1);
  assert.equal(RunMode.Step, 2);
  assert.equal(RunMode.Next, 3);
  assert.equal(RunMode.Finish, 4);
  const runBytes = encodeRun(Core.Cpu0, RunMode.Cont, 0n);
  assert.equal(runBytes[0], Core.Cpu0);
  assert.equal(runBytes[1], 1);
});

test("frame encode and splitFrames handle partial chunks", () => {
  const f1 = encodeFrame(Kind.Hello, encodeHello(0x1234));
  const f2 = encodeFrame(Kind.Request, encodeRequest(7, Method.Pause, new Uint8Array([Core.Cpu0])));
  const combined = new Uint8Array(f1.length + f2.length);
  combined.set(f1, 0);
  combined.set(f2, f1.length);

  // Feed split mid-frame
  const cut = f1.length + 3;
  const part1 = splitFrames(combined.subarray(0, cut));
  assert.equal(part1.frames.length, 1);
  assert.equal(part1.remainder.length, 3);
  const hello = decodeHello(part1.frames[0].payload);
  assert.equal(hello.magic, PROTOCOL_MAGIC);
  assert.equal(hello.version, PROTOCOL_VERSION);
  assert.equal(hello.caps, 0x1234);

  const merged = new Uint8Array(part1.remainder.length + (combined.length - cut));
  merged.set(part1.remainder, 0);
  merged.set(combined.subarray(cut), part1.remainder.length);
  const part2 = splitFrames(merged);
  assert.equal(part2.frames.length, 1);
  assert.equal(part2.remainder.length, 0);
  assert.equal(part2.frames[0].kind, Kind.Request);
});

test("decodeResponse decodes ok and error envelopes", () => {
  const okBuf = new Uint8Array(11);
  const dv = new DataView(okBuf.buffer);
  dv.setUint32(0, 42, true);
  dv.setUint8(4, 0);
  dv.setUint32(5, 2, true);
  okBuf[9] = 0xaa;
  okBuf[10] = 0x55;
  const ok = decodeResponse(okBuf);
  assert.equal(ok.id, 42);
  assert.equal(ok.ok, true);
  assert.deepEqual(Array.from(ok.payload), [0xaa, 0x55]);

  const errBuf = new Uint8Array(7);
  const ev = new DataView(errBuf.buffer);
  ev.setUint32(0, 99, true);
  ev.setUint8(4, 1);
  ev.setUint16(5, 256, true);
  const err = decodeResponse(errBuf);
  assert.equal(err.ok, false);
  assert.equal(err.code, 256);
});

test("decodeDirtyRect and RGB565 conversion decode red pixel cleanly", () => {
  // 1x1 red pixel in RGB565: 0xF800 -> lo=0x00, hi=0xF8
  const raw = new Uint8Array(23);
  const dv = new DataView(raw.buffer);
  dv.setUint8(0, Core.Cpu0);
  dv.setUint16(1, 10, true);
  dv.setUint16(3, 20, true);
  dv.setUint16(5, 1, true);
  dv.setUint16(7, 1, true);
  dv.setBigUint64(9, 12345n, true);
  dv.setUint32(17, 2, true);
  raw[21] = 0x00;
  raw[22] = 0xf8;
  const rect = decodeDirtyRect(raw);
  assert.equal(rect.x, 10);
  assert.equal(rect.y, 20);
  const rgba = dirtyRectToRgba(rect);
  assert.deepEqual(Array.from(rgba), [255, 0, 0, 255]);
});

test("decodeUart, decodeLedEvent, and ticketEndpointFor", () => {
  const payload = new TextEncoder().encode("hi");
  const raw = new Uint8Array(14 + payload.length);
  const dv = new DataView(raw.buffer);
  dv.setUint8(0, Core.Cpu0);
  dv.setUint8(1, 0);
  dv.setBigUint64(2, 500n, true);
  dv.setUint32(10, payload.length, true);
  raw.set(payload, 14);
  const u = decodeUart(raw);
  assert.equal(new TextDecoder().decode(u.bytes), "hi");

  assert.deepEqual(decodeLedEvent(0x102), { index: 2, on: true });
  assert.deepEqual(decodeLedEvent(0x002), { index: 2, on: false });

  assert.equal(
    ticketEndpointFor("wss://lab.example.com:4567/ws", true),
    "https://lab.example.com:4567/auth/ws-ticket?role=observer"
  );
  assert.equal(
    ticketEndpointFor("ws://127.0.0.1:4567", false),
    "http://127.0.0.1:4567/auth/ws-ticket"
  );
});
