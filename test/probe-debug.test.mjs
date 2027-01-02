import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Module from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

function loadProbeDebugWithMock(vscodeMock) {
  const origLoad = Module._load;
  for (const modName of ["probe-debug.js", "probe-cli.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.call(this, request, parent, isMain);
  };
  const mod = Module._load(path.join(distDir, "probe-debug.js"), null, false);
  return {
    mod,
    restore: () => {
      Module._load = origLoad;
      for (const modName of ["probe-debug.js", "probe-cli.js"]) {
        delete Module._cache[path.join(distDir, modName)];
      }
    },
  };
}

function makeEventEmitterClass() {
  return class {
    constructor() {
      this._listeners = new Set();
      this.event = (fn) => {
        this._listeners.add(fn);
        return { dispose: () => this._listeners.delete(fn) };
      };
    }
    fire(v) {
      for (const l of this._listeners) l(v);
    }
    dispose() {
      this._listeners.clear();
    }
  };
}

test("RA8EMU-1770: resolveProbeDebugConfig handles board presets, dual-core defaults, and workspace trust", () => {
  const vscodeMock = {
    EventEmitter: makeEventEmitterClass(),
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_k, d) => d }) },
    window: { showErrorMessage: () => {}, showWarningMessage: () => {} },
    l10n: { t: (s) => s },
  };
  const { mod, restore } = loadProbeDebugWithMock(vscodeMock);
  try {
    const resolved = mod.resolveProbeDebugConfig(
      {
        request: "launch",
        program: "zig-out/bin/blink.elf",
        target: "ek-ra8d2",
        serial: "001086567198",
      },
      { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: true }
    );
    assert.equal(resolved.target, "ra8d2");
    assert.equal(resolved.board, "ek-ra8d2");
    assert.equal(resolved.core, "both");
    assert.equal(resolved.flashOnLaunch, true);
    assert.equal(resolved.port, 0);

    const singleCore = mod.resolveProbeDebugConfig(
      { request: "launch", program: "app.elf", target: "fpb-ra4t1" },
      { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: true }
    );
    assert.equal(singleCore.target, "ra4t1");
    assert.equal(singleCore.core, "cpu0");

    assert.throws(
      () =>
        mod.resolveProbeDebugConfig(
          { request: "launch", program: "app.elf", target: "ek-ra8d2" },
          { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: false }
        ),
      /requires a trusted workspace/
    );
    assert.throws(
      () =>
        mod.resolveProbeDebugConfig(
          { request: "attach", host: "192.168.1.10", port: 2331 },
          { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: false }
        ),
      /requires a trusted workspace/
    );
    const loopbackAttach = mod.resolveProbeDebugConfig(
      { request: "attach", host: "127.0.0.1", port: 2331, target: "ek-ra8p1" },
      { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: false }
    );
    assert.equal(loopbackAttach.host, "127.0.0.1");
    assert.equal(loopbackAttach.flashOnLaunch, false);

    assert.deepEqual(mod.findUnknownProbeDebugKeys({ type: "ra8-probe", bogusKey: 1 }, "launch"), [
      "bogusKey",
    ]);

    const delegate = mod.buildCortexDebugDelegateConfig(
      { ...resolved, core: "cpu1", svdFile: "R7KA8D2.svd" },
      { host: "127.0.0.1", port: 2331, target: "ra8d2" }
    );
    assert.equal(delegate.type, "cortex-debug");
    assert.equal(delegate.gdbTarget, "127.0.0.1:2331");
    assert.deepEqual(delegate.postAttachCommands, ["thread 2"]);
    assert.equal(delegate.svdFile, "R7KA8D2.svd");
  } finally {
    restore();
  }
});

test("RA8EMU-1770: GDB/MI parsers decode dual-core threads, stack frames, and memory reads", () => {
  const vscodeMock = { EventEmitter: makeEventEmitterClass() };
  const { mod, restore } = loadProbeDebugWithMock(vscodeMock);
  try {
    const rec = mod.parseGdbMiRecord('7^done,value="0x411fd231"');
    assert.equal(rec.token, 7);
    assert.equal(rec.type, "^");
    assert.equal(rec.cls, "done");
    assert.equal(mod.extractMiField(rec.body, "value"), "0x411fd231");

    const threads = mod.parseMiThreads(
      'threads=[{id="1",target-id="CPU0"},{id="2",target-id="CPU1"}]',
      "ek-ra8d2"
    );
    assert.equal(threads.length, 2);
    assert.match(threads[0].name, /CPU0 \(Cortex-M85\)/);
    assert.match(threads[1].name, /CPU1 \(Cortex-M33\)/);

    const frames = mod.parseMiStackFrames(
      'stack=[frame={level="0",addr="0x02000100",func="main",fullname="/src/main.zig",line="42"}]'
    );
    assert.equal(frames.length, 1);
    assert.equal(frames[0].name, "main");
    assert.equal(frames[0].line, 42);
    assert.equal(frames[0].source?.path, "/src/main.zig");

    const mem = mod.parseMiMemoryRead(
      'memory=[{begin="0xe000ed00",offset="0x00000000",end="0xe000ed04",contents="31d21f41"}]'
    );
    assert.equal(mem?.address, "0xe000ed00");
    assert.equal(Buffer.from(mem.data, "base64").readUInt32LE(0), 0x411fd231);
  } finally {
    restore();
  }
});

