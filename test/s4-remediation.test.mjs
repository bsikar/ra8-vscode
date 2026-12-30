import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import dapLaunch from "../dist/dap-launch.js";
import rpcMod from "../dist/rpc-client.js";
import uartMod from "../dist/uart-controller.js";
import wire from "../dist/wire.js";

const {
  buildDapArgs,
  expandHomePath,
  findUnknownConfigKeys,
  isLoopbackHost,
  parseDapListeningEndpoint,
  parseDapListeningPort,
  safeTailSlice,
  terminateProcess,
  validateAttachConfig,
  waitForDapEndpoint,
} = dapLaunch;

const { AuthRequiredError, Ra8RpcClient, RpcError, SharedRpcPool } = rpcMod;
const { createUartController, stripLeadingUtf8Continuation } = uartMod;
const {
  AppCode,
  Core,
  Kind,
  MAX_DISPLAY_DIM,
  MAX_PAYLOAD,
  Method,
  RpcCode,
  UART_CHANNEL_ALL,
  contrastTextForHex,
  decodeBoardParts,
  decodeDirtyRect,
  dirtyRectToRgba,
  encodeFrame,
  encodeHello,
  isLoopbackUrl,
  rpcErrorMessage,
  splitFrames,
  validateWebWorkbenchUrl,
} = wire;

function wsBinaryFrame(payload) {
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

function wsCloseFrame(code) {
  const out = Buffer.alloc(4);
  out[0] = 0x88;
  out[1] = 2;
  out.writeUInt16BE(code, 2);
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

function encodeUartTailReply(channel, nextSeq, dropped, bytes) {
  const body = new Uint8Array(21 + bytes.length);
  const dv = new DataView(body.buffer);
  dv.setUint8(0, channel);
  dv.setBigUint64(1, nextSeq, true);
  dv.setBigUint64(9, dropped, true);
  dv.setUint32(17, bytes.length, true);
  body.set(bytes, 21);
  return body;
}

function encodeBoardPartsPayload({ panel, w, h, leds = [], ledColors = [], switches = [] }) {
  const enc = new TextEncoder();
  const s1 = enc.encode(panel);
  const s2 = enc.encode(leds.join("\n"));
  const s3 = new Uint8Array(ledColors.length * 2);
  const dv3 = new DataView(s3.buffer);
  ledColors.forEach((c, i) => dv3.setUint16(i * 2, c, true));
  const s4 = enc.encode(switches.join("\n"));
  const total = 4 + s1.length + 8 + 4 + s2.length + 4 + s3.length + 4 + s4.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let pos = 0;
  const writeSlice = (b) => {
    dv.setUint32(pos, b.length, true);
    pos += 4;
    out.set(b, pos);
    pos += b.length;
  };
  writeSlice(s1);
  dv.setUint32(pos, w, true);
  dv.setUint32(pos + 4, h, true);
  pos += 8;
  writeSlice(s2);
  writeSlice(s3);
  writeSlice(s4);
  return out;
}

async function withServer({ onHttp, onUpgrade }, fn) {
  const server = http.createServer((req, res) => {
    if (onHttp) onHttp(req, res);
    else res.writeHead(404).end();
  });
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (onUpgrade) {
      onUpgrade(req, socket);
      return;
    }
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

function acceptWs(req, socket) {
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
}

function waitUntil(predicate, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("waitUntil timed out"));
      setImmediate(check);
    };
    check();
  });
}

