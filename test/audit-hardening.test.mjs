import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import rpcMod from "../dist/rpc-client.js";
import uartMod from "../dist/uart-controller.js";
import wire from "../dist/wire.js";

const { AuthRequiredError, Ra8RpcClient, SharedRpcPool } = rpcMod;
const { UartStreamFormatter, createUartController } = uartMod;
const {
  AppCode,
  Core,
  DEFAULT_HELLO_CAPS,
  Kind,
  LogicFormat,
  MAX_CONSOLE_INPUT_BYTES,
  Method,
  OBSERVER_CAP,
  buildAuthSubprotocols,
  decodeCoverageSnapshot,
  decodeLabAudioPoll,
  decodeLabLogicSnapshot,
  decodeUartTail,
  encodeFrame,
  encodeHello,
  encodeLabAudioPoll,
  encodeLabLogicSnapshot,
  encodeUartTail,
  isObserverCaps,
  normalizePoolKey,
  ticketEndpointFor,
  validateServeWsUrl,
  validateWebWorkbenchUrl,
} = wire;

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

function wsParseFrames(buf) {
  const results = [];
  let pos = 0;
  while (pos + 2 <= buf.length) {
    const opcode = buf[pos] & 0x0f;
    const masked = (buf[pos + 1] & 0x80) !== 0;
    const b1 = buf[pos + 1] & 0x7f;
    let offset = pos + 2;
    let payloadLen = b1;
    if (b1 === 126) {
      payloadLen = buf.readUInt16BE(offset);
      offset += 2;
    } else if (b1 === 127) {
      payloadLen = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }
    const mask = masked ? buf.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    const payload = Buffer.alloc(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = mask ? buf[offset + i] ^ mask[i % 4] : buf[offset + i];
    }
    pos = offset + payloadLen;
    if (opcode === 0x02 && payload.length >= 6) {
      const kind = payload.readUInt16LE(4);
      if (kind === Kind.Request) {
        const argLen = payload.readUInt32LE(12);
        results.push({
          kind,
          id: payload.readUInt32LE(6),
          method: payload.readUInt16LE(10),
          args: payload.subarray(16, 16 + argLen),
        });
      } else {
        results.push({ kind, payload: payload.subarray(6) });
      }
    }
  }
  return results;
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

async function withMockServer({ onHttp, onUpgrade }, fn) {
  const server = http.createServer((req, res) => {
    if (onHttp) {
      onHttp(req, res);
    } else {
      res.writeHead(404).end();
    }
  });
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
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
    onUpgrade(req, socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`ws://127.0.0.1:${port}`, port);
  } finally {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Auth URL validation, proxy base path preservation, subprotocols, and Web Workbench sanitization", () => {
  assert.equal(
    ticketEndpointFor("wss://lab.example.com/proxy/emu1/ws", false),
    "https://lab.example.com/proxy/emu1/auth/ws-ticket"
  );
  assert.equal(
    ticketEndpointFor("wss://lab.example.com/proxy/emu1/rpc", true),
    "https://lab.example.com/proxy/emu1/auth/ws-ticket?role=observer"
  );
  assert.equal(
    ticketEndpointFor("wss://lab.example.com/proxy/emu1/", false),
    "https://lab.example.com/proxy/emu1/auth/ws-ticket"
  );
  assert.throws(() => ticketEndpointFor("http://127.0.0.1:4567"), /Unsupported serve URL scheme/);
  assert.throws(() => validateServeWsUrl("javascript:alert(1)"), /Unsupported serve URL scheme/);

  assert.equal(normalizePoolKey("ws://127.0.0.1:4567"), normalizePoolKey("ws://127.0.0.1:4567/"));

  assert.deepEqual(buildAuthSubprotocols("bearer", "tok_123"), ["ra8-rpc", "ra8-bearer.tok_123"]);
  assert.equal(buildAuthSubprotocols("bearer", "bad token with space"), null);

  const web = validateWebWorkbenchUrl("https://user:pass@lab.example.com/ui?ticket=secret&token=abc&view=lcd");
  assert.equal(web.toString(), "https://lab.example.com/ui?view=lcd");
  assert.throws(() => validateWebWorkbenchUrl("ws://127.0.0.1:4567"), /Unsupported web workbench URL scheme/);
  assert.throws(() => validateWebWorkbenchUrl("javascript:alert(1)"), /Unsupported web workbench URL scheme/);
});

