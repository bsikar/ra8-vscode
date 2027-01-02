import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Module from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import probeCli from "../dist/probe-cli.js";

const {
  PROBE_TARGET_PRESETS,
  ProbeCliError,
  ProbeExitCode,
  SUPPORTED_PROBE_BOARD_ALIASES,
  buildProbeEraseArgs,
  buildProbeFaultDumpArgs,
  buildProbeFlashArgs,
  buildProbeGdbArgs,
  buildProbeInfoArgs,
  buildProbeListArgs,
  buildProbeMemprobeArgs,
  buildProbeResetArgs,
  buildProbeRttArgs,
  buildProbeTargetsArgs,
  buildProbeVerifyArgs,
  buildProbeWakeArgs,
  decodeCfsrFlags,
  isDualCoreTarget,
  normalizeProbeTarget,
  parseProbeEraseJson,
  parseProbeErrorReceipt,
  parseProbeFaultDumpJson,
  parseProbeInfoJson,
  parseProbeMem32Json,
  parseProbeMemprobeJson,
  parseProbeResetJson,
  parseProbeRttJson,
  parseProbeTargetsJson,
  parseProbeVerifyJson,
  parseProbeWakeJson,
  resolveProbePreset,
  runProbeCommand,
} = probeCli;

test("RA8EMU-1770: board aliases, presets, and dual-core target helpers", () => {
  assert.deepEqual(
    [...SUPPORTED_PROBE_BOARD_ALIASES],
    ["ek-ra8d2", "ek-ra8p1", "fpb-ra8e1", "fpb-ra4t1"]
  );
  assert.equal(PROBE_TARGET_PRESETS.length, 4);
  assert.equal(normalizeProbeTarget("ek-ra8d2"), "ra8d2");
  assert.equal(normalizeProbeTarget("ek_ra8p1"), "ra8p1");
  assert.equal(normalizeProbeTarget("fpb-ra8e1"), "ra8e1");
  assert.equal(normalizeProbeTarget("fpb-ra4t1"), "ra4t1");
  assert.equal(isDualCoreTarget("ek-ra8d2"), true);
  assert.equal(isDualCoreTarget("ra8p1"), true);
  assert.equal(isDualCoreTarget("fpb-ra8e1"), false);
  assert.equal(isDualCoreTarget("fpb-ra4t1"), false);
  assert.equal(resolveProbePreset("ek-ra8d2")?.nvKind, "mram");
  assert.equal(resolveProbePreset("fpb-ra4t1")?.nvKind, "faci_flash");
});

