import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import probeCli from "../dist/probe-cli.js";

const {
  DEFAULT_PROBE_BIN,
  DEFAULT_PROBE_GDB_HOST,
  DEFAULT_PROBE_GDB_PORT,
  DEFAULT_PROBE_SPEED_KHZ,
  ProbeCliError,
  ProbeExitCode,
  buildProbeFlashArgs,
  buildProbeGdbArgs,
  buildProbeListArgs,
  formatProbeExitReason,
  formatProbeLabel,
  parseProbeFlashJson,
  parseProbeGdbListeningLine,
  parseProbeListJson,
  runProbeCommand,
  waitForProbeGdbEndpoint,
} = probeCli;

test("RA8CI-547: probe CLI arg builders align with ra8_probe v0.1.0 grammar and validate inputs", () => {
  assert.equal(DEFAULT_PROBE_BIN, "ra8_probe");
  assert.equal(DEFAULT_PROBE_GDB_HOST, "127.0.0.1");
  assert.equal(DEFAULT_PROBE_GDB_PORT, 2331);
  assert.equal(DEFAULT_PROBE_SPEED_KHZ, 1000);

  assert.deepEqual(buildProbeListArgs(), ["list", "--json"]);

  assert.deepEqual(
    buildProbeFlashArgs({
      image: "zig-out/bin/app.elf",
      target: "ra8d2",
      serial: "001086567198",
      speedKhz: 1000,
      verify: true,
      reset: true,
      run: true,
      json: true,
    }),
    [
      "flash",
      "zig-out/bin/app.elf",
      "--target",
      "ra8d2",
      "--serial",
      "001086567198",
      "--speed",
      "1000",
      "--verify",
      "--reset",
      "--run",
      "--json",
    ]
  );

  assert.deepEqual(
    buildProbeFlashArgs({
      image: "app.elf",
      target: "ra8e1",
      verify: false,
      halt: true,
    }),
    ["flash", "app.elf", "--target", "ra8e1", "--no-verify", "--halt"]
  );

  // Default GDB server binds 127.0.0.1:2331
  assert.deepEqual(buildProbeGdbArgs({}), ["gdb", "--host", "127.0.0.1", "--port", "2331"]);
  assert.deepEqual(
    buildProbeGdbArgs({
      host: "127.0.0.1",
      port: 2331,
      target: "ra8d2",
      serial: "001086567198",
      speedKhz: 4000,
      once: true,
      json: true,
    }),
    [
      "gdb",
      "--host",
      "127.0.0.1",
      "--port",
      "2331",
      "--target",
      "ra8d2",
      "--serial",
      "001086567198",
      "--speed",
      "4000",
      "--once",
      "--json",
    ]
  );

  // Input validation & workspace trust gating
  assert.throws(() => buildProbeFlashArgs({ image: "--evil", target: "ra8d2" }), /must not start with '-'/);
  assert.throws(() => buildProbeFlashArgs({ image: "app.elf", target: "--bad" }), /Invalid ra8_probe target/);
  assert.throws(() => buildProbeFlashArgs({ image: "app.elf", target: "" }), /Missing ra8_probe target/);
  assert.throws(() => buildProbeFlashArgs({ image: "app.elf", target: "ra8d2", serial: "--bad" }), /Invalid ra8_probe serial/);
  assert.throws(() => buildProbeFlashArgs({ image: "app.elf", target: "ra8d2", speedKhz: 0 }), /Invalid ra8_probe SWD speed/);
  assert.throws(() => buildProbeGdbArgs({ port: 70000 }), /Invalid ra8_probe gdb port/);
  assert.throws(() => buildProbeGdbArgs({ host: "--bad" }), /Invalid ra8_probe gdb host/);
  assert.throws(
    () => buildProbeGdbArgs({ host: "0.0.0.0", port: 2331 }, { trusted: false }),
    /requires a trusted workspace/
  );
  assert.deepEqual(buildProbeGdbArgs({ host: "::1", port: 2331 }, { trusted: false }), [
    "gdb",
    "--host",
    "::1",
    "--port",
    "2331",
  ]);
});

