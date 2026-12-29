import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import dapCapsMod from "../dist/dap-capabilities.js";
import dapLaunch from "../dist/dap-launch.js";

const { DapCapabilityStore } = dapCapsMod;
const { buildDapArgs, buildStepBackArgs, normalizeGranularity } = dapLaunch;

test("buildDapArgs formats --part, --history, --cpu1, --board-profile, and PORT", () => {
  assert.deepEqual(buildDapArgs({}), ["dap", "4711"]);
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
  assert.deepEqual(buildDapArgs({ part: "  ", cpu1: "", boardProfile: "  " }), ["dap", "4711"]);

  assert.throws(() => buildDapArgs({ history: -1 }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ history: 1.5 }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ history: "64" }), /Invalid DAP history/);
  assert.throws(() => buildDapArgs({ port: 0 }), /Invalid DAP port/);
  assert.throws(() => buildDapArgs({ port: 70000 }), /Invalid DAP port/);
  assert.throws(() => buildDapArgs({ cpu1: 123 }), /Invalid DAP cpu1/);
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

  // Initial capabilities before launch opens image (supportsStepBack omitted).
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

  // Post-launch capabilities event after `ra8_emulator dap --history 64` opens target.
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

  // Session without --history receives supportsStepBack: false post-launch.
  store.observeAdapterMessage("s2", {
    seq: 1,
    type: "event",
    event: "capabilities",
    body: { capabilities: { supportsStepBack: false, supportsRestartRequest: false } },
  });
  assert.equal(store.supportsStepBack("s2"), false);
  assert.equal(store.get("s2")?.supportsStepBack, false);

  // Unrelated DAP messages are ignored.
  assert.equal(
    store.observeAdapterMessage("s1", { type: "event", event: "output", body: { output: "hello" } }),
    null
  );

  store.delete("s1");
  assert.equal(store.get("s1"), undefined);
  assert.equal(store.supportsStepBack("s1"), false);
});

test("package.json schema declares new DAP launch/attach options, breakpoints, and commands", () => {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  const bpLangs = pkg.contributes.breakpoints.map((b) => b.language);
  assert.deepEqual(bpLangs, ["zig", "c", "cpp"]);

  const dbg = pkg.contributes.debuggers[0];
  assert.equal(dbg.type, "ra8");
  const launchProps = dbg.configurationAttributes.launch.properties;
  for (const key of ["program", "part", "history", "cpu1", "boardProfile", "port", "stopOnEntry", "emulatorPath"]) {
    assert.ok(key in launchProps, `launch.properties missing ${key}`);
  }
  assert.equal(launchProps.history.type, "integer");
  assert.equal(launchProps.history.minimum, 0);

  const attachProps = dbg.configurationAttributes.attach.properties;
  for (const key of ["host", "port", "stopOnEntry"]) {
    assert.ok(key in attachProps, `attach.properties missing ${key}`);
  }

  const commandIds = pkg.contributes.commands.map((c) => c.command);
  assert.ok(commandIds.includes("ra8.stepBack"));
  assert.ok(commandIds.includes("ra8.stepBackInstruction"));
  assert.ok(commandIds.includes("ra8.reverseContinue"));
  assert.ok(commandIds.includes("ra8.openBoard"));
  assert.ok(commandIds.includes("ra8.openUart"));

  const menuEntries = pkg.contributes.menus["debug/callstack/context"];
  assert.ok(menuEntries.some((m) => m.command === "ra8.stepBack" && m.when.includes("ra8.supportsStepBack")));
});