test("RA8EMU-1655/1666/1670/1750: package.json, package.nls.json, and .vscodeignore hardening", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const nls = JSON.parse(fs.readFileSync(path.join(root, "package.nls.json"), "utf8"));
  const vscodeignore = fs.readFileSync(path.join(root, ".vscodeignore"), "utf8");

  assert.equal(pkg.engines.vscode, "^1.101.0");
  assert.equal(pkg.devDependencies["@types/vscode"], "1.101.0");
  assert.equal("activationEvents" in pkg, false, "redundant activationEvents should be removed");
  assert.ok(pkg.scripts["vscode:prepublish"].includes("--sourceMap false"));
  assert.ok(pkg.scripts.build.includes("npm run clean"));
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length > 0);
  assert.ok(pkg.homepage && pkg.bugs?.url);

  // Verify every %key% placeholder in package.json resolves in package.nls.json
  const pkgText = JSON.stringify(pkg);
  for (const m of pkgText.matchAll(/%([A-Za-z0-9_.-]+)%/g)) {
    assert.ok(m[1] in nls, `Missing l10n key in package.nls.json: ${m[1]}`);
  }

  for (const pat of [".vscode/**", ".vscode-test/**", ".gitignore", "dist/**/*.map", "docs/**"]) {
    assert.ok(vscodeignore.includes(pat), `.vscodeignore missing ${pat}`);
  }
});

test("RA8EMU-1656: validateAttachConfig enforces loopback-only hosts in untrusted workspaces", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("LOCALHOST"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("attacker.example.com"), false);
  assert.equal(isLoopbackHost("192.168.1.10"), false);

  assert.deepEqual(validateAttachConfig({ host: "127.0.0.1", port: 4711 }, { trusted: false }), {
    host: "127.0.0.1",
    port: 4711,
  });
  assert.deepEqual(validateAttachConfig({ host: "::1", port: 4711 }, { trusted: false }), {
    host: "::1",
    port: 4711,
  });
  assert.throws(
    () => validateAttachConfig({ host: "attacker.example.com", port: 4711 }, { trusted: false }),
    /requires a trusted workspace/
  );
  // Trusted workspace allows remote attach
  assert.deepEqual(validateAttachConfig({ host: "lab.example.com", port: 4711 }, { trusted: true }), {
    host: "lab.example.com",
    port: 4711,
  });
});

test("RA8EMU-1658: decodeBoardParts, decodeDirtyRect, dirtyRectToRgba, and splitFrames enforce bounds", () => {
  const validParts = decodeBoardParts(
    encodeBoardPartsPayload({
      panel: "GLCDC",
      w: 1024,
      h: 600,
      leds: ["LED1", "LED2"],
      ledColors: [0xf800, 0xffe0],
      switches: ["SW1", "SW2"],
    })
  );
  assert.equal(validParts.panel, "GLCDC");
  assert.equal(validParts.panelWidth, 1024);
  assert.equal(validParts.panelHeight, 600);
  assert.deepEqual(validParts.ledNames, ["LED1", "LED2"]);
  assert.deepEqual(validParts.switchNames, ["SW1", "SW2"]);

  assert.throws(
    () => decodeBoardParts(encodeBoardPartsPayload({ panel: "Huge", w: MAX_DISPLAY_DIM + 1, h: 100 })),
    /BoardParts dimensions exceed limit/
  );
  assert.throws(
    () => decodeBoardParts(encodeBoardPartsPayload({ panel: "Huge", w: 100, h: 999_999 })),
    /BoardParts dimensions exceed limit/
  );

  // DirtyRect with x + width > MAX_DISPLAY_DIM must be rejected in both decodeDirtyRect and dirtyRectToRgba
  const badRectBuf = new Uint8Array(25);
  const dv = new DataView(badRectBuf.buffer);
  dv.setUint8(0, Core.Cpu0);
  dv.setUint16(1, MAX_DISPLAY_DIM - 1, true); // x = 4095
  dv.setUint16(3, 0, true);
  dv.setUint16(5, 2, true); // width = 2 -> x + width = 4097 > 4096
  dv.setUint16(7, 2, true);
  dv.setBigUint64(9, 0n, true);
  dv.setUint32(17, 4, true);
  assert.throws(() => decodeDirtyRect(badRectBuf), /DirtyRect bounds exceed limit/);

  assert.throws(
    () =>
      dirtyRectToRgba({
        core: Core.Cpu0,
        x: 4090,
        y: 0,
        width: 10,
        height: 1,
        virtualNs: 0n,
        pixels: new Uint8Array(10),
      }),
    /Invalid DirtyRect dimensions/
  );

  // splitFrames oversize rejection
  const oversizeHdr = new Uint8Array(6);
  new DataView(oversizeHdr.buffer).setUint32(0, MAX_PAYLOAD + 1, true);
  assert.throws(() => splitFrames(oversizeHdr), /Oversize RPC frame/);
});