test("RA8EMU-1770: full ra8_probe CLI arg builders cover all 12 subcommands", () => {
  assert.deepEqual(buildProbeListArgs(), ["list", "--json"]);
  assert.deepEqual(buildProbeTargetsArgs(), ["targets", "--json"]);

  assert.deepEqual(
    buildProbeInfoArgs({
      target: "ek-ra8d2",
      serial: "001086567198",
      speedKhz: 4000,
      minVtrefMv: 2800,
      core: "cpu1",
    }),
    [
      "info",
      "--target",
      "ek-ra8d2",
      "--serial",
      "001086567198",
      "--speed",
      "4000",
      "--min-vtref-mv",
      "2800",
      "--core",
      "1",
      "--json",
    ]
  );

  assert.deepEqual(
    buildProbeFlashArgs({
      image: "app.bin",
      target: "fpb-ra8e1",
      addr: "0x02000000",
      format: "bin",
      verify: true,
      reset: true,
      run: true,
      json: true,
    }),
    [
      "flash",
      "app.bin",
      "--target",
      "fpb-ra8e1",
      "--addr",
      "0x02000000",
      "--format",
      "bin",
      "--verify",
      "--reset",
      "--run",
      "--json",
    ]
  );

  assert.deepEqual(
    buildProbeVerifyArgs({ image: "app.elf", target: "ra8d2", serial: "001086567198" }),
    ["verify", "app.elf", "--target", "ra8d2", "--serial", "001086567198", "--json"]
  );

  assert.deepEqual(buildProbeEraseArgs({ target: "ra8e1", chip: true }), [
    "erase",
    "--target",
    "ra8e1",
    "--chip",
    "--json",
  ]);
  assert.deepEqual(
    buildProbeEraseArgs({ target: "ra8e1", addr: 0x0200_0000, len: 8192, dataFlash: true }),
    ["erase", "--target", "ra8e1", "--addr", "0x02000000", "--len", "8192", "--data-flash", "--json"]
  );
  assert.throws(() => buildProbeEraseArgs({ addr: 0x0200_0000 }), /requires both/);

  assert.deepEqual(
    buildProbeResetArgs({ target: "ra8d2", halt: true, core: 0, resetMode: "nsrst" }),
    ["reset", "--target", "ra8d2", "--halt", "--core", "0", "--reset-mode", "nsrst", "--json"]
  );
  assert.deepEqual(buildProbeResetArgs({ target: "ra8d2", halt: false }), [
    "reset",
    "--target",
    "ra8d2",
    "--run",
    "--json",
  ]);

  assert.deepEqual(
    buildProbeWakeArgs({
      target: "ra8d2",
      attempts: 15,
      delayMs: 100,
      elf: "recovery.elf",
      powerCycle: false,
    }),
    [
      "wake",
      "--target",
      "ra8d2",
      "--attempts",
      "15",
      "--delay-ms",
      "100",
      "--elf",
      "recovery.elf",
      "--no-power-cycle",
      "--json",
    ]
  );

  assert.deepEqual(
    buildProbeMemprobeArgs({ mode: "read32", addr: 0xe000_ed00, words: 4, target: "ra8d2" }),
    ["memprobe", "read32", "0xe000ed00", "4", "--target", "ra8d2", "--json"]
  );
  assert.deepEqual(
    buildProbeMemprobeArgs({ mode: "write32", addr: 0x4001_ea90, value: 0, target: "ra8d2" }),
    ["memprobe", "write32", "0x4001ea90", "0x00000000", "--target", "ra8d2", "--json"]
  );
  assert.deepEqual(
    buildProbeMemprobeArgs({
      mode: "poll",
      target: "ek-ra8d2",
      elf: "blink.elf",
      symbol: "g_blink_tick",
      minAdvance: 5,
      seconds: 3,
      failureSymbol: "g_fault",
      maxFailureAdvance: 0,
      noFlash: true,
    }),
    [
      "memprobe",
      "--elf",
      "blink.elf",
      "--symbol",
      "g_blink_tick",
      "--min-advance",
      "5",
      "--seconds",
      "3",
      "--failure-symbol",
      "g_fault",
      "--max-failure-advance",
      "0",
      "--no-flash",
      "--target",
      "ek-ra8d2",
      "--json",
    ]
  );

  assert.deepEqual(
    buildProbeRttArgs({
      target: "ek-ra8d2",
      elf: "app.elf",
      channel: 0,
      untilPattern: "PASS",
      negativePattern: "HardFault",
      timeoutMs: 5000,
      stream: true,
      sendText: "help\n",
      json: true,
    }),
    [
      "rtt",
      "--target",
      "ek-ra8d2",
      "--elf",
      "app.elf",
      "--channel",
      "0",
      "--until",
      "PASS",
      "--expect-negative",
      "HardFault",
      "--timeout-ms",
      "5000",
      "--stream",
      "--send",
      "help\n",
      "--json",
    ]
  );
  assert.throws(() => buildProbeRttArgs({ bufSymbol: "s_buf" }), /requires --elf/);
  assert.throws(() => buildProbeRttArgs({ flashBefore: true }), /requires --elf/);

  assert.deepEqual(buildProbeFaultDumpArgs({ target: "ra8d2", core: "cpu1" }), [
    "fault-dump",
    "--target",
    "ra8d2",
    "--core",
    "1",
    "--json",
  ]);

  assert.deepEqual(buildProbeGdbArgs({ target: "ek-ra8p1", port: 0 }), [
    "gdb",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--target",
    "ek-ra8p1",
  ]);
});