test("0x01AB..0x01AE coverage/lab and 0x01D8 uart_tail codecs round-trip cleanly", () => {
  assert.equal(Method.CoverageSnapshot, 0x01ab);
  assert.equal(Method.CoverageReset, 0x01ac);
  assert.equal(Method.LabLogicSnapshot, 0x01ad);
  assert.equal(Method.LabAudioPoll, 0x01ae);
  assert.equal(Method.UartTail, 0x01d8);
  assert.equal(DEFAULT_HELLO_CAPS, 0x0048_ffff);
  assert.equal(isObserverCaps(OBSERVER_CAP), true);
  assert.equal(isObserverCaps(DEFAULT_HELLO_CAPS), false);

  // CoverageSnapshot
  const covJson = new TextEncoder().encode('{"blocks":12}');
  const covBuf = new Uint8Array(4 + covJson.length);
  new DataView(covBuf.buffer).setUint32(0, covJson.length, true);
  covBuf.set(covJson, 4);
  assert.equal(decodeCoverageSnapshot(covBuf).json, '{"blocks":12}');

  // LabLogicSnapshot
  const logicAsk = encodeLabLogicSnapshot({ sinceNs: 10n, untilNs: 90n, maxEvents: 50, format: LogicFormat.Vcd });
  assert.equal(logicAsk.length, 21);
  assert.equal(logicAsk[20], LogicFormat.Vcd);
  const vcdBytes = new TextEncoder().encode("$timescale 1ns $end\n");
  const logicReply = new Uint8Array(26 + vcdBytes.length);
  const ldv = new DataView(logicReply.buffer);
  ldv.setUint8(0, LogicFormat.Vcd);
  ldv.setBigUint64(1, 500n, true);
  ldv.setBigUint64(9, 12n, true);
  ldv.setUint32(17, 4, true);
  ldv.setUint8(21, 1);
  ldv.setUint32(22, vcdBytes.length, true);
  logicReply.set(vcdBytes, 26);
  const decodedLogic = decodeLabLogicSnapshot(logicReply);
  assert.equal(decodedLogic.format, LogicFormat.Vcd);
  assert.equal(decodedLogic.nowNs, 500n);
  assert.equal(decodedLogic.totalEvents, 12n);
  assert.equal(decodedLogic.returnedEvents, 4);
  assert.equal(decodedLogic.truncated, true);
  assert.equal(new TextDecoder().decode(decodedLogic.data), "$timescale 1ns $end\n");

  // LabAudioPoll
  const audioAsk = encodeLabAudioPoll(99n, 1024);
  assert.equal(audioAsk.length, 12);
  const pcm = Uint8Array.from([0x00, 0x10, 0xff, 0x7f]);
  const audioReply = new Uint8Array(26 + pcm.length);
  const adv = new DataView(audioReply.buffer);
  adv.setUint32(0, 48_000, true);
  adv.setUint8(4, 2);
  adv.setUint8(5, 16);
  adv.setBigUint64(6, 101n, true);
  adv.setBigUint64(14, 0n, true);
  adv.setUint32(22, pcm.length, true);
  audioReply.set(pcm, 26);
  const decodedAudio = decodeLabAudioPoll(audioReply);
  assert.equal(decodedAudio.sampleRate, 48_000);
  assert.equal(decodedAudio.channels, 2);
  assert.equal(decodedAudio.bitsPerSample, 16);
  assert.equal(decodedAudio.nextSeq, 101n);
  assert.deepEqual(Array.from(decodedAudio.pcmLe16), Array.from(pcm));

  // UartTail
  const tailAsk = encodeUartTail(0, 42n, 512);
  assert.equal(tailAsk.length, 13);
  const tailText = new TextEncoder().encode("boot:ok");
  const tailReply = new Uint8Array(21 + tailText.length);
  const tdv = new DataView(tailReply.buffer);
  tdv.setUint8(0, 0);
  tdv.setBigUint64(1, 49n, true);
  tdv.setBigUint64(9, 0n, true);
  tdv.setUint32(17, tailText.length, true);
  tailReply.set(tailText, 21);
  const decodedTail = decodeUartTail(tailReply);
  assert.equal(decodedTail.channel, 0);
  assert.equal(decodedTail.nextSeq, 49n);
  assert.equal(new TextDecoder().decode(decodedTail.bytes), "boot:ok");
});