test("RA8EMU-1663: validateWebWorkbenchUrl strips auth query params case-insensitively and strips fragments", () => {
  const u = validateWebWorkbenchUrl(
    "https://user:pass@lab.example.com/ui?TOKEN=abc&Ticket=xyz&Access_Token=1&AUTH=2&BEARER=3&keep=ok#token=leaked"
  );
  assert.equal(u.toString(), "https://lab.example.com/ui?keep=ok");
  assert.equal(u.hash, "");
  assert.equal(isLoopbackUrl("ws://127.0.0.1:4567"), true);
  assert.equal(isLoopbackUrl("ws://[::1]:4567"), true);
  assert.equal(isLoopbackUrl("ws://lab.example.com:4567"), false);
});

test("RA8EMU-1714 & RA8EMU-1748: human-readable RpcError messages and WCAG contrast text for RGB565 LEDs", () => {
  assert.match(new RpcError(AppCode.TooLong).message, /Payload too large.*258/);
  assert.match(new RpcError(AppCode.ReadOnly).message, /read-only.*observer.*261/i);
  assert.match(new RpcError(AppCode.History).message, /history.*259/i);
  assert.match(new RpcError(RpcCode.UnknownMethod).message, /Unknown RPC method.*1/);
  assert.equal(rpcErrorMessage(AppCode.Refused), "Operation refused by emulator");

  // Bright yellow (#ffff00) and cyan (#00ffff) require black text; dark navy (#000080) requires white text.
  assert.equal(contrastTextForHex("#ffff00"), "#000000");
  assert.equal(contrastTextForHex("#00ffff"), "#000000");
  assert.equal(contrastTextForHex("#000080"), "#ffffff");
});

test("RA8EMU-1661/1664/1668/1701/1703/1750: DAP endpoint parsing, IPv6, CLI hygiene, UTF-8 stderr, and terminateProcess", async () => {
  // Error lines must NOT false-positive match even if containing "listening on tcp:"
  assert.equal(parseDapListeningEndpoint("failed listening on tcp:127.0.0.1:4711: AddressInUse"), null);
  assert.equal(parseDapListeningEndpoint("error: cannot bind listening on tcp:127.0.0.1:4711"), null);
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:0"), null);

  // IPv6 host bracket stripping
  assert.deepEqual(parseDapListeningEndpoint("dap: listening on tcp:[::1]:14711"), {
    host: "::1",
    port: 14711,
  });

  // waitForDapEndpoint handles split UTF-8 bytes and IPv6
  const proc = new EventEmitter();
  proc.stderr = new PassThrough();
  const ready = waitForDapEndpoint(proc, 4711, 1000, { keepStderrOpen: true });
  // Split 4-byte emoji / CJK path across chunks + error line that must be ignored
  const cjk = Buffer.from("loading /tmp/日本語/app.elf\n", "utf8");
  proc.stderr.write(cjk.subarray(0, 14));
  proc.stderr.write(cjk.subarray(14));
  proc.stderr.write("failed listening on tcp:127.0.0.1:4711: AddressInUse\n");
  proc.stderr.write("dap: listening on tcp:[::1]:15555\n");
  assert.deepEqual(await ready, { host: "::1", port: 15555 });

  // safeTailSlice never splits UTF-16 surrogate pairs
  const emoji = "😀".repeat(10); // 20 UTF-16 code units
  const tail = safeTailSlice(emoji, 5);
  assert.equal(tail.length, 4);
  assert.equal(tail, "😀😀");

  // CLI flag hygiene + historyFrames alias + unknown launch keys + home expansion
  assert.throws(() => buildDapArgs({ cpu1: "--evil" }), /must not start with '-'/);
  assert.throws(() => buildDapArgs({ boardProfile: "-f" }), /must not start with '-'/);
  assert.throws(() => buildDapArgs({ cpu1: "bad\x00path" }), /control characters/);
  assert.deepEqual(buildDapArgs({ historyFrames: 32, port: 0 }), ["dap", "--history", "32", "0"]);
  assert.deepEqual(findUnknownConfigKeys({ type: "ra8", request: "launch", program: "a.elf", bogusKey: 1 }, "launch"), [
    "bogusKey",
  ]);
  assert.equal(expandHomePath("~/bin/ra8_emulator"), path.join(os.homedir(), "bin", "ra8_emulator"));

  // terminateProcess registers exit listener BEFORE kill() and returns immediately if kill() returns false
  const order = [];
  const syncProc = new EventEmitter();
  syncProc.exitCode = null;
  syncProc.signalCode = null;
  const origOnce = syncProc.once.bind(syncProc);
  syncProc.once = (ev, fn) => {
    order.push(`once:${ev}`);
    return origOnce(ev, fn);
  };
  syncProc.kill = (sig) => {
    order.push(`kill:${sig}`);
    syncProc.exitCode = 0;
    syncProc.emit("exit", 0, null);
    return true;
  };
  await terminateProcess(syncProc, 5000);
  assert.deepEqual(order, ["once:exit", "kill:SIGTERM"]);

  const deadProc = new EventEmitter();
  deadProc.exitCode = null;
  deadProc.signalCode = null;
  deadProc.kill = () => false;
  await terminateProcess(deadProc, 5000);
  assert.equal(deadProc.listenerCount("exit"), 0);
});