test("RA8EMU-1770: Ra8ProbeInlineDebugAdapter flashes, spawns ra8_probe gdb, speaks GDB/MI, and tears down cleanly", async () => {
  const vscodeMock = {
    EventEmitter: makeEventEmitterClass(),
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_k, d) => d }) },
  };
  const { mod, restore } = loadProbeDebugWithMock(vscodeMock);

  const spawned = [];
  const killed = [];
  const fakeSpawn = (bin, args) => {
    spawned.push({ bin, args });
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = (sig) => {
      killed.push({ bin, cmd: args[0], sig });
      proc.killed = true;
      proc.signalCode = sig;
      process.nextTick(() => proc.emit("exit", null, sig));
      return true;
    };

    if (bin === "ra8_probe" && args[0] === "flash") {
      process.nextTick(() => {
        proc.stdout.write(
          JSON.stringify({
            status: "OK",
            target: "ra8d2",
            format: "elf",
            sha256: "00",
            segments: 1,
            bytes: 4096,
            stripped_segments: 0,
            stripped_bytes: 0,
            verified: true,
            reset: true,
            running: false,
          }) + "\n"
        );
        proc.emit("close", 0, null);
      });
    } else if (bin === "ra8_probe" && args[0] === "gdb") {
      process.nextTick(() => {
        proc.stderr.write("gdb: listening on 127.0.0.1:42331 (target=ra8d2)\n");
      });
    } else if (bin === "arm-none-eabi-gdb") {
      let buf = "";
      proc.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const m = /^(\d+)(.*)$/.exec(line.trim());
          if (!m) continue;
          const tok = m[1];
          const cmd = m[2];
          if (cmd.startsWith("-target-select")) {
            proc.stdout.write(`${tok}^connected\n`);
          } else if (cmd.startsWith("-thread-info")) {
            proc.stdout.write(
              `${tok}^done,threads=[{id="1",target-id="CPU0"},{id="2",target-id="CPU1"}]\n`
            );
          } else if (cmd.startsWith("-data-read-memory-bytes")) {
            proc.stdout.write(
              `${tok}^done,memory=[{begin="0xe000ed00",contents="31d21f41"}]\n`
            );
          } else if (cmd.startsWith("-data-write-memory-bytes")) {
            proc.stdout.write(`${tok}^done\n`);
          } else if (cmd.startsWith("-break-insert")) {
            proc.stdout.write(`${tok}^done,bkpt={number="1",addr="0x02000100"}\n`);
          } else if (cmd.startsWith("-data-evaluate-expression")) {
            proc.stdout.write(`${tok}^done,value="42"\n`);
          } else {
            proc.stdout.write(`${tok}^done\n`);
          }
        }
      });
    }
    return proc;
  };

  try {
    const out = { appendLine: () => {}, append: () => {}, show: () => {}, dispose: () => {} };
    const cfg = mod.resolveProbeDebugConfig(
      {
        request: "launch",
        program: "zig-out/bin/app.elf",
        target: "ek-ra8d2",
        port: 0,
        flashOnLaunch: true,
        stopOnEntry: true,
        gdbBackend: "mi-dap",
      },
      { probePath: "ra8_probe", gdbPath: "arm-none-eabi-gdb", trusted: true }
    );

    const adapter = new mod.Ra8ProbeInlineDebugAdapter(cfg, out, fakeSpawn);
    const messages = [];
    const waiters = new Map();
    adapter.onDidSendMessage((msg) => {
      messages.push(msg);
      if (msg.type === "response" && waiters.has(msg.request_seq)) {
        const resolve = waiters.get(msg.request_seq);
        waiters.delete(msg.request_seq);
        resolve(msg);
      }
    });

    let seq = 1;
    const sendReq = (command, args) =>
      new Promise((resolve) => {
        const id = seq++;
        waiters.set(id, resolve);
        adapter.handleMessage({ seq: id, type: "request", command, arguments: args });
      });

    const initResp = await sendReq("initialize", {});
    assert.equal(initResp.success, true);
    assert.equal(initResp.body.supportsReadMemoryRequest, true);

    const launchResp = await sendReq("launch", {});
    assert.equal(launchResp.success, true);
    assert.equal(spawned[0].args[0], "flash");
    assert.equal(spawned[1].args[0], "gdb");
    assert.equal(spawned[2].bin, "arm-none-eabi-gdb");

    const threadsResp = await sendReq("threads", {});
    assert.equal(threadsResp.body.threads.length, 2);
    assert.match(threadsResp.body.threads[1].name, /CPU1/);

    const bpResp = await sendReq("setBreakpoints", {
      source: { path: "/app/main.zig" },
      breakpoints: [{ line: 12 }],
    });
    assert.equal(bpResp.body.breakpoints[0].verified, true);

    const readResp = await sendReq("readMemory", {
      memoryReference: "0xE000ED00",
      offset: 0,
      count: 4,
    });
    assert.equal(Buffer.from(readResp.body.data, "base64").readUInt32LE(0), 0x411fd231);

    const writeResp = await sendReq("writeMemory", {
      memoryReference: "0x4001EA90",
      data: Buffer.from([0, 0, 0, 0]).toString("base64"),
    });
    assert.equal(writeResp.success, true);

    const evalResp = await sendReq("evaluate", { expression: "g_tick" });
    assert.equal(evalResp.body.result, "42");

    const discResp = await sendReq("disconnect", {});
    assert.equal(discResp.success, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(killed.some((k) => k.bin === "ra8_probe" && k.cmd === "gdb"));
  } finally {
    restore();
  }
});
