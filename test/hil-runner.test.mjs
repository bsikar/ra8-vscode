import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

function loadHilModule(vscodeMock) {
  const origLoad = Module._load;
  for (const modName of ["hil-runner.js", "probe-cli.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.call(this, request, parent, isMain);
  };
  const mod = Module._load(path.join(distDir, "hil-runner.js"), null, false);
  return {
    mod,
    restore: () => {
      Module._load = origLoad;
      for (const modName of ["hil-runner.js", "probe-cli.js"]) {
        delete Module._cache[path.join(distDir, modName)];
      }
    },
  };
}

test("RA8EMU-1770: parseVerifyZon parses memprobe, uart_scrape, comments, budgets, and standalone contracts", () => {
  const { mod, restore } = loadHilModule({});
  try {
    const blinkZon = `
// Blink contract
.{
    .schema_version = 1,
    .shared = .{
        .lanes = .{"ek-ra8d2", "fpb-ra8e1"},
        .mode = .jlink_memprobe,
        .memprobe = .{ .symbol = "g_blink_tick", .min_advance = 3, .seconds = 2 },
    },
    .eil = .{ .budgets = .{ .max_virtual_ms = 8000, .max_instructions = 40_000_000 } },
}`;
    const parsedBlink = mod.parseVerifyZon(blinkZon, "/repo/examples/ek_ra8d2/blink/verify.zon", "/repo");
    assert.equal(parsedBlink.suiteName, "examples/ek_ra8d2/blink");
    assert.deepEqual(parsedBlink.lanes, ["ek-ra8d2", "fpb-ra8e1"]);
    assert.equal(parsedBlink.mode, "jlink_memprobe");
    assert.equal(parsedBlink.memprobe?.symbol, "g_blink_tick");
    assert.equal(parsedBlink.memprobe?.minAdvance, 3);
    assert.equal(parsedBlink.eilBudgets?.maxVirtualMs, 8000);
    assert.equal(parsedBlink.eilBudgets?.maxInstructions, 40_000_000);

    const crcZon = `.{ .schema_version = 1, .shared = .{
      .lanes = .{"ek-ra8d2"},
      .mode = .uart_scrape,
      .expect = "crc: selftest PASS",
      .expect_negative = .{ "HardFault", "crc.*failed" },
      .hil_timeout_s = 10,
      .elf_rel = "zig-out/bin/crc.elf",
    }, .eil = .{ .device_override = "ra8d2" } }`;
    const parsedCrc = mod.parseVerifyZon(crcZon, "/repo/examples/crc/verify.zon", "/repo");
    assert.equal(parsedCrc.mode, "uart_scrape");
    assert.equal(parsedCrc.expect, "crc: selftest PASS");
    assert.deepEqual(parsedCrc.expectNegative, ["HardFault", "crc.*failed"]);
    assert.equal(parsedCrc.hilTimeoutS, 10);
    assert.equal(parsedCrc.elfRel, "zig-out/bin/crc.elf");
    assert.equal(parsedCrc.eilDeviceOverride, "ra8d2");

    assert.equal(mod.evaluateOutputExpectations("crc: selftest PASS", parsedCrc).passed, true);
    assert.equal(
      mod.evaluateOutputExpectations("crc: selftest PASS\nHardFault", parsedCrc).passed,
      false
    );
    assert.equal(mod.evaluateOutputExpectations("nothing", parsedCrc).passed, false);
  } finally {
    restore();
  }
});

test("RA8EMU-1770: discoverVerifyZonSuites, executeEilCase, executeHilCase, and Ra8TestController", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ra8-hil-test-"));
  const blinkDir = path.join(tmpDir, "examples", "blink");
  const crcDir = path.join(tmpDir, "examples", "crc");
  const outBinDir = path.join(tmpDir, "zig-out", "bin");
  fs.mkdirSync(blinkDir, { recursive: true });
  fs.mkdirSync(crcDir, { recursive: true });
  fs.mkdirSync(outBinDir, { recursive: true });

  fs.writeFileSync(
    path.join(blinkDir, "verify.zon"),
    `.{ .schema_version = 1, .shared = .{ .lanes = .{"ek-ra8d2"}, .mode = .jlink_memprobe, .memprobe = .{ .symbol = "g_tick", .min_advance = 3 } } }`
  );
  fs.writeFileSync(
    path.join(crcDir, "verify.zon"),
    `.{ .schema_version = 1, .shared = .{ .lanes = .{"ek-ra8d2"}, .mode = .uart_scrape, .expect = "PASS", .expect_negative = .{"FAIL"} } }`
  );
  fs.writeFileSync(path.join(outBinDir, "ek_ra8d2_blink.elf"), "ELF");
  fs.writeFileSync(path.join(outBinDir, "ek_ra8d2_crc.elf"), "ELF");

  const runProfiles = [];
  const runEvents = [];
  let isTrusted = true;

  function makeTestCollection() {
    const map = new Map();
    return {
      replace(items) {
        map.clear();
        for (const it of items) map.set(it.id, it);
      },
      add(item) {
        map.set(item.id, item);
      },
      forEach(fn) {
        for (const v of map.values()) fn(v);
      },
      get size() {
        return map.size;
      },
    };
  }

  const vscodeMock = {
    workspace: {
      get isTrusted() {
        return isTrusted;
      },
      workspaceFolders: [{ uri: { fsPath: tmpDir } }],
      getConfiguration: () => ({ get: (_k, d) => d }),
    },
    Uri: { file: (p) => ({ fsPath: p }) },
    Range: class {
      constructor(sl, sc, el, ec) {
        this.start = { line: sl, character: sc };
        this.end = { line: el, character: ec };
      }
    },
    Location: class {
      constructor(uri, range) {
        this.uri = uri;
        this.range = range;
      }
    },
    TestMessage: class {
      constructor(message) {
        this.message = message;
      }
    },
    TestRunProfileKind: { Run: 1 },
    tests: {
      createTestController: (id, label) => {
        const items = makeTestCollection();
        return {
          id,
          label,
          items,
          createTestItem: (itemId, itemLabel, uri) => ({
            id: itemId,
            label: itemLabel,
            uri,
            children: makeTestCollection(),
          }),
          createRunProfile: (name, kind, handler, isDefault) => {
            const p = { name, kind, handler, isDefault, dispose: () => {} };
            runProfiles.push(p);
            return p;
          },
          createTestRun: () => ({
            started: (item) => runEvents.push({ type: "started", id: item.id }),
            passed: (item) => runEvents.push({ type: "passed", id: item.id }),
            failed: (item, msg) => runEvents.push({ type: "failed", id: item.id, msg: msg.message }),
            errored: (item, msg) => runEvents.push({ type: "errored", id: item.id, msg: msg.message }),
            skipped: (item) => runEvents.push({ type: "skipped", id: item.id }),
            appendOutput: () => {},
            end: () => runEvents.push({ type: "end" }),
          }),
          dispose: () => {},
        };
      },
    },
  };

  const { mod, restore } = loadHilModule(vscodeMock);
  const fakeSpawn = (bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => true;
    process.nextTick(() => {
      if (bin === "ra8_emulator") {
        proc.stdout.write("crc: PASS\n");
        proc.emit("close", 0, null);
      } else if (bin === "ra8_probe" && args[0] === "memprobe") {
        proc.stdout.write(
          JSON.stringify({
            status: "PASS",
            board: "ek-ra8d2",
            serial: 1,
            cpuid: 0x411fd231,
            elf_sha256: "00",
            symbol: "g_tick",
            addr: 0x22000010,
            before: 1,
            after: 8,
            delta: 7,
            min_advance: 3,
            flashed_segments: 1,
            skipped_option_segments: 0,
          }) + "\n"
        );
        proc.emit("close", 0, null);
      } else if (bin === "ra8_probe" && args[0] === "rtt") {
        proc.stdout.write(
          JSON.stringify({
            status: "PASS",
            mode: "live",
            target: "ra8d2",
            addr: 0x22001000,
            bytes_read: 5,
            overwritten: false,
            elapsed_ms: 25,
            text: "PASS\n",
          }) + "\n"
        );
        proc.emit("close", 0, null);
      }
    });
    return proc;
  };

  try {
    const discovered = mod.discoverVerifyZonSuites(tmpDir);
    assert.equal(discovered.length, 2);

    const ctrl = new mod.Ra8TestController(fakeSpawn);
    const suites = ctrl.refreshTests();
    assert.equal(suites.length, 2);
    assert.equal(runProfiles.length, 2);

    // Run EIL profile
    await runProfiles[0].handler({}, { isCancellationRequested: false });
    assert.equal(runEvents.filter((e) => e.type === "passed").length, 2);

    // Run HIL profile
    runEvents.length = 0;
    await runProfiles[1].handler({}, { isCancellationRequested: false });
    assert.equal(runEvents.filter((e) => e.type === "passed").length, 2);

    // Untrusted workspace errors all tests cleanly
    isTrusted = false;
    runEvents.length = 0;
    await runProfiles[0].handler({}, { isCancellationRequested: false });
    assert.equal(runEvents.filter((e) => e.type === "errored").length, 2);

    ctrl.dispose();
  } finally {
    restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