test("RA8CI-547: parseProbeListJson and parseProbeFlashJson parse ra8_probe v0.1.0 JSON receipts", () => {
  const listOut =
    '{"status":"OK","count":2,"probes":[{"vid":"1366","pid":"1015","serial":"001086567198","transport":"jlink_ob","product":"J-Link OB","vcom_path":"/dev/ttyACM0"},{"vid":"0d28","pid":"0204","serial":"CMSISDAP01","transport":"cmsis_dap_v2","product":"CMSIS-DAP v2","vcom_path":null}]}\n';
  const list = parseProbeListJson(listOut);
  assert.equal(list.status, "OK");
  assert.equal(list.count, 2);
  assert.equal(list.probes.length, 2);
  assert.equal(list.probes[0].serial, "001086567198");
  assert.equal(list.probes[0].vcom_path, "/dev/ttyACM0");
  assert.equal(list.probes[1].vcom_path, null);
  assert.equal(formatProbeLabel(list.probes[0]), "J-Link OB (001086567198)");

  const flashOut =
    '{"status":"OK","target":"ra8d2","format":"elf","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","segments":2,"bytes":16384,"stripped_segments":1,"stripped_bytes":64,"verified":true,"reset":true,"running":true}\n';
  const receipt = parseProbeFlashJson(flashOut);
  assert.equal(receipt.status, "OK");
  assert.equal(receipt.target, "ra8d2");
  assert.equal(receipt.bytes, 16384);
  assert.equal(receipt.stripped_segments, 1);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.running, true);

  assert.throws(() => parseProbeListJson(""), /Empty JSON/);
  assert.throws(() => parseProbeListJson("{not-json}"), /Invalid JSON/);
  assert.throws(() => parseProbeListJson('{"status":"OK"}'), /Unexpected ra8_probe list/);
  assert.throws(() => parseProbeFlashJson('{"status":"OK"}'), /Unexpected ra8_probe flash/);
});

test("RA8CI-547: parseProbeGdbListeningLine and waitForProbeGdbEndpoint handle IPv4, IPv6, chunked stdout/stderr, and exit codes", async () => {
  assert.deepEqual(
    parseProbeGdbListeningLine("gdb: listening on 127.0.0.1:2331 (target=ra8d2)"),
    { host: "127.0.0.1", port: 2331, target: "ra8d2" }
  );
  assert.deepEqual(
    parseProbeGdbListeningLine("gdb: listening on [::1]:2331 (target=ra8p1)"),
    { host: "::1", port: 2331, target: "ra8p1" }
  );
  assert.deepEqual(
    parseProbeGdbListeningLine("gdb: listening on ::1:2331 (target=ra8e1)"),
    { host: "::1", port: 2331, target: "ra8e1" }
  );
  assert.equal(parseProbeGdbListeningLine("gdb: listening on 127.0.0.1:0 (target=ra8d2)"), null);
  assert.equal(parseProbeGdbListeningLine("error: failed gdb: listening on 127.0.0.1:2331"), null);

  // Split across stdout chunks
  const procOut = new EventEmitter();
  procOut.stdout = new PassThrough();
  procOut.stderr = new PassThrough();
  const waitOut = waitForProbeGdbEndpoint(procOut, 2331, 1000, { keepStreamsOpen: true });
  procOut.stdout.write("gdb: listening on 127.0.0.1:23");
  await new Promise((resolve) => setTimeout(resolve, 20));
  procOut.stdout.write("31 (target=ra8d2)\n");
  assert.deepEqual(await waitOut, { host: "127.0.0.1", port: 2331, target: "ra8d2" });

  // Emitted on stderr when --json is used
  const procErr = new EventEmitter();
  procErr.stdout = new PassThrough();
  procErr.stderr = new PassThrough();
  const waitErr = waitForProbeGdbEndpoint(procErr, 0, 1000, { keepStreamsOpen: true });
  procErr.stderr.write("gdb: listening on 127.0.0.1:12331 (target=ra8p1)\n");
  assert.deepEqual(await waitErr, { host: "127.0.0.1", port: 12331, target: "ra8p1" });

  // Deterministic exit code diagnostics (0..6)
  assert.match(formatProbeExitReason(ProbeExitCode.SafetyRefused), /safety fence/i);
  assert.match(formatProbeExitReason(ProbeExitCode.ProbeNotFound), /probe/i);
  assert.match(formatProbeExitReason(ProbeExitCode.VerifyFailed), /verification/i);
  assert.match(formatProbeExitReason(ProbeExitCode.Timeout), /timed out/i);

  const procFail = new EventEmitter();
  procFail.stdout = new PassThrough();
  procFail.stderr = new PassThrough();
  const waitFail = waitForProbeGdbEndpoint(procFail, 2331, 1000);
  procFail.stderr.write("gdb: ProbeNotFound\n");
  procFail.emit("exit", ProbeExitCode.ProbeNotFound, null);
  await assert.rejects(
    () => waitFail,
    (err) =>
      err instanceof ProbeCliError &&
      err.exitCode === ProbeExitCode.ProbeNotFound &&
      /ProbeNotFound/.test(err.message)
  );
});

