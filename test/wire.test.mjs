import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import rpcMod from "../dist/rpc-client.js";
import wire from "../dist/wire.js";
const { Ra8RpcClient } = rpcMod;
const {
  Core,
  EventKind,
  Kind,
  Method,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  RpcCode,
  RunMode,
  decodeDirtyRect,
  decodeFault,
  decodeHello,
  decodeLedEvent,
  decodeResponse,
  decodeUart,
  dirtyRectToRgba,
  encodeFrame,
  encodeHello,
  encodeRequest,
  encodeRun,
  faultCodeName,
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

function encodeFaultPayload(code, version) {
  const buf = new Uint8Array(4);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, code, true);
  dv.setUint16(2, version, true);
  return buf;
}

function wsBinaryFrame(payload) {
  assert.ok(payload.length < 126);
  const out = Buffer.alloc(2 + payload.length);
  out[0] = 0x82; // FIN + binary opcode
  out[1] = payload.length;
  out.set(payload, 2);
  return out;
}

async function withMockWsServer(onUpgrade, fn) {
  const server = http.createServer();
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    onUpgrade(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`ws://127.0.0.1:${port}`);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("decodeFault and faultCodeName decode fw_rpc Fault envelopes", () => {
  const f = decodeFault(encodeFaultPayload(RpcCode.VersionMismatch, 2));
  assert.equal(f.code, RpcCode.VersionMismatch);
  assert.equal(f.version, 2);
  assert.equal(faultCodeName(f.code), "version_mismatch");
  assert.equal(faultCodeName(RpcCode.BadMagic), "bad_magic");
  assert.equal(faultCodeName(RpcCode.NotReady), "not_ready");
  assert.equal(faultCodeName(0x0105), "code_261");
  assert.throws(() => decodeFault(new Uint8Array(3)), /Truncated Fault/);
});

test("Ra8RpcClient rejects immediately when server responds with Kind.Fault during handshake", async () => {
  await withMockWsServer(
    (socket) => {
      socket.once("data", () => {
        const frame = encodeFrame(Kind.Fault, encodeFaultPayload(RpcCode.VersionMismatch, 2));
        socket.write(wsBinaryFrame(frame));
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      const start = Date.now();
      await assert.rejects(
        () => client.connect(url, { timeoutMs: 4000 }),
        /RPC fault: version_mismatch \(code=4, peer v=2\)/
      );
      assert.ok(Date.now() - start < 1500, "Fault must reject immediately instead of waiting for handshake timeout");
      assert.equal(client.connected, false);
    }
  );
});

test("Ra8RpcClient fails pending calls and emits error on mid-session Kind.Fault", async () => {
  await withMockWsServer(
    (socket) => {
      let step = 0;
      socket.on("data", () => {
        if (step++ === 0) {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
        } else {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Fault, encodeFaultPayload(RpcCode.NotReady, 1))));
        }
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      const errors = [];
      client.on("error", (err) => errors.push(err));
      await client.connect(url, { timeoutMs: 2000 });
      await assert.rejects(
        () => client.run(),
        /RPC fault: not_ready \(code=6, peer v=1\)/
      );
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /RPC fault: not_ready/);
      assert.equal(client.connected, false);
    }
  );
});
