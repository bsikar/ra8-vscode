import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import http from "node:http";
import { PassThrough } from "node:stream";
import test from "node:test";
import dapLaunch from "../dist/dap-launch.js";
import rpcMod from "../dist/rpc-client.js";
import wire from "../dist/wire.js";
const { parseDapListeningPort, waitForDapReady } = dapLaunch;
const { Ra8RpcClient, SharedRpcPool } = rpcMod;
const {
  Core,
  Direction,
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
  decodeNow,
  decodeResponse,
  decodeUart,
  dirtyRectToRgba,
  encodeFrame,
  encodeHello,
  encodePlay,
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
  assert.ok(payload.length < 65536);
  if (payload.length < 126) {
    const out = Buffer.alloc(2 + payload.length);
    out[0] = 0x82; // FIN + binary opcode
    out[1] = payload.length;
    out.set(payload, 2);
    return out;
  }
  const out = Buffer.alloc(4 + payload.length);
  out[0] = 0x82; // FIN + binary opcode
  out[1] = 126;
  out.writeUInt16BE(payload.length, 2);
  out.set(payload, 4);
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
    server.closeAllConnections();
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
      const errors = [];
      client.on("error", (err) => errors.push(err));
      const start = Date.now();
      await assert.rejects(
        () => client.connect(url, { timeoutMs: 4000 }),
        /RPC fault: version_mismatch \(code=4, peer v=2\)/
      );
      assert.ok(Date.now() - start < 1500, "Fault must reject immediately instead of waiting for handshake timeout");
      assert.equal(errors.length, 0, "Handshake Fault must not emit duplicate error event");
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


test("dirtyRectToRgba uses exact RGB565 bit-replication and validates pixel length", () => {
  const makeRect = (width, height, pixels) => ({
    core: Core.Cpu0,
    x: 0,
    y: 0,
    width,
    height,
    virtualNs: 0n,
    pixels: Uint8Array.from(pixels),
  });

  // RGB565 exact bit-replication:
  // 0x8410 -> r5=16 (132), g6=32 (130), b5=16 (132)
  // 0x0001 -> r5=0 (0), g6=0 (0), b5=1 (8)
  // 0x0020 -> r5=0 (0), g6=1 (4), b5=0 (0)
  // 0xFFFF -> (255, 255, 255)
  const rgb565 = dirtyRectToRgba(
    makeRect(2, 2, [0x10, 0x84, 0x01, 0x00, 0x20, 0x00, 0xff, 0xff])
  );
  assert.deepEqual(
    Array.from(rgb565),
    [132, 130, 132, 255, 0, 0, 8, 255, 0, 4, 0, 255, 255, 255, 255, 255]
  );

  // 1-byte grayscale (exact count)
  const gray = dirtyRectToRgba(makeRect(2, 1, [0x00, 0x80]));
  assert.deepEqual(Array.from(gray), [0, 0, 0, 255, 128, 128, 128, 255]);

  // 3-byte RGB888
  const rgb24 = dirtyRectToRgba(makeRect(1, 1, [10, 20, 30]));
  assert.deepEqual(Array.from(rgb24), [10, 20, 30, 255]);

  // 4-byte RGBA
  const rgba32 = dirtyRectToRgba(makeRect(1, 1, [10, 20, 30, 40]));
  assert.deepEqual(Array.from(rgba32), [10, 20, 30, 40]);

  // Malformed / truncated pixel payload lengths must throw
  assert.throws(() => dirtyRectToRgba(makeRect(2, 2, [1, 2, 3])), /Invalid DirtyRect pixel payload length/);
  assert.throws(() => dirtyRectToRgba(makeRect(2, 2, [1, 2, 3, 4, 5])), /Invalid DirtyRect pixel payload length/);
  assert.throws(() => dirtyRectToRgba(makeRect(2, 2, [1, 2, 3, 4, 5, 6, 7])), /Invalid DirtyRect pixel payload length/);
});

test("Ra8RpcClient aborts in-flight auth ticket fetch on disconnect without leaking a WebSocket", async () => {
  let upgradeCount = 0;
  let ticketStartedResolve;
  const ticketStarted = new Promise((resolve) => {
    ticketStartedResolve = resolve;
  });
  let ticketAbortedResolve;
  const ticketAborted = new Promise((resolve) => {
    ticketAbortedResolve = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url === "/auth/ws-ticket" && req.method === "POST") {
      res.on("close", () => {
        if (!res.writableEnded) ticketAbortedResolve();
      });
      ticketStartedResolve();
      // Hold response open until client aborts.
      return;
    }
    res.writeHead(404).end();
  });
  const sockets = new Set();
  server.on("upgrade", (_req, socket) => {
    upgradeCount++;
    sockets.add(socket);
    socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const client = new Ra8RpcClient();
    const start = Date.now();
    const pending = client.connect(`ws://127.0.0.1:${port}`, {
      bearerToken: "secret-token",
      timeoutMs: 4000,
    });
    await ticketStarted;
    client.disconnect();
    await assert.rejects(() => pending, /Client disconnected/);
    await ticketAborted;
    assert.ok(Date.now() - start < 1500, "disconnect() must abort in-flight fetch immediately");
    assert.equal(upgradeCount, 0, "Aborted connect must not open a WebSocket");
    assert.equal(client.connected, false);
  } finally {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Ra8RpcClient reconnect during in-flight auth ticket fetch does not leak or overwrite socket", async () => {
  let staleTicketStartedResolve;
  const staleTicketStarted = new Promise((resolve) => {
    staleTicketStartedResolve = resolve;
  });
  const upgradeUrls = [];
  const upgradeProtocols = [];

  const server = http.createServer((req, res) => {
    if (req.url === "/auth/ws-ticket" && req.method === "POST") {
      if (req.headers.authorization === "Bearer stale") {
        staleTicketStartedResolve();
        // Never reply before reconnect aborts it.
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket: "fresh-ticket" }));
      return;
    }
    res.writeHead(404).end();
  });
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    upgradeUrls.push(req.url);
    upgradeProtocols.push(req.headers["sec-websocket-protocol"]);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    const protoHdr = req.headers["sec-websocket-protocol"];
    const selected =
      typeof protoHdr === "string" && protoHdr.split(",").map((s) => s.trim()).includes("ra8-rpc")
        ? "Sec-WebSocket-Protocol: ra8-rpc\r\n"
        : "";
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${selected}\r\n`
    );
    socket.once("data", () => {
      socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const client = new Ra8RpcClient();
    const first = client.connect(`ws://127.0.0.1:${port}`, {
      bearerToken: "stale",
      timeoutMs: 4000,
    });
    await staleTicketStarted;
    const second = client.connect(`ws://127.0.0.1:${port}`, {
      bearerToken: "fresh",
      timeoutMs: 4000,
    });
    await assert.rejects(() => first, /Client disconnected/);
    const hello = await second;
    assert.equal(hello.magic, PROTOCOL_MAGIC);
    assert.equal(client.connected, true);
    assert.deepEqual(upgradeUrls, ["/"]);
    assert.deepEqual(upgradeProtocols, ["ra8-rpc, ra8-ticket.fresh-ticket"]);
    client.disconnect();
  } finally {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Ra8RpcClient cleans up timer and pending entry when ws.send throws synchronously", async () => {
  await withMockWsServer(
    (socket) => {
      socket.once("data", () => {
        socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await client.connect(url, { timeoutMs: 2000 });
      client.ws.send = () => {
        throw new Error("sync send failure");
      };
      await assert.rejects(
        () => client.call(Method.Pause, new Uint8Array([Core.Cpu0]), 60000),
        /sync send failure/
      );
      assert.equal(client.pending.size, 0, "Pending call entry must be removed on sync send throw");
      client.disconnect();
    }
  );
});

test("Ra8RpcClient copies small trailing partial frame out of oversized backing ArrayBuffer", async () => {
  const bigResponsePayload = new Uint8Array(1024);
  const respEnvelope = new Uint8Array(9 + bigResponsePayload.length);
  const dv = new DataView(respEnvelope.buffer);
  dv.setUint32(0, 1, true);
  dv.setUint8(4, 0);
  dv.setUint32(5, bigResponsePayload.length, true);
  respEnvelope.set(bigResponsePayload, 9);
  const respFrame = encodeFrame(Kind.Response, respEnvelope);
  const trailingPartial = Uint8Array.from([0x10, 0x00, 0x00]);
  const combined = new Uint8Array(respFrame.length + trailingPartial.length);
  combined.set(respFrame, 0);
  combined.set(trailingPartial, respFrame.length);

  await withMockWsServer(
    (socket) => {
      let step = 0;
      socket.on("data", () => {
        if (step++ === 0) {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
        } else {
          socket.write(wsBinaryFrame(combined));
        }
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await client.connect(url, { timeoutMs: 2000 });
      const res = await client.call(Method.Pause, new Uint8Array([Core.Cpu0]), 2000);
      assert.equal(res.length, 1024);
      assert.equal(client.rx.byteLength, 3);
      assert.equal(client.rx.buffer.byteLength, 3, "Trailing partial frame must not retain oversized backing buffer");
      client.disconnect();
    }
  );
});

test("Method.Play, encodePlay, and decodeNow match fw_rpc wire layout", () => {
  assert.equal(Method.Play, 0x0138);
  assert.equal(Direction.Fwd, 0);
  assert.equal(Direction.Back, 1);

  const play = encodePlay(Direction.Back, 2500n);
  assert.equal(play.length, 9);
  const pdv = new DataView(play.buffer);
  assert.equal(pdv.getUint8(0), Direction.Back);
  assert.equal(pdv.getBigUint64(1, true), 2500n);

  const nowBuf = new Uint8Array(8);
  new DataView(nowBuf.buffer).setBigUint64(0, 123_456_789n, true);
  assert.equal(decodeNow(nowBuf), 123_456_789n);
  assert.throws(() => decodeNow(new Uint8Array(4)), /Truncated Now response/);
});

function wsParseRequest(buf) {
  const b1 = buf[1] & 0x7f;
  let offset = 2;
  if (b1 === 126) offset = 4;
  else if (b1 === 127) offset = 10;
  const mask = buf.subarray(offset, offset + 4);
  const payloadLen = b1 < 126 ? b1 : b1 === 126 ? buf.readUInt16BE(2) : Number(buf.readBigUInt64BE(2));
  const payload = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) payload[i] = buf[offset + 4 + i] ^ mask[i % 4];
  const kind = payload.readUInt16LE(4);
  if (kind !== Kind.Request) return null;
  return { id: payload.readUInt32LE(6), method: payload.readUInt16LE(10) };
}

function encodeOkResponse(id, body = new Uint8Array([1])) {
  const env = new Uint8Array(9 + body.length);
  const dv = new DataView(env.buffer);
  dv.setUint32(0, id, true);
  dv.setUint8(4, 0);
  dv.setUint32(5, body.length, true);
  env.set(body, 9);
  return wsBinaryFrame(encodeFrame(Kind.Response, env));
}

function encodeErrResponse(id, code) {
  const env = new Uint8Array(7);
  const dv = new DataView(env.buffer);
  dv.setUint32(0, id, true);
  dv.setUint8(4, 1);
  dv.setUint16(5, code, true);
  return wsBinaryFrame(encodeFrame(Kind.Response, env));
}

test("Ra8RpcClient.run uses Method.Play, falls back on UnknownMethod, and honors explicit budget", async () => {
  const seen = [];
  let rejectPlay = false;
  await withMockWsServer(
    (socket) => {
      socket.on("data", (chunk) => {
        const req = wsParseRequest(chunk);
        if (!req) {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
          return;
        }
        seen.push(req.method);
        if (req.method === Method.Play && rejectPlay) {
          socket.write(encodeErrResponse(req.id, RpcCode.UnknownMethod));
        } else if (req.method === Method.Now) {
          const b = new Uint8Array(8);
          new DataView(b.buffer).setBigUint64(0, 999_000_000n, true);
          socket.write(encodeOkResponse(req.id, b));
        } else {
          socket.write(encodeOkResponse(req.id));
        }
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await client.connect(url, { timeoutMs: 2000 });
      assert.equal(await client.now(Core.Cpu0), 999_000_000n);
      await client.run();
      rejectPlay = true;
      await client.run();
      rejectPlay = false;
      await client.run(250_000n);
      assert.deepEqual(seen, [Method.Now, Method.Play, Method.Play, Method.Run, Method.Run]);
      client.disconnect();
    }
  );
});

test("SharedRpcPool shares one WebSocket, dedupes connects, and disconnects on final release", async () => {
  let upgrades = 0;
  let serverCloses = 0;
  let resolveServerClosed;
  const serverClosed = new Promise((r) => {
    resolveServerClosed = r;
  });
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    upgrades++;
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      serverCloses++;
      resolveServerClosed();
    });
    const key = req.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let greeted = false;
    socket.on("data", (chunk) => {
      if (!greeted) {
        greeted = true;
        socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
      } else if ((chunk[0] & 0x0f) === 0x08) {
        socket.end(Buffer.from([0x88, 0x00]));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const url = `ws://127.0.0.1:${port}`;
  try {
    const pool = new SharedRpcPool();
    const a = pool.acquire(url);
    const b = pool.acquire(url);
    assert.equal(a, b);
    const [ha, hb] = await Promise.all([pool.ensureConnected(url), pool.ensureConnected(url)]);
    assert.equal(ha.magic, PROTOCOL_MAGIC);
    assert.equal(hb.magic, PROTOCOL_MAGIC);
    assert.equal(upgrades, 1);

    pool.release(url);
    assert.equal(a.connected, true);
    pool.release(url);
    assert.equal(a.connected, false);
    await serverClosed;
    assert.equal(serverCloses, 1);
  } finally {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("parseDapListeningPort and waitForDapReady resolve from stderr without TCP probe", async () => {
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:4711"), 4711);
  assert.equal(parseDapListeningPort("dap: listening on tcp:[::1]:14711"), 14711);
  assert.equal(parseDapListeningPort("starting up..."), null);

  const fakeProc = new EventEmitter();
  fakeProc.stderr = new PassThrough();
  const ready = waitForDapReady(fakeProc, 4711, 1000);
  fakeProc.stderr.write("dap: init\n");
  fakeProc.stderr.write("dap: listening on tcp:127.0.0.1:14711\n");
  assert.equal(await ready, 14711);

  const failingProc = new EventEmitter();
  failingProc.stderr = new PassThrough();
  const failWait = waitForDapReady(failingProc, 4711, 1000);
  failingProc.stderr.write("bind: AddressInUse\n");
  failingProc.emit("exit", 1, null);
  await assert.rejects(() => failWait, /AddressInUse/);
});
