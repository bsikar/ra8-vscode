import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import dapCapsMod from "../dist/dap-capabilities.js";
import dapLaunch from "../dist/dap-launch.js";

const {
  DAP_CAPABILITY_KEYS,
  DapCapabilityStore,
  parseUnsupportedGranularityResponse,
} = dapCapsMod;
const {
  DapLaunchError,
  buildDapArgs,
  buildStepBackArgs,
  classifyDapExit,
  getExtendedDapFlags,
  isLegacyDapUsage,
  normalizeGranularity,
  parseDapListeningPort,
  stripHistoryDapArg,
  terminateProcess,
  validateAttachConfig,
  waitForDapEndpoint,
  waitForDapReady,
} = dapLaunch;

test("buildDapArgs formats --part, --history, --cpu1, --board-profile, and PORT (default 0)", () => {
  assert.deepEqual(buildDapArgs({}), ["dap", "0"]);
  assert.deepEqual(buildDapArgs({ part: "ra8d2", history: 0, port: 4711 }), [
    "dap",
    "--part",
    "ra8d2",
    "4711",
  ]);
  assert.deepEqual(
    buildDapArgs({
      part: "ra8d2",
      history: 64,
      cpu1: "zig-out/bin/cpu1.elf",
      boardProfile: "boards/ek-ra8d2.prof",
      port: 4722,
    }),
    [
      "dap",
      "--part",
      "ra8d2",
      "--history",
      "64",
      "--cpu1",
      "zig-out/bin/cpu1.elf",
      "--board-profile",
      "boards/ek-ra8d2.prof",
      "4722",
    ]
  );
  assert.deepEqual(buildDapArgs({ part: "  ", cpu1: "", boardProfile: "  " }), ["dap", "0"]);

  assert.throws(() => buildDapArgs({ history: -1 }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ history: 1.5 }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ history: "64" }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ port: -1 }), /Invalid DAP launch port/);
  assert.throws(() => buildDapArgs({ port: 70000 }), /Invalid DAP launch port/);
  assert.throws(() => buildDapArgs({ part: "--evil" }), /Invalid DAP part/);
  assert.throws(() => buildDapArgs({ part: "ra8d2 --foo" }), /Invalid DAP part/);
  assert.throws(() => buildDapArgs({ cpu1: 123 }), /Invalid DAP cpu1/);
});

test("validateAttachConfig validates host and port", () => {
  assert.deepEqual(validateAttachConfig({}), { host: "127.0.0.1", port: 4711 });
  assert.deepEqual(validateAttachConfig({ host: "::1", port: 14711 }), { host: "::1", port: 14711 });
  assert.throws(() => validateAttachConfig({ port: 0 }), /Invalid DAP attach port/);
  assert.throws(() => validateAttachConfig({ port: 70000 }), /Invalid DAP attach port/);
  assert.throws(() => validateAttachConfig({ host: "bad host" }), /Invalid DAP attach host/);
  assert.throws(() => validateAttachConfig({ host: "" }), /Invalid DAP attach host/);
});

test("waitForDapReady buffers fragmented stderr lines until newline and never truncates port", async () => {
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:14711"), 14711);
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:14711 extra"), 14711);
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:0"), null);
  assert.equal(parseDapListeningPort("dap: listening on tcp:127.0.0.1:14abc"), null);

  const fakeProc = new EventEmitter();
  fakeProc.stderr = new PassThrough();
  const ready = waitForDapReady(fakeProc, 0, 1000);
  // Split right inside the port digits — must NOT resolve port 14!
  fakeProc.stderr.write("dap: listening on tcp:127.0.0.1:14");
  await new Promise((resolve) => setTimeout(resolve, 25));
  fakeProc.stderr.write("711\n");
  assert.equal(await ready, 14711);

  // Ephemeral port 0 must not fall back to 0 when line has no valid bound port.
  const badProc = new EventEmitter();
  badProc.stderr = new PassThrough();
  const badReady = waitForDapReady(badProc, 0, 80);
  badProc.stderr.write("dap: listening on tcp:127.0.0.1:0\n");
  await assert.rejects(() => badReady, /Timed out/);
});

