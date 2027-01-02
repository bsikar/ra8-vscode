import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Module from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

function loadRttModule(vscodeMock) {
  const origLoad = Module._load;
  for (const modName of ["rtt-terminal.js", "probe-cli.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.call(this, request, parent, isMain);
  };
  const mod = Module._load(path.join(distDir, "rtt-terminal.js"), null, false);
  return {
    mod,
    restore: () => {
      Module._load = origLoad;
      for (const modName of ["rtt-terminal.js", "probe-cli.js"]) {
        delete Module._cache[path.join(distDir, modName)];
      }
    },
  };
}

test("RA8EMU-1770: RTT highlighting and VCOM path validation", () => {
  const { mod, restore } = loadRttModule({});
  try {
    const highlighted = mod.highlightRttText("crc: selftest PASS / HardFault WARN");
    assert.ok(highlighted.includes("\x1b[32mPASS\x1b[0m"));
    assert.ok(highlighted.includes("\x1b[31mHardFault\x1b[0m"));
    assert.ok(highlighted.includes("\x1b[33mWARN\x1b[0m"));

    assert.equal(mod.normalizeTerminalNewlines("a\nb\r\nc"), "a\r\nb\r\nc");

    assert.equal(mod.validateVcomPath("/dev/ttyACM0"), "/dev/ttyACM0");
    assert.equal(mod.validateVcomPath("/dev/cu.usbmodem0010865671981"), "/dev/cu.usbmodem0010865671981");
    assert.equal(mod.validateVcomPath("COM5"), "COM5");
    assert.equal(mod.validateVcomPath("\\\\.\\COM12"), "\\\\.\\COM12");
    assert.throws(() => mod.validateVcomPath("/dev/ttyACM0; rm -rf /"), /Invalid VCOM/);
    assert.throws(() => mod.validateVcomPath("/etc/passwd"), /Unsupported VCOM/);
  } finally {
    restore();
  }
});

test("RA8EMU-1770: createRttController streams v0.1.4 output, writes down-channel, and falls back to v0.1.3 polling", async () => {
  const { mod, restore } = loadRttModule({});
  try {
    // 1. Streaming mode (v0.1.4) + stdin down-channel TX
    const output = [];
    const stdinChunks = [];
    const fakeStreamSpawn = () => {
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdin.on("data", (d) => stdinChunks.push(d.toString("utf8")));
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.killed = false;
      proc.kill = () => {
        proc.killed = true;
        process.nextTick(() => proc.emit("exit", 0, "SIGTERM"));
        return true;
      };
      process.nextTick(() => {
        proc.stdout.write("boot: PASS\n");
      });
      return proc;
    };

    const ctrl = mod.createRttController({
      probeBin: "ra8_probe",
      target: "ek-ra8d2",
      elf: "zig-out/bin/app.elf",
      channel: 0,
      spawnFn: fakeStreamSpawn,
      write: (t) => output.push(t),
    });
    ctrl.open();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(output.join("").includes("\x1b[32mPASS\x1b[0m"));
    ctrl.handleInput("ping\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stdinChunks.join(""), "ping\n");
    ctrl.close();

    // 2. Fallback to polling when --stream returns usage exit code 2 (v0.1.3)
    const pollOut = [];
    const calls = [];
    const fakeLegacySpawn = (_bin, args) => {
      calls.push(args);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => true;
      process.nextTick(() => {
        if (args.includes("--stream")) {
          proc.stderr.write("ra8_probe: unknown flag --stream\n");
          proc.emit("close", 2, null);
        } else {
          proc.stdout.write(
            JSON.stringify({
              status: "OK",
              mode: "live",
              target: "ra8d2",
              addr: 0x22001000,
              bytes_read: 11,
              overwritten: false,
              elapsed_ms: 10,
              text: "polled OK\n",
            }) + "\n"
          );
          proc.emit("close", 0, null);
        }
      });
      return proc;
    };

    const ctrlLegacy = mod.createRttController({
      probeBin: "ra8_probe",
      target: "ra8d2",
      pollIntervalMs: 5000,
      spawnFn: fakeLegacySpawn,
      write: (t) => pollOut.push(t),
    });
    ctrlLegacy.open();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(calls.some((a) => a.includes("--stream")));
    assert.ok(calls.some((a) => a.includes("--short-ok") && a.includes("--json")));
    assert.ok(pollOut.join("").includes("falling back to periodic polling"));
    assert.ok(pollOut.join("").includes("polled"));
    ctrlLegacy.close();
  } finally {
    restore();
  }
});

test("RA8EMU-1770: createVcomController bridges RX/TX and closes cleanly", async () => {
  const { mod, restore } = loadRttModule({});
  try {
    const out = [];
    const tx = [];
    let closed = false;
    const rx = new PassThrough();

    const vcom = mod.createVcomController({
      vcomPath: "/dev/ttyACM0",
      baudRate: 115200,
      write: (t) => out.push(t),
      openSerialStreams: async () => ({
        readStream: rx,
        writeChunk: (d) => tx.push(String(d)),
        close: () => {
          closed = true;
          rx.destroy();
        },
      }),
    });
    vcom.open();
    await new Promise((r) => setTimeout(r, 10));
    rx.write("hello\n");
    vcom.handleInput("cmd\r");
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(out.join("").includes("hello\r\n"));
    assert.deepEqual(tx, ["cmd\r"]);
    vcom.close();
    assert.equal(closed, true);
  } finally {
    restore();
  }
});