test("RA8CI-547: runProbeCommand captures stdout/stderr and maps exit code 3 safety fence refusal", async () => {
  const fakeSpawnOk = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => true;
    queueMicrotask(() => {
      proc.stdout.end('{"status":"OK","count":0,"probes":[]}\n');
      proc.stderr.end();
      proc.exitCode = 0;
      proc.emit("close", 0, null);
    });
    return proc;
  };
  const ok = await runProbeCommand("ra8_probe", ["list", "--json"], { spawnFn: fakeSpawnOk });
  assert.equal(ok.exitCode, 0);
  assert.equal(parseProbeListJson(ok.stdout).count, 0);

  const fakeSpawnRefused = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = () => true;
    queueMicrotask(() => {
      proc.stdout.end();
      proc.stderr.end("flash: OptionMemoryProtected\n");
      proc.exitCode = ProbeExitCode.SafetyRefused;
      proc.emit("close", ProbeExitCode.SafetyRefused, null);
    });
    return proc;
  };
  await assert.rejects(
    () => runProbeCommand("ra8_probe", ["flash", "bad.elf"], { spawnFn: fakeSpawnRefused }),
    (err) =>
      err instanceof ProbeCliError &&
      err.exitCode === ProbeExitCode.SafetyRefused &&
      /safety fence/i.test(err.reason)
  );
});

test("RA8CI-547: package.json and package.nls.json declare ra8_probe settings, trust restrictions, and commands", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const nls = JSON.parse(fs.readFileSync(path.join(root, "package.nls.json"), "utf8"));

  const restricted = pkg.capabilities.untrustedWorkspaces.restrictedConfigurations;
  assert.ok(restricted.includes("ra8.probePath"));
  assert.ok(restricted.includes("ra8.probeGdbHost"));

  const cfg = pkg.contributes.configuration.properties;
  assert.equal(cfg["ra8.probePath"].scope, "machine");
  assert.equal(cfg["ra8.probePath"].default, "ra8_probe");
  assert.equal(cfg["ra8.probeGdbHost"].default, "127.0.0.1");
  assert.equal(cfg["ra8.probeGdbPort"].default, 2331);
  assert.equal(cfg["ra8.probeSpeedKhz"].default, 1000);

  const cmdIds = pkg.contributes.commands.map((c) => c.command);
  for (const id of ["ra8.listProbes", "ra8.flashHardware", "ra8.startProbeGdb", "ra8.stopProbeGdb"]) {
    assert.ok(cmdIds.includes(id), `commands missing ${id}`);
  }

  for (const key of [
    "command.listProbes.title",
    "command.flashHardware.title",
    "command.startProbeGdb.title",
    "command.stopProbeGdb.title",
    "config.probePath.description",
    "config.probeTarget.description",
    "config.probeGdbHost.description",
    "config.probeGdbPort.description",
    "config.probeSpeedKhz.description",
  ]) {
    assert.ok(key in nls, `package.nls.json missing ${key}`);
  }
});