test("terminateProcess sends SIGTERM then escalates to SIGKILL if child ignores SIGTERM", async () => {
  const signals = [];
  const stubborn = new EventEmitter();
  stubborn.exitCode = null;
  stubborn.signalCode = null;
  stubborn.kill = (sig) => {
    signals.push(sig);
    return true;
  };
  terminateProcess(stubborn, 25);
  assert.deepEqual(signals, ["SIGTERM"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);

  // Clean exit cancels SIGKILL escalation.
  const politeSignals = [];
  const polite = new EventEmitter();
  polite.exitCode = null;
  polite.signalCode = null;
  polite.kill = (sig) => {
    politeSignals.push(sig);
    polite.exitCode = 0;
    polite.emit("exit", 0, null);
    return true;
  };
  terminateProcess(polite, 25);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(politeSignals, ["SIGTERM"]);
});

test("buildStepBackArgs defaults to statement stepping without forced instruction granularity", () => {
  const defaultArgs = buildStepBackArgs(1);
  assert.deepEqual(defaultArgs, { threadId: 1 });
  assert.equal("granularity" in defaultArgs, false);

  assert.deepEqual(buildStepBackArgs(2, "instruction"), {
    threadId: 2,
    granularity: "instruction",
  });
  assert.deepEqual(buildStepBackArgs(1, "statement"), {
    threadId: 1,
    granularity: "statement",
  });
  // VS Code context menu invocations pass a tree-item object; never leak it as granularity.
  assert.deepEqual(buildStepBackArgs(1, { sessionId: "s1", threadId: 1 }), { threadId: 1 });
  assert.equal(normalizeGranularity("line"), "line");
  assert.equal(normalizeGranularity("bogus"), undefined);
});

test("DapCapabilityStore merges initialize response and post-launch reverse capabilities events", () => {
  const store = new DapCapabilityStore();
  assert.equal(store.supportsStepBack("s1"), false);

  const initCaps = store.observeAdapterMessage("s1", {
    seq: 1,
    type: "response",
    request_seq: 1,
    success: true,
    command: "initialize",
    body: {
      supportsConfigurationDoneRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      supportsDisassembleRequest: true,
      supportsEvaluateForHovers: true,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: true,
      supportsDataBreakpoints: true,
      supportsSetVariable: true,
    },
  });
  assert.ok(initCaps);
  assert.equal(initCaps.supportsDisassembleRequest, true);
  assert.equal(initCaps.supportsReadMemoryRequest, true);
  assert.equal(initCaps.supportsWriteMemoryRequest, true);
  assert.equal(initCaps.supportsDataBreakpoints, true);
  assert.equal(initCaps.supportsEvaluateForHovers, true);
  assert.equal(store.supportsStepBack("s1"), false);

  const postLaunch = store.observeAdapterMessage("s1", {
    seq: 2,
    type: "event",
    event: "capabilities",
    body: {
      capabilities: {
        supportsStepBack: true,
        supportsRestartRequest: true,
      },
    },
  });
  assert.ok(postLaunch);
  assert.equal(store.supportsStepBack("s1"), true);
  assert.equal(store.get("s1")?.supportsRestartRequest, true);
  assert.equal(store.get("s1")?.supportsDisassembleRequest, true);

  store.observeAdapterMessage("s2", {
    seq: 1,
    type: "event",
    event: "capabilities",
    body: { capabilities: { supportsStepBack: false, supportsRestartRequest: false } },
  });
  assert.equal(store.supportsStepBack("s2"), false);
  assert.equal(store.get("s2")?.supportsStepBack, false);

  assert.equal(
    store.observeAdapterMessage("s1", { type: "event", event: "output", body: { output: "hello" } }),
    null
  );

  store.delete("s1");
  assert.equal(store.get("s1"), undefined);
  assert.equal(store.supportsStepBack("s1"), false);
});

test("package.json schema declares trust capabilities, DAP options, menus, and Web Workbench", () => {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, "limited");
  assert.ok(pkg.capabilities.untrustedWorkspaces.restrictedConfigurations.includes("ra8.emulatorPath"));
  assert.equal(pkg.contributes.configuration.properties["ra8.emulatorPath"].scope, "machine");
  assert.equal(pkg.scripts["vscode:prepublish"], "npm run clean && tsc -p tsconfig.json --sourceMap false");

  const bpLangs = pkg.contributes.breakpoints.map((b) => b.language);
  assert.deepEqual(bpLangs, ["zig", "c", "cpp", "arm", "asm", "assembly", "gas", "rust"]);

  const dbg = pkg.contributes.debuggers[0];
  assert.equal(dbg.type, "ra8");
  const launchProps = dbg.configurationAttributes.launch.properties;
  for (const key of [
    "program",
    "part",
    "history",
    "cpu1",
    "boardProfile",
    "cwd",
    "port",
    "stopOnEntry",
    "emulatorPath",
  ]) {
    assert.ok(key in launchProps, `launch.properties missing ${key}`);
  }
  assert.equal(launchProps.port.default, 0);
  assert.equal(launchProps.history.type, "integer");
  assert.equal(launchProps.history.minimum, 0);

  const attachProps = dbg.configurationAttributes.attach.properties;
  for (const key of ["host", "port", "stopOnEntry"]) {
    assert.ok(key in attachProps, `attach.properties missing ${key}`);
  }
  assert.equal(attachProps.port.default, 4711);

  const commandIds = pkg.contributes.commands.map((c) => c.command);
  for (const id of [
    "ra8.openBoard",
    "ra8.openUart",
    "ra8.openWebWorkbench",
    "ra8.stepBack",
    "ra8.stepBackInstruction",
    "ra8.reverseContinue",
  ]) {
    assert.ok(commandIds.includes(id), `commands missing ${id}`);
  }

  assert.ok(
    pkg.contributes.menus["debug/toolBar"].some(
      (m) => m.command === "ra8.openBoard" && m.when.includes("debugType == 'ra8'")
    )
  );
  assert.ok(
    pkg.contributes.menus["debug/toolBar"].some(
      (m) => m.command === "ra8.openUart" && m.when.includes("debugType == 'ra8'")
    )
  );
  assert.equal(
    pkg.contributes.menus["debug/toolBar"].some((m) => m.command === "ra8.stepBack"),
    false,
    "debug/toolBar must not duplicate VS Code native Step Back button"
  );
  assert.ok(
    pkg.contributes.menus["debug/callstack/context"].some(
      (m) => m.command === "ra8.stepBack" && m.when.includes("ra8.supportsStepBack")
    )
  );

  const cfgProps = pkg.contributes.configuration.properties;
  assert.equal(cfgProps["ra8.webUrl"].default, "http://127.0.0.1:8080");
  assert.deepEqual(cfgProps["ra8.webOpenMode"].enum, ["external", "webview"]);
});