test("Ra8RpcClient.reset pauses first, run falls back on AppCode.Refused, sendUart chunks <=4096B, and lab RPCs handle Refused", async () => {
  const seenMethods = [];
  const consoleChunkSizes = [];
  await withMockServer(
    {
      onUpgrade: (_req, socket) => {
        socket.on("data", (chunk) => {
          for (const frame of wsParseFrames(chunk)) {
            if (frame.kind === Kind.Hello) {
              socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello(DEFAULT_HELLO_CAPS | OBSERVER_CAP))));
              continue;
            }
            seenMethods.push(frame.method);
            if (frame.method === Method.Play) {
              socket.write(encodeErrResponse(frame.id, AppCode.Refused));
            } else if (frame.method === Method.ConsoleInput) {
              const len = frame.args.readUInt32LE(1);
              consoleChunkSizes.push(len);
              socket.write(encodeOkResponse(frame.id));
            } else if (
              frame.method === Method.CoverageSnapshot ||
              frame.method === Method.CoverageReset ||
              frame.method === Method.LabLogicSnapshot ||
              frame.method === Method.LabAudioPoll ||
              frame.method === Method.UartTail
            ) {
              socket.write(encodeErrResponse(frame.id, AppCode.Refused));
            } else {
              socket.write(encodeOkResponse(frame.id));
            }
          }
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await client.connect(url, { timeoutMs: 2000 });
      assert.equal(client.isObserver, true);

      // run() must fall back to Method.Run when Method.Play returns AppCode.Refused (256)
      await client.run();
      // reset() must pause (Interrupt + Pause) before ResetImage
      await client.reset();
      // sendUart() must chunk payloads > 4096 bytes
      await client.sendUart(new Uint8Array(MAX_CONSOLE_INPUT_BYTES * 2 + 123));

      // Coverage/Lab/UartTail return null/false gracefully on AppCode.Refused
      assert.equal(await client.getCoverageSnapshot(), null);
      assert.equal(await client.resetCoverage(), false);
      assert.equal(await client.getLabLogicSnapshot(), null);
      assert.equal(await client.pollLabAudio(), null);
      assert.equal(await client.getUartTail(), null);

      assert.deepEqual(seenMethods.slice(0, 5), [
        Method.Play,
        Method.Run,
        Method.Interrupt,
        Method.Pause,
        Method.ResetImage,
      ]);
      assert.deepEqual(consoleChunkSizes, [4096, 4096, 123]);
      client.disconnect();
    }
  );
});