test("RA8EMU-1657 & RA8EMU-1659: mid-session Fault emits error+close, and loopback 401/close-codes throw AuthRequiredError", async () => {
  // 1. Mid-session Fault must emit BOTH error AND close
  await withServer(
    {
      onUpgrade: (req, socket) => {
        acceptWs(req, socket);
        let step = 0;
        socket.on("data", () => {
          if (step++ === 0) {
            socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
          } else {
            const fault = new Uint8Array(4);
            const dv = new DataView(fault.buffer);
            dv.setUint16(0, RpcCode.Failed, true);
            dv.setUint16(2, 1, true);
            socket.write(wsBinaryFrame(encodeFrame(Kind.Fault, fault)));
          }
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      const events = [];
      client.on("error", () => events.push("error"));
      client.on("close", () => events.push("close"));
      await client.connect(url, { timeoutMs: 2000 });
      await assert.rejects(() => client.now(), /RPC fault: failed/);
      assert.deepEqual(events, ["error", "close"]);
    }
  );

  // 2. Authenticated loopback HTTP 401 upgrade rejection must throw AuthRequiredError
  await withServer(
    {
      onHttp: (_req, res) => {
        res.writeHead(401).end();
      },
      onUpgrade: (_req, socket) => {
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await assert.rejects(
        () => client.connect(url, { timeoutMs: 2000 }),
        (err) => err instanceof AuthRequiredError && err.status === 401
      );
    }
  );

  // 3. WebSocket close code 4401/1008 before Hello must throw AuthRequiredError
  await withServer(
    {
      onUpgrade: (req, socket) => {
        acceptWs(req, socket);
        socket.once("data", () => {
          socket.end(wsCloseFrame(4401));
        });
      },
    },
    async (url) => {
      const client = new Ra8RpcClient();
      await assert.rejects(
        () => client.connect(url, { timeoutMs: 2000 }),
        (err) => err instanceof AuthRequiredError && err.status === 401
      );
    }
  );
});

test("RA8EMU-1668/1718/1721/1750/1753: UartController uses UART_CHANNEL_ALL, strips ring-wrap UTF-8, serializes TX, and reconnects on Enter", async () => {
  // Leading UTF-8 continuation bytes stripped safely
  const wrapped = Uint8Array.from([0x82, 0xac, 0x6f, 0x6b]); // orphaned bytes from € followed by "ok"
  assert.equal(new TextDecoder().decode(stripLeadingUtf8Continuation(wrapped)), "ok");

  const requestedChannels = [];
  const receivedTx = [];
  let activeSocket = null;
  let connectCount = 0;

  await withServer(
    {
      onUpgrade: (req, socket) => {
        connectCount++;
        activeSocket = socket;
        acceptWs(req, socket);
        socket.on("data", (chunk) => {
          for (const frame of wsParseFrames(chunk)) {
            if (frame.kind === Kind.Hello) {
              socket.write(wsBinaryFrame(encodeFrame(Kind.Hello, encodeHello())));
            } else if (frame.method === Method.UartTail) {
              const ch = frame.args[0];
              requestedChannels.push(ch);
              const payload =
                connectCount === 1
                  ? Uint8Array.from([0x80, 0x81, ...new TextEncoder().encode("boot-sci8\n")])
                  : new TextEncoder().encode("reboot-sci8\n");
              socket.write(
                encodeOkResponse(frame.id, encodeUartTailReply(8, BigInt(payload.length), 10n, payload))
              );
            } else if (frame.method === Method.ConsoleInput) {
              const len = frame.args.readUInt32LE(1);
              const txt = new TextDecoder().decode(frame.args.subarray(5, 5 + len));
              receivedTx.push(txt);
              // Delay first write slightly to prove FIFO serialization keeps order intact
              const delay = receivedTx.length === 1 ? 15 : 0;
              setTimeout(() => {
                if (!socket.destroyed) socket.write(encodeOkResponse(frame.id));
              }, delay);
            } else {
              socket.write(encodeOkResponse(frame.id));
            }
          }
        });
      },
    },
    async (url) => {
      const output = [];
      const pool = new SharedRpcPool();
      const ctrl = createUartController(pool, url, undefined, {
        write: (t) => output.push(t),
      });
      ctrl.open();
      await waitUntil(() => output.join("").includes("[ra8-uart] attached"));

      assert.deepEqual(requestedChannels, [UART_CHANNEL_ALL]);
      assert.ok(output.join("").includes("boot-sci8\r\n"));
      assert.equal(output.join("").includes("\uFFFD"), false, "ring-wrap continuation bytes must not corrupt UTF-8");

      // Send concurrent inputs and verify strict FIFO ordering
      ctrl.handleInput("first");
      ctrl.handleInput("second");
      ctrl.handleInput("third");
      await waitUntil(() => receivedTx.length === 3);
      assert.deepEqual(receivedTx, ["first", "second", "third"]);

      // Simulate emulator kill -> disconnect message -> Enter triggers reconnect + fresh backfill
      activeSocket.destroy();
      await waitUntil(() => output.join("").includes("press Enter to reconnect"));

      ctrl.handleInput("\r");
      await waitUntil(() => output.join("").includes("reboot-sci8\r\n"));
      assert.equal(connectCount, 2);
      assert.deepEqual(requestedChannels, [UART_CHANNEL_ALL, UART_CHANNEL_ALL]);

      ctrl.close();
    }
  );
});

test("RA8EMU-1662/1669/1748: Mocked vscode tests for WebWorkbench, UartTerminal, BoardPanel a11y/audioGen, and Extension deactivation", async () => {
  const createdPanels = [];
  const createdTerminals = [];
  const registeredCommands = new Map();
  let configProvider = null;
  let adapterFactory = null;
  let isTrusted = false;
  const outputLines = [];
  const errorMessages = [];
  const warningMessages = [];

  const makeEmitter = () => {
    const listeners = [];
    return {
      event: (fn) => {
        listeners.push(fn);
        return { dispose: () => {} };
      },
      fire: (val) => {
        for (const fn of listeners) fn(val);
      },
      dispose: () => {
        listeners.length = 0;
      },
    };
  };

  const mockVscode = {
    ViewColumn: { Beside: 2 },
    Uri: {
      parse: (s) => ({ toString: () => s, fsPath: s }),
      file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      joinPath: (base, ...segs) => {
        const joined = path.join(base.fsPath, ...segs);
        return { fsPath: joined, toString: () => `file://${joined}` };
      },
    },
    DebugAdapterServer: class DebugAdapterServer {
      constructor(port, host) {
        this.port = port;
        this.host = host;
      }
    },
    EventEmitter: class MockEventEmitter {
      constructor() {
        Object.assign(this, makeEmitter());
      }
    },
    l10n: {
      t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => String(args[Number(i)] ?? "")),
    },
    env: {
      asExternalUri: async (u) => u,
      openExternal: async () => true,
    },
    workspace: {
      get isTrusted() {
        return isTrusted;
      },
      workspaceFolders: [{ uri: { fsPath: os.tmpdir() } }],
      getConfiguration: () => ({
        get: (key, def) => def,
      }),
      fs: {
        writeFile: async () => {},
      },
    },
    window: {
      createOutputChannel: () => ({
        append: (s) => outputLines.push(s),
        appendLine: (s) => outputLines.push(`${s}\n`),
        show: () => {},
        dispose: () => {},
      }),
      showErrorMessage: async (msg) => {
        errorMessages.push(msg);
        return undefined;
      },
      showWarningMessage: async (msg) => {
        warningMessages.push(msg);
        return undefined;
      },
      showInformationMessage: async () => undefined,
      showInputBox: async () => undefined,
      showSaveDialog: async () => undefined,
      createWebviewPanel: (viewType, title, _col, options) => {
        const disposeEmitter = makeEmitter();
        const msgEmitter = makeEmitter();
        const posted = [];
        const panel = {
          viewType,
          title,
          options,
          revealed: 0,
          disposed: false,
          posted,
          webview: {
            html: "",
            postMessage: async (m) => {
              posted.push(m);
              return true;
            },
            onDidReceiveMessage: msgEmitter.event,
          },
          reveal: () => {
            panel.revealed++;
          },
          onDidDispose: disposeEmitter.event,
          dispose: () => {
            if (panel.disposed) return;
            panel.disposed = true;
            disposeEmitter.fire();
          },
          _emitMessage: (m) => msgEmitter.fire(m),
        };
        createdPanels.push(panel);
        return panel;
      },
      createTerminal: ({ name, pty }) => {
        const term = {
          name,
          pty,
          shown: 0,
          disposed: false,
          show: () => {
            term.shown++;
          },
          dispose: () => {
            if (term.disposed) return;
            term.disposed = true;
            pty.close();
          },
        };
        createdTerminals.push(term);
        return term;
      },
    },
    commands: {
      registerCommand: (id, cb) => {
        registeredCommands.set(id, cb);
        return { dispose: () => registeredCommands.delete(id) };
      },
      executeCommand: async () => {},
    },
    debug: {
      activeDebugSession: undefined,
      activeStackItem: undefined,
      registerDebugConfigurationProvider: (_t, p) => {
        configProvider = p;
        return { dispose: () => {} };
      },
      registerDebugAdapterDescriptorFactory: (_t, f) => {
        adapterFactory = f;
        return { dispose: () => {} };
      },
      registerDebugAdapterTrackerFactory: () => ({ dispose: () => {} }),
      onDidChangeActiveDebugSession: () => ({ dispose: () => {} }),
      onDidTerminateDebugSession: () => ({ dispose: () => {} }),
    },
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const req = Module.createRequire(import.meta.url);
    const { openWebWorkbench, disposeWebWorkbench } = req("../dist/web-workbench.js");
    const { openUartTerminal, disposeUartTerminal } = req("../dist/uart-terminal.js");
    const { BoardPanel, defaultSaveUri } = req("../dist/board-panel.js");
    const { activate, deactivate } = req("../dist/extension.js");

    // 1. Web Workbench reuses panel, sets localResourceRoots: [], overflow: auto, and fallback link
    await openWebWorkbench("http://127.0.0.1:8080/?TOKEN=secret#hash", "webview");
    await openWebWorkbench("http://127.0.0.1:8080/", "webview");
    assert.equal(createdPanels.length, 1, "WebWorkbench must reuse existing panel");
    assert.deepEqual(createdPanels[0].options.localResourceRoots, []);
    assert.equal(createdPanels[0].revealed, 1);
    assert.ok(createdPanels[0].webview.html.includes("overflow: auto"));
    assert.ok(createdPanels[0].webview.html.includes("fallback"));
    assert.equal(createdPanels[0].webview.html.includes("secret"), false);
    disposeWebWorkbench();
    assert.equal(createdPanels[0].disposed, true);

    // 2. UART terminal reuses tab on repeated openUartTerminal for same URL
    const t1 = openUartTerminal("ws://127.0.0.1:1");
    const t2 = openUartTerminal("ws://127.0.0.1:1/");
    assert.equal(t1, t2);
    assert.equal(createdTerminals.length, 1);
    disposeUartTerminal();
    assert.equal(t1.disposed, true);

    // 3. BoardPanel sets localResourceRoots: [], a11y markup, and workspace-relative save URI
    assert.equal(defaultSaveUri("ra8-display.png").fsPath, path.join(os.tmpdir(), "ra8-display.png"));
    BoardPanel.open("ws://127.0.0.1:1");
    const boardPanel = createdPanels[1];
    assert.ok(boardPanel);
    assert.deepEqual(boardPanel.options.localResourceRoots, []);
    assert.ok(boardPanel.webview.html.includes('role="toolbar"'));
    assert.ok(boardPanel.webview.html.includes('aria-live="polite"'));
    assert.ok(boardPanel.webview.html.includes('aria-pressed="false"'));
    assert.ok(boardPanel.webview.html.includes(':focus-visible'));
    assert.ok(boardPanel.webview.html.includes('forced-colors: active'));
    assert.ok(boardPanel.webview.html.includes('tabindex="0"'));
    assert.ok(boardPanel.webview.html.includes('MAX_DISPLAY_DIM = 4096'));
    BoardPanel.disposeCurrent();
    assert.equal(boardPanel.disposed, true);

    // 4. Extension untrusted-workspace DAP attach gating & deactivate cleanup
    const subscriptions = [];
    activate({ subscriptions });
    isTrusted = false;
    const blocked = configProvider.resolveDebugConfiguration(undefined, {
      type: "ra8",
      request: "attach",
      name: "Remote",
      host: "attacker.example.com",
      port: 4711,
    });
    assert.equal(blocked, undefined);
    assert.ok(errorMessages.some((m) => m.includes("requires a trusted workspace")));

    await assert.rejects(
      () =>
        adapterFactory.createDebugAdapterDescriptor({
          id: "s1",
          configuration: { request: "attach", host: "attacker.example.com", port: 4711 },
        }),
      /requires a trusted workspace/
    );

    const loopbackAllowed = await adapterFactory.createDebugAdapterDescriptor({
      id: "s2",
      configuration: { request: "attach", host: "127.0.0.1", port: 4711 },
    });
    assert.equal(loopbackAllowed.host, "127.0.0.1");
    assert.equal(loopbackAllowed.port, 4711);

    // Unknown launch.json keys + deprecated historyFrames warn cleanly
    isTrusted = true;
    const resolved = configProvider.resolveDebugConfiguration(undefined, {
      type: "ra8",
      request: "launch",
      name: "Test",
      program: "app.elf",
      historyFrames: 32,
      typoOption: true,
    });
    assert.equal(resolved.history, 32);
    assert.ok(warningMessages.some((m) => m.includes("historyFrames")));
    assert.ok(warningMessages.some((m) => m.includes("typoOption")));

    deactivate();
    for (const sub of subscriptions) sub.dispose();
  } finally {
    Module._load = origLoad;
  }
});