test("RA8CI-495: buildDapArgs aligns with full CLI grammar including optional [IMAGE] and flag helpers", () => {
  assert.deepEqual(
    buildDapArgs({
      part: "ra8p1",
      history: 32,
      cpu1: "zig-out/bin/cpu1.elf",
      boardProfile: "boards/ra8p1.prof",
      port: 4711,
      image: "zig-out/bin/cpu0.elf",
    }),
    [
      "dap",
      "--part",
      "ra8p1",
      "--history",
      "32",
      "--cpu1",
      "zig-out/bin/cpu1.elf",
      "--board-profile",
      "boards/ra8p1.prof",
      "4711",
      "zig-out/bin/cpu0.elf",
    ]
  );
  assert.throws(() => buildDapArgs({ image: "--bad" }), /must not start with '-'/);

  const fullArgs = [
    "dap",
    "--part",
    "ra8d2",
    "--history",
    "64",
    "--cpu1",
    "cpu1.elf",
    "--board-profile",
    "board.prof",
    "0",
  ];
  assert.deepEqual(getExtendedDapFlags(fullArgs), ["--history", "--cpu1", "--board-profile"]);
  assert.deepEqual(stripHistoryDapArg(fullArgs), [
    "dap",
    "--part",
    "ra8d2",
    "--cpu1",
    "cpu1.elf",
    "--board-profile",
    "board.prof",
    "0",
  ]);
  assert.deepEqual(stripHistoryDapArg(["dap", "--part", "ra8d2", "0"]), [
    "dap",
    "--part",
    "ra8d2",
    "0",
  ]);
});