test("RA8EMU-1770: JSON receipt parsers handle v0.1.3 & v0.1.4 schemas and ErrorReceipt", () => {
  // targets (top-level array emitted by v0.1.3)
  const targetsArr = parseProbeTargetsJson(
    JSON.stringify([
      {
        id: "ra8d2",
        board: "ek-ra8d2",
        part_number: "R7KA8D2KFLCAC",
        cores: 2,
        nv_kind: "mram",
        code_base: 0x0200_0000,
        code_size: 1048576,
        sram_base: 0x2200_0000,
        sram_size: 1703936,
      },
    ])
  );
  assert.equal(targetsArr.targets.length, 1);
  assert.equal(targetsArr.targets[0].board, "ek-ra8d2");

  // targets wrapped object
  const targetsObj = parseProbeTargetsJson(
    JSON.stringify({ status: "OK", targets: [{ id: "ra4t1", board: "fpb-ra4t1", cores: 1 }] })
  );
  assert.equal(targetsObj.targets[0].id, "ra4t1");

  const info = parseProbeInfoJson(
    JSON.stringify({
      status: "PASS",
      target: "ra8d2",
      vtref_mv: 3300,
      dpidr: 0x6ba02477,
      cpuid: 0x411fd231,
      dhcsr: 0x00030001,
      lockup: false,
      halted: true,
      pnr: "R7KA8D2KFLCAC",
    })
  );
  assert.equal(info.vtref_mv, 3300);
  assert.equal(info.halted, true);

  const verify = parseProbeVerifyJson(
    JSON.stringify({ status: "OK", target: "ra8d2", segments: 2, bytes: 8192 })
  );
  assert.equal(verify.bytes, 8192);
  assert.equal(verify.mismatch_addr, null);

  const erase = parseProbeEraseJson(
    JSON.stringify({ status: "OK", target: "ra8e1", kind: "range", addr: 0x02000000, bytes: 8192 })
  );
  assert.equal(erase.kind, "range");

  const reset = parseProbeResetJson(JSON.stringify({ status: "OK", halted: true }));
  assert.equal(reset.halted, true);

  const wake = parseProbeWakeJson(
    JSON.stringify({
      status: "OK",
      target: "ra8d2",
      attempts: 3,
      lpscr_cleared: true,
      flashed_recovery: false,
    })
  );
  assert.equal(wake.lpscr_cleared, true);

  const mp = parseProbeMemprobeJson(
    JSON.stringify({
      status: "PASS",
      board: "ek-ra8d2",
      serial: 1086567198,
      cpuid: 0x411fd231,
      elf_sha256: "abc",
      symbol: "g_blink_tick",
      addr: 0x22000010,
      before: 10,
      after: 20,
      delta: 10,
      min_advance: 5,
      flashed_segments: 1,
      skipped_option_segments: 0,
    })
  );
  assert.equal(mp.delta, 10);

  const mem32 = parseProbeMem32Json(
    JSON.stringify({ status: "OK", op: "read32", addr: 0xe000ed00, words: [0x411fd231] })
  );
  assert.deepEqual(mem32.words, [0x411fd231]);

  const rtt = parseProbeRttJson(
    JSON.stringify({
      status: "PASS",
      mode: "live",
      target: "ra8d2",
      addr: 0x22001000,
      bytes_read: 12,
      overwritten: false,
      elapsed_ms: 42,
      text: "selftest PASS\n",
    })
  );
  assert.equal(rtt.text, "selftest PASS\n");

  // fault-dump multi-core (v0.1.4)
  const dumpMulti = parseProbeFaultDumpJson(
    JSON.stringify({
      status: "OK",
      target: "ra8d2",
      cores: [
        {
          core: 0,
          pc: 0x02001234,
          lr: 0x02001001,
          sp: 0x22010000,
          xpsr: 0x61000000,
          dhcsr: 0x3,
          cfsr: 0x00028200,
          hfsr: 0x40000000,
          mmfar: 0,
          bfar: 0xdeadbeef,
          shcsr: 0x70000,
        },
        {
          core: 1,
          pc: 0x02080000,
          lr: 0,
          sp: 0x22080000,
          xpsr: 0x01000000,
          dhcsr: 0x3,
          cfsr: 0,
          hfsr: 0,
          mmfar: 0,
          bfar: 0,
          shcsr: 0,
        },
      ],
    })
  );
  assert.equal(dumpMulti.cores.length, 2);
  assert.deepEqual(decodeCfsrFlags(dumpMulti.cores[0].cfsr), ["PRECISERR", "BFARVALID", "INVSTATE"]);

  // fault-dump flat single-core fallback
  const dumpFlat = parseProbeFaultDumpJson(
    JSON.stringify({ status: "OK", target: "ra8e1", pc: 0x02000100, cfsr: 0x02000000 })
  );
  assert.equal(dumpFlat.cores.length, 1);
  assert.deepEqual(decodeCfsrFlags(dumpFlat.cores[0].cfsr), ["DIVBYZERO"]);

  // ErrorReceipt parsing & throwing
  const errRec = parseProbeErrorReceipt(
    '{"status":"ERROR","code":4,"reason":"no probe attached"}\n'
  );
  assert.deepEqual(errRec, {
    status: "ERROR",
    code: 4,
    reason: "no probe attached",
    detail: undefined,
  });

  assert.throws(
    () => parseProbeInfoJson('{"status":"ERROR","code":6,"reason":"SWD attach timed out"}\n'),
    (err) => err instanceof ProbeCliError && err.exitCode === 6 && err.errorReceipt?.code === 6
  );
});

