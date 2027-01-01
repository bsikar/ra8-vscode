import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import rpcMod from "../dist/rpc-client.js";
import wire from "../dist/wire.js";

const { Ra8RpcClient, RpcError } = rpcMod;
const {
  AppCode,
  Core,
  DisplayFormat,
  Kind,
  MAX_DISPLAY_DIM,
  Method,
  RpcCode,
  chooseSnapshotFormat,
  decodeDisplaySnapshot,
  dirtyRectToRgba,
  displaySnapshotToRgba,
  encodeDisplaySnapshot,
  encodeFrame,
  encodeHello,
  isGrayscaleDirtyRect,
  rgb565ToCssHex,
} = wire;

function encodeDisplaySnapshotReply({ format, width, height, frameSeq, virtualNs, bytes }) {
  const out = new Uint8Array(29 + bytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, format);
  dv.setUint32(1, width, true);
  dv.setUint32(5, height, true);
  dv.setBigUint64(9, frameSeq, true);
  dv.setBigUint64(17, virtualNs, true);
  dv.setUint32(25, bytes.length, true);
  out.set(bytes, 29);
  return out;
}

function wsBinaryFrame(payload) {
  assert.ok(payload.length < 65536);
  if (payload.length < 126) {
    const out = Buffer.alloc(2 + payload.length);
    out[0] = 0x82;
    out[1] = payload.length;
    out.set(payload, 2);
    return out;
  }
  const out = Buffer.alloc(4 + payload.length);
  out[0] = 0x82;
  out[1] = 126;
  out.writeUInt16BE(payload.length, 2);
  out.set(payload, 4);
  return out;
}

function wsParseRequest(buf) {
  const b1 = buf[1] & 0x7f;
  let offset = 2;
  if (b1 === 126) offset = 4;
  else if (b1 === 127) offset = 10;
  const mask = buf.subarray(offset, offset + 4);
  const payloadLen =
    b1 < 126 ? b1 : b1 === 126 ? buf.readUInt16BE(2) : Number(buf.readBigUInt64BE(2));
  const payload = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) payload[i] = buf[offset + 4 + i] ^ mask[i % 4];
  const kind = payload.readUInt16LE(4);
  if (kind !== Kind.Request) return null;
  const argLen = payload.readUInt32LE(12);
  return {
    id: payload.readUInt32LE(6),
    method: payload.readUInt16LE(10),
    args: payload.subarray(16, 16 + argLen),
  };
}