test("RA8CI-495: classifyDapExit and waitForDapEndpoint diagnose legacy ra8_emulator CLI usage errors", async () => {
  const legacyUsage = "usage: ra8_emulator dap [--part NAME] PORT [IMAGE]";
  const modernUsage =
    "usage: ra8_emulator dap [--part NAME] [--history N] [--cpu1 IMAGE] [--board-profile PATH] PORT [IMAGE]";

  assert.equal(isLegacyDapUsage(legacyUsage), true);
  assert.equal(isLegacyDapUsage(modernUsage), false);
  assert.equal(isLegacyDapUsage("error: file not found"), false);

  const historyOnly = classifyDapExit(legacyUsage, ["dap", "--part", "ra8d2", "--history", "64", "0"]);
  assert.equal(historyOnly.kind, "legacy-unsupported-flags");
  assert.deepEqual(historyOnly.unsupportedFlags, ["--history"]);
  assert.equal(historyOnly.canRetryWithoutHistory, true);
  assert.match(historyOnly.hint ?? "", /--history/);

  const withCpu1 = classifyDapExit(legacyUsage, [
    "dap",
    "--part",
    "ra8d2",
    "--history",
    "64",
    "--cpu1",
    "cpu1.elf",
    "0",
  ]);
  assert.equal(withCpu1.kind, "legacy-unsupported-flags");
  assert.deepEqual(withCpu1.unsupportedFlags, ["--history", "--cpu1"]);
  assert.equal(withCpu1.canRetryWithoutHistory, false);
  assert.match(withCpu1.hint ?? "", /--cpu1/);

  const modernCpu1Err = classifyDapExit(modernUsage, [
    "dap",
    "--part",
    "ra8e1",
    "--cpu1",
    "cpu1.elf",
    "0",
  ]);
  assert.equal(modernCpu1Err.kind, "usage-error");
  assert.equal(modernCpu1Err.canRetryWithoutHistory, false);
  assert.match(modernCpu1Err.hint ?? "", /dual-core/);

  // waitForDapEndpoint rejects with typed DapLaunchError carrying structured classification.
  const proc = new EventEmitter();
  proc.stderr = new PassThrough();
  const wait = waitForDapEndpoint(proc, 0, 1000, {
    args: ["dap", "--part", "ra8d2", "--history", "64", "0"],
  });
  proc.stderr.write(`${legacyUsage}\n`);
  proc.emit("exit", 1, null);
  await assert.rejects(
    () => wait,
    (err) =>
      err instanceof DapLaunchError &&
      err.kind === "legacy-unsupported-flags" &&
      err.canRetryWithoutHistory === true &&
      err.exitCode === 1 &&
      /does not support --history/.test(err.message)
  );
});