test("RA8CI-547: mocked vscode E2E tests for listProbes, flashHardware, startProbeGdb, stopProbeGdb, trust gating, and ENOENT", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ra8-probe-test-"));
  const elfDir = path.join(tmpDir, "zig-out", "bin");
  fs.mkdirSync(elfDir, { recursive: true });
  const elfPath = path.join(elfDir, "app.elf");
  fs.writeFileSync(elfPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

  const registeredCommands = new Map();
  const infoMessages = [];
  const warningMessages = [];
  const errorMessages = [];
  const executedCommands = [];
  const spawnedCalls = [];
  const killedSignals = [];
  let isTrusted = true;
  let quickPickChoice = undefined;
  let spawnMode = "ok";

  const mockVscode = {
    ProgressLocation: { Notification: 15 },
    DebugAdapterServer: class DebugAdapterServer {
      constructor(port, host) {
        this.port = port;
        this.host = host;
      }
    },
    l10n: {
      t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => String(args[Number(i)] ?? "")),
    },
    workspace: {
      get isTrusted() {
        return isTrusted;
      },
      workspaceFolders: [{ uri: { fsPath: tmpDir } }],
      getConfiguration: () => ({
        get: (key, def) => {
          if (key === "probeTarget") return "ra8d2";
          return def;
        },
      }),
    },
    window: {
      createOutputChannel: () => ({
        append: () => {},
        appendLine: () => {},
        show: () => {},
        dispose: () => {},
      }),
      showInformationMessage: async (msg) => {
        infoMessages.push(msg);
        return undefined;
      },
      showWarningMessage: async (msg) => {
        warningMessages.push(msg);
        return undefined;
      },
      showErrorMessage: async (msg, ...items) => {
        errorMessages.push(msg);
        return items[0];
      },
      showQuickPick: async () => quickPickChoice,
      withProgress: async (_opts, task) => task(),
    },
    commands: {
      registerCommand: (id, cb) => {
        registeredCommands.set(id, cb);
        return { dispose: () => registeredCommands.delete(id) };
      },
      executeCommand: async (cmd, ...args) => {
        executedCommands.push([cmd, ...args]);
      },
    },
    debug: {
      activeDebugSession: undefined,
      activeStackItem: undefined,
      registerDebugConfigurationProvider: () => ({ dispose: () => {} }),
      registerDebugAdapterDescriptorFactory: () => ({ dispose: () => {} }),
      registerDebugAdapterTrackerFactory: () => ({ dispose: () => {} }),
      onDidChangeActiveDebugSession: () => ({ dispose: () => {} }),
      onDidTerminateDebugSession: () => ({ dispose: () => {} }),
    },
  };

  const mockChildProcess = {
    spawn: (bin, args, opts) => {
      spawnedCalls.push({ bin, args: [...args], opts });
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = (sig) => {
        killedSignals.push(sig ?? "SIGTERM");
        proc.signalCode = sig ?? "SIGTERM";
        proc.emit("exit", null, proc.signalCode);
        proc.emit("close", null, proc.signalCode);
        return true;
      };
      queueMicrotask(() => {
        if (spawnMode === "enoent") {
          const err = new Error("spawn ra8_probe ENOENT");
          err.code = "ENOENT";
          proc.emit("error", err);
          return;
        }
        if (args[0] === "list") {
          proc.stdout.end(
            '{"status":"OK","count":1,"probes":[{"vid":"1366","pid":"1015","serial":"001086567198","transport":"jlink_ob","product":"J-Link OB","vcom_path":null}]}\n'
          );
          proc.stderr.end();
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        } else if (args[0] === "flash") {
          proc.stdout.end(
            '{"status":"OK","target":"ra8d2","format":"elf","sha256":"abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789","segments":1,"bytes":4096,"stripped_segments":0,"stripped_bytes":0,"verified":true,"reset":true,"running":true}\n'
          );
          proc.stderr.end();
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        } else if (args[0] === "gdb") {
          proc.stdout.write("gdb: listening on 127.0.0.1:2331 (target=ra8d2)\n");
        }
      });
      return proc;
    },
  };

  const origLoad = Module._load;
  const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
  for (const modName of ["extension.js", "probe-manager.js", "probe-cli.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return mockVscode;
    if (request === "node:child_process" || request === "child_process") return mockChildProcess;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const req = Module.createRequire(import.meta.url);
    const { activate, deactivate } = req("../dist/extension.js");
    const subs = [];
    activate({ subscriptions: subs });

    // 1. Untrusted workspace blocks all probe execution
    isTrusted = false;
    assert.equal(await registeredCommands.get("ra8.listProbes")(), undefined);
    assert.equal(await registeredCommands.get("ra8.flashHardware")(), undefined);
    assert.equal(await registeredCommands.get("ra8.startProbeGdb")(), undefined);
    assert.equal(spawnedCalls.length, 0);
    assert.equal(errorMessages.filter((m) => /requires a trusted workspace/.test(m)).length, 3);

    // 2. Trusted workspace: listProbes -> flashHardware -> startProbeGdb -> stopProbeGdb
    isTrusted = true;
    errorMessages.length = 0;
    const probes = await registeredCommands.get("ra8.listProbes")();
    assert.equal(probes.length, 1);
    assert.equal(probes[0].serial, "001086567198");
    assert.deepEqual(spawnedCalls[0].args, ["list", "--json"]);

    const flashReceipt = await registeredCommands.get("ra8.flashHardware")();
    assert.equal(flashReceipt.bytes, 4096);
    assert.equal(flashReceipt.verified, true);
    const flashCall = spawnedCalls.find((c) => c.args[0] === "flash");
    assert.ok(flashCall);
    assert.deepEqual(flashCall.args, [
      "flash",
      elfPath,
      "--target",
      "ra8d2",
      "--serial",
      "001086567198",
      "--speed",
      "1000",
      "--verify",
      "--reset",
      "--run",
      "--json",
    ]);

    const endpoint = await registeredCommands.get("ra8.startProbeGdb")();
    assert.deepEqual(endpoint, { host: "127.0.0.1", port: 2331, target: "ra8d2" });
    const gdbCall = spawnedCalls.find((c) => c.args[0] === "gdb");
    assert.ok(gdbCall);
    assert.deepEqual(gdbCall.args, [
      "gdb",
      "--host",
      "127.0.0.1",
      "--port",
      "2331",
      "--target",
      "ra8d2",
      "--serial",
      "001086567198",
      "--speed",
      "1000",
    ]);
    assert.ok(infoMessages.some((m) => m.includes("target extended-remote 127.0.0.1:2331")));

    // Stopping cleanly sends SIGTERM and emits zero unexpected-exit warnings
    await registeredCommands.get("ra8.stopProbeGdb")();
    assert.deepEqual(killedSignals, ["SIGTERM"]);
    assert.equal(warningMessages.length, 0);

    // 3. ENOENT surfaces Open Settings for ra8.probePath without duplicate error popups
    spawnMode = "enoent";
    errorMessages.length = 0;
    executedCommands.length = 0;
    await registeredCommands.get("ra8.listProbes")();
    assert.equal(errorMessages.length, 1);
    assert.match(errorMessages[0], /Could not find ra8_probe/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      executedCommands.some(
        (c) => c[0] === "workbench.action.openSettings" && c[1] === "ra8.probePath"
      )
    );

    for (const d of subs) d.dispose?.();
    deactivate();
  } finally {
    Module._load = origLoad;
    for (const modName of ["extension.js", "probe-manager.js", "probe-cli.js"]) {
      delete Module._cache[path.join(distDir, modName)];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