test("RA8EMU-1770: runProbeCommand attaches parsed ErrorReceipt on non-zero exit", async () => {
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => true;
    process.nextTick(() => {
      proc.stderr.write('{"status":"ERROR","code":3,"reason":"option memory blocked"}\n');
      proc.emit("close", ProbeExitCode.SafetyRefused, null);
    });
    return proc;
  };

  await assert.rejects(
    () => runProbeCommand("ra8_probe", ["flash", "a.elf", "--target", "ra8d2"], { spawnFn: fakeSpawn }),
    (err) =>
      err instanceof ProbeCliError &&
      err.exitCode === ProbeExitCode.SafetyRefused &&
      err.errorReceipt?.reason === "option memory blocked" &&
      err.reason === "option memory blocked"
  );
});

test("RA8EMU-1770: Ra8ProbesTreeDataProvider lists probes, health, presets, and active GDB service", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(__dirname, "..", "dist");
  const origLoad = Module._load;
  let isTrusted = true;

  const vscodeMock = {
    workspace: {
      get isTrusted() {
        return isTrusted;
      },
      workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
      getConfiguration: () => ({ get: (_k, def) => def }),
    },
    window: {
      showErrorMessage: () => Promise.resolve(undefined),
      showInformationMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
      showQuickPick: (items) => Promise.resolve(items[0]),
    },
    commands: { executeCommand: () => Promise.resolve(undefined) },
    l10n: { t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => args[Number(i)] ?? "") },
    TreeItem: class {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
  };

  const fakeChildProc = {
    spawn: (_bin, args) => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => true;
      process.nextTick(() => {
        if (args[0] === "list") {
          proc.stdout.write(
            JSON.stringify({
              status: "OK",
              count: 1,
              probes: [
                {
                  vid: "1366",
                  pid: "1015",
                  serial: "001086567198",
                  transport: "jlink_ob",
                  product: "J-Link OB",
                  vcom_path: "/dev/ttyACM0",
                },
              ],
            }) + "\n"
          );
          proc.emit("close", 0, null);
        } else if (args[0] === "info") {
          proc.stdout.write(
            JSON.stringify({
              status: "PASS",
              target: "ra8d2",
              vtref_mv: 3300,
              dpidr: 0x6ba02477,
              cpuid: 0x411fd231,
              dhcsr: 1,
              lockup: false,
              halted: false,
              pnr: "R7KA8D2",
            }) + "\n"
          );
          proc.emit("close", 0, null);
        } else {
          proc.stdout.write('{"status":"OK","target":"ra8d2","halted":true}\n');
          proc.emit("close", 0, null);
        }
      });
      return proc;
    },
  };

  for (const modName of ["probe-manager.js", "probe-cli.js", "probe-debug.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    if (request === "node:child_process") return fakeChildProc;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Ra8ProbeManager, Ra8ProbesTreeDataProvider } = Module._load(
      path.join(distDir, "probe-manager.js"),
      null,
      false
    );
    const out = { appendLine: () => {}, append: () => {}, show: () => {}, dispose: () => {} };
    const mgr = new Ra8ProbeManager(out);
    const tree = new Ra8ProbesTreeDataProvider(mgr);

    const sections = await tree.getChildren();
    assert.equal(sections.length, 2);
    const probes = await tree.getChildren(sections[0]);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].kind, "probe");
    assert.equal(tree.getTreeItem(probes[0]).contextValue, "ra8ProbeWithVcom");

    const info = await mgr.probeInfo({ serial: "001086567198" });
    assert.equal(info?.vtref_mv, 3300);
    assert.equal(mgr.getCachedHealth("001086567198")?.target, "ra8d2");

    const targets = await tree.getChildren(sections[1]);
    assert.equal(targets.length, 4);
    assert.equal(targets[0].preset.board, "ek-ra8d2");

    isTrusted = false;
    tree.refresh();
    const untrustedProbes = await tree.getChildren(sections[0]);
    assert.equal(untrustedProbes[0].kind, "empty");

    tree.dispose();
    mgr.dispose();
  } finally {
    Module._load = origLoad;
    for (const modName of ["probe-manager.js", "probe-cli.js", "probe-debug.js"]) {
      delete Module._cache[path.join(distDir, modName)];
    }
  }
});