function encodeOkResponse(id, body) {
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

test("0x01D2 DisplaySnapshot wire codecs round-trip PNG and RGBA8888, reject unknown format 2, and enforce bounds", () => {
  assert.equal(Method.DisplaySnapshot, 0x01d2);
  assert.equal(DisplayFormat.Png, 0);
  assert.equal(DisplayFormat.Rgba8888, 1);
  assert.equal("Rgb565" in DisplayFormat, false);
  assert.deepEqual(
    Object.values(DisplayFormat).filter((v) => typeof v === "number"),
    [0, 1]
  );
  assert.equal(AppCode.Refused, 0x0100);
  assert.equal(AppCode.TooLong, 0x0102);
  assert.equal(AppCode.NoSession, 0x0104);

  assert.deepEqual(Array.from(encodeDisplaySnapshot()), [0]);
  assert.deepEqual(Array.from(encodeDisplaySnapshot(DisplayFormat.Png)), [0]);
  assert.deepEqual(Array.from(encodeDisplaySnapshot(DisplayFormat.Rgba8888)), [1]);
  assert.throws(() => encodeDisplaySnapshot(2), /Unsupported DisplayFormat/);
  assert.throws(() => encodeDisplaySnapshot(99), /Unsupported DisplayFormat/);

  const fakePng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const pngSnap = decodeDisplaySnapshot(
    encodeDisplaySnapshotReply({
      format: DisplayFormat.Png,
      width: 1024,
      height: 600,
      frameSeq: 7n,
      virtualNs: 987_654_321n,
      bytes: fakePng,
    })
  );
  assert.equal(pngSnap.format, DisplayFormat.Png);
  assert.equal(pngSnap.width, 1024);
  assert.equal(pngSnap.height, 600);
  assert.equal(pngSnap.frameSeq, 7n);
  assert.equal(pngSnap.virtualNs, 987_654_321n);
  assert.deepEqual(Array.from(pngSnap.bytes), Array.from(fakePng));
  assert.equal(displaySnapshotToRgba(pngSnap), null);

  // Distinct RGB channels (red + teal pixels) must survive intact.
  const rgbaPixels = Uint8Array.from([255, 0, 0, 255, 0, 200, 128, 255]);
  const rawSnap = decodeDisplaySnapshot(
    encodeDisplaySnapshotReply({
      format: DisplayFormat.Rgba8888,
      width: 2,
      height: 1,
      frameSeq: 8n,
      virtualNs: 1_000_000n,
      bytes: rgbaPixels,
    })
  );
  assert.equal(rawSnap.format, DisplayFormat.Rgba8888);
  assert.deepEqual(Array.from(displaySnapshotToRgba(rawSnap)), Array.from(rgbaPixels));

  // Format 2 is not part of ra8-emulator's DisplayFormat enum (png=0, rgba8888=1) and must be rejected.
  assert.throws(
    () =>
      decodeDisplaySnapshot(
        encodeDisplaySnapshotReply({
          format: 2,
          width: 1,
          height: 1,
          frameSeq: 9n,
          virtualNs: 2_000_000n,
          bytes: Uint8Array.from([0x00, 0xf8]),
        })
      ),
    /Unknown DisplaySnapshot format: 2/
  );

  assert.equal(rgb565ToCssHex(0xf800), "#ff0000");
  assert.equal(rgb565ToCssHex(0x07e0), "#00ff00");
  assert.equal(rgb565ToCssHex(0x001f), "#0000ff");

  assert.throws(() => decodeDisplaySnapshot(new Uint8Array(28)), /Truncated DisplaySnapshot/);
  assert.throws(
    () =>
      decodeDisplaySnapshot(
        encodeDisplaySnapshotReply({
          format: 99,
          width: 1,
          height: 1,
          frameSeq: 1n,
          virtualNs: 0n,
          bytes: new Uint8Array(4),
        })
      ),
    /Unknown DisplaySnapshot format/
  );
  assert.throws(
    () =>
      decodeDisplaySnapshot(
        encodeDisplaySnapshotReply({
          format: DisplayFormat.Png,
          width: MAX_DISPLAY_DIM + 1,
          height: 1,
          frameSeq: 1n,
          virtualNs: 0n,
          bytes: fakePng,
        })
      ),
    /DisplaySnapshot dimensions exceed limit/
  );
  assert.throws(
    () =>
      decodeDisplaySnapshot(
        encodeDisplaySnapshotReply({
          format: DisplayFormat.Rgba8888,
          width: 2,
          height: 2,
          frameSeq: 1n,
          virtualNs: 0n,
          bytes: new Uint8Array(4),
        })
      ),
    /Invalid RGBA8888 DisplaySnapshot byte length/
  );
  assert.throws(
    () =>
      dirtyRectToRgba({
        core: Core.Cpu0,
        x: 0,
        y: 0,
        width: MAX_DISPLAY_DIM + 1,
        height: 1,
        virtualNs: 0n,
        pixels: new Uint8Array(MAX_DISPLAY_DIM + 1),
      }),
    /Invalid DirtyRect dimensions/
  );
});

test("chooseSnapshotFormat and isGrayscaleDirtyRect distinguish color vs grayscale paths", () => {
  assert.equal(chooseSnapshotFormat(480, 272, false), DisplayFormat.Rgba8888);
  assert.equal(chooseSnapshotFormat(1024, 600, false), DisplayFormat.Png);
  assert.equal(chooseSnapshotFormat(480, 272, true), DisplayFormat.Png);
  assert.equal(chooseSnapshotFormat(0, 0, false), DisplayFormat.Png);

  const makeRect = (w, h, len) => ({
    core: Core.Cpu0,
    x: 0,
    y: 0,
    width: w,
    height: h,
    virtualNs: 0n,
    pixels: new Uint8Array(len),
  });
  assert.equal(isGrayscaleDirtyRect(makeRect(4, 2, 8)), true);
  assert.equal(isGrayscaleDirtyRect(makeRect(4, 2, 16)), false);
  assert.equal(isGrayscaleDirtyRect(makeRect(4, 2, 24)), false);
  assert.equal(isGrayscaleDirtyRect(makeRect(4, 2, 32)), false);
  assert.equal(isGrayscaleDirtyRect(makeRect(0, 2, 0)), false);
});

test("Ra8RpcClient.getColorDisplaySnapshot handles RGBA8888, TooLong->PNG fallback, and UnknownMethod", async () => {
  const seenFormats = [];
  const fakePng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const colorRgba = Uint8Array.from([0x12, 0x9a, 0xf0, 0xff]);
  let mode = "ok";

  await withMockWsServer(
    (socket) => {
      socket.on("data", (chunk) => {
        const req = wsParseRequest(chunk);
        if (!req) {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
          return;
        }
        assert.equal(req.method, Method.DisplaySnapshot);
        const fmt = req.args[0];
        seenFormats.push(fmt);
        if (mode === "unknown") {
          socket.write(encodeErrResponse(req.id, RpcCode.UnknownMethod));
        } else if (mode === "tooLongRgba" && fmt === DisplayFormat.Rgba8888) {
          socket.write(encodeErrResponse(req.id, AppCode.TooLong));
        } else if (fmt === DisplayFormat.Rgba8888) {
          socket.write(
            encodeOkResponse(
              req.id,
              encodeDisplaySnapshotReply({
                format: DisplayFormat.Rgba8888,
                width: 1,
                height: 1,
                frameSeq: 1n,
                virtualNs: 42n,
                bytes: colorRgba,
              })
            )
          );
        } else {
          socket.write(
            encodeOkResponse(
              req.id,
              encodeDisplaySnapshotReply({
                format: DisplayFormat.Png,
                width: 1024,
                height: 600,
                frameSeq: 2n,
                virtualNs: 84n,
                bytes: fakePng,
              })
            )
          );
        }
      });
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await client.connect(url, { timeoutMs: 2000 });

      const rgba = await client.getColorDisplaySnapshot(DisplayFormat.Rgba8888);
      assert.equal(rgba.format, DisplayFormat.Rgba8888);
      assert.deepEqual(Array.from(rgba.bytes), [0x12, 0x9a, 0xf0, 0xff]);

      mode = "tooLongRgba";
      const pngFallback = await client.getColorDisplaySnapshot(DisplayFormat.Rgba8888);
      assert.equal(pngFallback.format, DisplayFormat.Png);
      assert.equal(pngFallback.width, 1024);
      assert.equal(pngFallback.height, 600);
      assert.deepEqual(Array.from(pngFallback.bytes), Array.from(fakePng));

      mode = "unknown";
      await assert.rejects(
        () => client.getColorDisplaySnapshot(DisplayFormat.Png),
        (err) => err instanceof RpcError && err.code === RpcCode.UnknownMethod && err.message === "Unknown RPC method (code 1)"
      );

      assert.deepEqual(seenFormats, [
        DisplayFormat.Rgba8888,
        DisplayFormat.Rgba8888,
        DisplayFormat.Png,
        DisplayFormat.Png,
      ]);
      client.disconnect();
    }
  );
});
