import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import dapCapsMod from "../dist/dap-capabilities.js";
import dapLaunch from "../dist/dap-launch.js";

const { DapCapabilityStore } = dapCapsMod;
const {
  buildDapArgs,
  buildStepBackArgs,
  normalizeGranularity,
  parseDapListeningPort,
  terminateProcess,
  validateAttachConfig,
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