test("Ra8RpcClient rejects pre-handshake non-Hello and duplicate Hello, and supports 401/subprotocol auth", async () => {
  // 1. Pre-handshake non-Hello frame rejected
  await withMockServer(
    {
      onUpgrade: (_req, socket) => {
        socket.once("data", () => {
          socket.write(encodeOkResponse(1));
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await assert.rejects(() => client.connect(url, { timeoutMs: 2000 }), /expected Hello/);
    }
  );

  // 2. Duplicate Hello post-handshake rejected
  await withMockServer(
    {
      onUpgrade: (_req, socket) => {
        let count = 0;
        socket.on("data", () => {
          if (count++ === 0) {
            socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
          } else {
            socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
          }
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      const errs = [];
      client.on("error", (e) => errs.push(e));
      await client.connect(url, { timeoutMs: 2000 });
      await assert.rejects(() => client.now(), /unexpected duplicate Hello/);
      assert.equal(errs.length, 1);
      assert.match(errs[0].message, /unexpected duplicate Hello/);
      client.disconnect();
    }
  );

  // 3. HTTP 401 throws AuthRequiredError, HTTP 404 falls back to Sec-WebSocket-Protocol: ra8-rpc, ra8-bearer.<tok>
  let httpMode = 401;
  const seenProtocols = [];
  await withMockServer(
    {
      onHttp: (_req, res) => {
        res.writeHead(httpMode).end();
      },
      onUpgrade: (req, socket) => {
        seenProtocols.push(req.headers["sec-websocket-protocol"]);
        socket.once("data", () => {
          socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await assert.rejects(
        () => client.connect(url, { bearerToken: "bad-tok", timeoutMs: 2000 }),
        (err) => err instanceof AuthRequiredError && err.status === 401
      );

      httpMode = 404;
      await client.connect(url, { bearerToken: "subproto_tok", timeoutMs: 2000 });
      assert.equal(client.connected, true);
      assert.equal(seenProtocols[0], "ra8-rpc, ra8-bearer.subproto_tok");
      client.disconnect();
    }
  );
});

test("UartStreamFormatter preserves split UTF-8 and CRLF across chunks per (core, channel)", () => {
  const fmt = new UartStreamFormatter();
  // Split 3-byte UTF-8 euro sign (€ = E2 82 AC) across two chunks on ch 0 while ch 1 writes ASCII.
  const out1 = fmt.format(Core.Cpu0, 0, Uint8Array.from([0xe2, 0x82]));
  const outCh1 = fmt.format(Core.Cpu0, 1, new TextEncoder().encode("log\n"));
  const out2 = fmt.format(Core.Cpu0, 0, Uint8Array.from([0xac, 0x0d]));
  const out3 = fmt.format(Core.Cpu0, 0, Uint8Array.from([0x0a, 0x6f, 0x6b, 0x0a]));
  assert.equal(out1, "");
  assert.equal(outCh1, "log\r\n");
  assert.equal(out2, "€\r");
  assert.equal(out3, "\nok\r\n");
});

test("createUartController guards open/close against double-release and backfills via 0x01D8", async () => {
  const output = [];
  let disposed = 0;

  await withMockServer(
    {
      onUpgrade: (_req, socket) => {
        socket.on("data", (chunk) => {
          for (const frame of wsParseFrames(chunk)) {
            if (frame.kind === Kind.Hello) {
              socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
            } else if (frame.method === Method.UartTail) {
              const txt = new TextEncoder().encode("early-boot\n");
              const body = new Uint8Array(21 + txt.length);
              const dv = new DataView(body.buffer);
              dv.setUint8(0, 0);
              dv.setBigUint64(1, BigInt(txt.length), true);
              dv.setBigUint64(9, 0n, true);
              dv.setUint32(17, txt.length, true);
              body.set(txt, 21);
              socket.write(encodeOkResponse(frame.id, body));
            } else {
              socket.write(encodeOkResponse(frame.id));
            }
          }
        });
      },
    },
    async (url) => {
      const pool = new SharedRpcPool();
      // Simulate co-open BoardPanel sharing the same pooled connection (with trailing slash normalization).
      const boardClient = pool.acquire(`${url}/`);
      const ctrl = createUartController(pool, url, undefined, {
        write: (t) => output.push(t),
        onDispose: () => {
          disposed++;
        },
      });
      ctrl.open();
      ctrl.open(); // duplicate open must be ignored

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout waiting for uart attach")), 1500);
        const check = () => {
          if (output.join("").includes("[ra8-uart] attached")) {
            clearTimeout(t);
            resolve();
          } else {
            setImmediate(check);
          }
        };
        check();
      });
      assert.equal(boardClient.connected, true);
      assert.ok(output.join("").includes("early-boot\r\n"));
      assert.ok(output.join("").includes("[ra8-uart] attached"));

      // Double close must only release once — boardClient MUST stay connected!
      ctrl.close();
      ctrl.close();
      assert.equal(disposed, 1);
      assert.equal(boardClient.connected, true);

      pool.release(`${url}/`);
      assert.equal(boardClient.connected, false);
    }
  );
});