test("RA8CI-495: stepping granularity contract and DapCapabilityStore negotiation across PR #2432 and legacy dev", () => {
  // instructionOnly option forces "instruction" granularity on legacy servers.
  assert.deepEqual(buildStepBackArgs(1, undefined, { instructionOnly: true }), {
    threadId: 1,
    granularity: "instruction",
  });
  assert.deepEqual(buildStepBackArgs(1, "statement", { instructionOnly: true }), {
    threadId: 1,
    granularity: "instruction",
  });
  assert.deepEqual(buildStepBackArgs(1, "line", { instructionOnly: false }), {
    threadId: 1,
    granularity: "line",
  });

  // parseUnsupportedGranularityResponse detects forward & reverse granularity errors only.
  assert.deepEqual(
    parseUnsupportedGranularityResponse({
      type: "response",
      command: "next",
      success: false,
      message: "UnsupportedGranularity",
    }),
    { command: "next" }
  );
  assert.deepEqual(
    parseUnsupportedGranularityResponse({
      type: "response",
      command: "stepBack",
      success: false,
      message: "error.UnsupportedGranularity",
    }),
    { command: "stepBack" }
  );
  assert.equal(
    parseUnsupportedGranularityResponse({
      type: "response",
      command: "next",
      success: true,
    }),
    null
  );
  assert.equal(
    parseUnsupportedGranularityResponse({
      type: "response",
      command: "evaluate",
      success: false,
      message: "UnsupportedGranularity",
    }),
    null
  );

  // Exact 11-capability contract matching ra8-emulator PR #2432.
  assert.deepEqual([...DAP_CAPABILITY_KEYS], [
    "supportsConfigurationDoneRequest",
    "supportsInstructionBreakpoints",
    "supportsSteppingGranularity",
    "supportsDisassembleRequest",
    "supportsEvaluateForHovers",
    "supportsReadMemoryRequest",
    "supportsWriteMemoryRequest",
    "supportsDataBreakpoints",
    "supportsSetVariable",
    "supportsStepBack",
    "supportsRestartRequest",
  ]);

  const store = new DapCapabilityStore();

  // 1) PR #2432 launch with --history 64: initialize omits supportsStepBack/supportsRestartRequest,
  //    then post-launch capabilities event enables both BEFORE initialized event.
  store.observeAdapterMessage("modern", {
    type: "response",
    command: "initialize",
    success: true,
    body: {
      supportsConfigurationDoneRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      supportsDisassembleRequest: true,
      supportsEvaluateForHovers: true,
      supportsReadMemoryRequest: true,
      supportsWriteMemoryRequest: true,
      supportsDataBreakpoints: true,
      supportsSetVariable: true,
      exceptionBreakpointFilters: [],
    },
  });
  assert.equal(store.supportsExtendedCapabilities("modern"), true);
  assert.equal(store.supportsStepBack("modern"), false);
  store.observeAdapterMessage("modern", {
    type: "event",
    event: "capabilities",
    body: { capabilities: { supportsStepBack: true, supportsRestartRequest: true } },
  });
  assert.equal(store.observeAdapterMessage("modern", { type: "event", event: "initialized" }), null);
  assert.equal(store.isInitialized("modern"), true);
  assert.equal(store.supportsStepBack("modern"), true);
  assert.equal(store.supportsRestartRequest("modern"), true);

  // 2) Legacy origin/dev launch: only 3 capabilities in initialize, NO capabilities event before initialized.
  store.observeAdapterMessage("legacy-launch", {
    type: "response",
    command: "initialize",
    success: true,
    body: {
      supportsConfigurationDoneRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      exceptionBreakpointFilters: [],
    },
  });
  assert.equal(store.supportsExtendedCapabilities("legacy-launch"), false);
  assert.equal(store.get("legacy-launch")?.supportsStepBack, undefined);
  const finalized = store.observeAdapterMessage("legacy-launch", {
    type: "event",
    event: "initialized",
  });
  assert.ok(finalized);
  assert.equal(finalized.supportsStepBack, false);
  assert.equal(finalized.supportsRestartRequest, false);
  assert.equal(store.supportsStepBack("legacy-launch"), false);
  assert.equal(store.isInitialized("legacy-launch"), true);

  // 3) Legacy origin/dev attach with preloaded history: initialize already sets supportsStepBack=true.
  store.observeAdapterMessage("legacy-attach", {
    type: "response",
    command: "initialize",
    success: true,
    body: {
      supportsConfigurationDoneRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      supportsStepBack: true,
      supportsRestartRequest: true,
    },
  });
  assert.equal(store.observeAdapterMessage("legacy-attach", { type: "event", event: "initialized" }), null);
  assert.equal(store.supportsStepBack("legacy-attach"), true);
  assert.equal(store.supportsExtendedCapabilities("legacy-attach"), false);

  // Observing UnsupportedGranularity flags session as instruction-only and clears on delete.
  assert.equal(store.isInstructionOnlyStepping("legacy-attach"), false);
  store.observeAdapterMessage("legacy-attach", {
    type: "response",
    command: "next",
    success: false,
    message: "UnsupportedGranularity",
  });
  assert.equal(store.isInstructionOnlyStepping("legacy-attach"), true);
  store.delete("legacy-attach");
  assert.equal(store.isInstructionOnlyStepping("legacy-attach"), false);
  assert.equal(store.isInitialized("legacy-attach"), false);
});

test("RA8CI-495: mocked vscode E2E contract tests for legacy --history retry, --cpu1 rejection, and stepBack granularity recovery", async () => {
  const registeredCommands = new Map();
  let adapterFactory = null;
  let trackerFactory = null;
  const warnings = [];
  const errors = [];
  const contexts = [];
  const spawnedCalls = [];

  const mockVscode = {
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
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: os.tmpdir() } }],
      getConfiguration: () => ({ get: (_k, def) => def }),
    },
    window: {
      createOutputChannel: () => ({
        append: () => {},
        appendLine: () => {},
        show: () => {},
        dispose: () => {},
      }),
      showWarningMessage: async (msg) => {
        warnings.push(msg);
        return undefined;
      },
      showErrorMessage: async (msg) => {
        errors.push(msg);
        return undefined;
      },
    },
    commands: {
      registerCommand: (id, cb) => {
        registeredCommands.set(id, cb);
        return { dispose: () => registeredCommands.delete(id) };
      },
      executeCommand: async (cmd, key, val) => {
        if (cmd === "setContext") contexts.push([key, val]);
      },
    },
    debug: {
      activeDebugSession: undefined,
      activeStackItem: undefined,
      registerDebugConfigurationProvider: () => ({ dispose: () => {} }),
      registerDebugAdapterDescriptorFactory: (_t, f) => {
        adapterFactory = f;
        return { dispose: () => {} };
      },
      registerDebugAdapterTrackerFactory: (_t, f) => {
        trackerFactory = f;
        return { dispose: () => {} };
      },
      onDidChangeActiveDebugSession: () => ({ dispose: () => {} }),
      onDidTerminateDebugSession: () => ({ dispose: () => {} }),
    },
  };

  let spawnResponder = null;
  const mockChildProcess = {
    spawn: (bin, args, opts) => {
      spawnedCalls.push({ bin, args: [...args], opts });
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = (sig) => {
        proc.signalCode = sig ?? "SIGTERM";
        proc.emit("exit", null, proc.signalCode);
        return true;
      };
      queueMicrotask(() => spawnResponder(proc, args));
      return proc;
    },
  };

  const origLoad = Module._load;
  const extModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/extension.js");
  delete Module._cache[extModulePath];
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

    // Case 1: Legacy ra8_emulator rejects --history 64 -> factory warns & retries without --history.
    spawnResponder = (proc, args) => {
      if (args.includes("--history") || args.includes("--cpu1") || args.includes("--board-profile")) {
        proc.stderr.write("usage: ra8_emulator dap [--part NAME] PORT [IMAGE]\n");
        proc.exitCode = 1;
        proc.emit("exit", 1, null);
      } else {
        proc.stderr.write("dap: listening on tcp:127.0.0.1:41234\n");
      }
    };

    const desc = await adapterFactory.createDebugAdapterDescriptor({
      id: "sess-history-retry",
      type: "ra8",
      configuration: {
        type: "ra8",
        request: "launch",
        part: "ra8d2",
        history: 64,
        port: 0,
      },
    });
    assert.equal(desc.host, "127.0.0.1");
    assert.equal(desc.port, 41234);
    assert.equal(spawnedCalls.length, 2);
    assert.deepEqual(spawnedCalls[0].args, ["dap", "--part", "ra8d2", "--history", "64", "0"]);
    assert.deepEqual(spawnedCalls[1].args, ["dap", "--part", "ra8d2", "0"]);
    assert.equal(
      warnings.some((w) => /does not support --history/.test(w)),
      true
    );
    assert.equal(
      warnings.some((w) => /exited unexpectedly/.test(w)),
      false,
      "startup retry must not emit spurious unexpected-exit warning"
    );
    adapterFactory.cleanupSession("sess-history-retry");

    // Case 2: Legacy ra8_emulator rejects --cpu1 -> MUST NOT silently drop --cpu1; throws clear DapLaunchError.
    spawnedCalls.length = 0;
    await assert.rejects(
      () =>
        adapterFactory.createDebugAdapterDescriptor({
          id: "sess-cpu1-fail",
          type: "ra8",
          configuration: {
            type: "ra8",
            request: "launch",
            part: "ra8d2",
            cpu1: "cpu1.elf",
            port: 0,
          },
        }),
      (err) =>
        err instanceof DapLaunchError &&
        err.kind === "legacy-unsupported-flags" &&
        err.canRetryWithoutHistory === false &&
        /does not support --cpu1/.test(err.message)
    );
    assert.equal(spawnedCalls.length, 1);

    // Case 3: ra8.stepBack against a legacy server rejecting omitted granularity automatically
    //         retries with granularity="instruction" and caches instruction-only mode for next call.
    warnings.length = 0;
    errors.length = 0;
    const stepRequests = [];
    const legacySession = {
      id: "sess-legacy-step",
      type: "ra8",
      customRequest: async (command, args) => {
        stepRequests.push({ command, args });
        if (command === "stepBack" && args.granularity !== "instruction") {
          throw new Error("UnsupportedGranularity");
        }
        return {};
      },
    };
    const tracker = trackerFactory.createDebugAdapterTracker(legacySession);
    mockVscode.debug.activeDebugSession = legacySession;
    tracker.onDidSendMessage({
      type: "response",
      command: "initialize",
      success: true,
      body: {
        supportsConfigurationDoneRequest: true,
        supportsInstructionBreakpoints: true,
        supportsSteppingGranularity: true,
        supportsStepBack: true,
        supportsRestartRequest: true,
      },
    });
    tracker.onDidSendMessage({ type: "event", event: "initialized" });
    assert.deepEqual(contexts[contexts.length - 1], ["ra8.supportsStepBack", true]);

    await registeredCommands.get("ra8.stepBack")();
    await registeredCommands.get("ra8.stepBack")();
    assert.deepEqual(stepRequests, [
      { command: "stepBack", args: { threadId: 1 } },
      { command: "stepBack", args: { threadId: 1, granularity: "instruction" } },
      { command: "stepBack", args: { threadId: 1, granularity: "instruction" } },
    ]);
    assert.equal(warnings.filter((w) => /instruction-level stepping/.test(w)).length, 1);
    assert.equal(errors.length, 0);

    // Case 4: Forward step UnsupportedGranularity on another session triggers one-time warning.
    warnings.length = 0;
    const fwdSession = { id: "sess-fwd-legacy", type: "ra8", customRequest: async () => ({}) };
    const fwdTracker = trackerFactory.createDebugAdapterTracker(fwdSession);
    fwdTracker.onDidSendMessage({
      type: "response",
      command: "next",
      success: false,
      message: "UnsupportedGranularity",
    });
    fwdTracker.onDidSendMessage({
      type: "response",
      command: "stepIn",
      success: false,
      message: "UnsupportedGranularity",
    });
    assert.equal(warnings.filter((w) => /received UnsupportedGranularity on next/.test(w)).length, 1);

    tracker.onWillStopSession();
    fwdTracker.onWillStopSession();
    for (const d of subs) d.dispose?.();
    deactivate();
  } finally {
    Module._load = origLoad;
    delete Module._cache[extModulePath];
  }
});
