import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Module from "node:module";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

test("RA8EMU-1770: BoardPanel message handlers, reconnect state machine, LCD/LED/snapshot, and save/export", async () => {
  const origLoad = Module._load;
  const posted = [];
  const writtenFiles = [];
  const infoMsgs = [];
  let onWebviewMsg = null;
  let onPanelDispose = null;

  class FakeRpcClient extends EventEmitter {
    constructor() {
      super();
      this.connected = true;
      this.isObserver = false;
      this.calls = [];
    }
    async subscribe(core, topic, fps) {
      this.calls.push(["subscribe", core, topic, fps]);
    }
    async getBoardParts() {
      this.calls.push(["getBoardParts"]);
      return {
        panelWidth: 2,
        panelHeight: 2,
        ledNames: ["LED1"],
        ledColors: [0xf800],
        switchNames: ["SW1"],
      };
    }
    async now(core) {
      this.calls.push(["now", core]);
      return 2_500_000n;
    }
    async getColorDisplaySnapshot(fmt) {
      this.calls.push(["getColorDisplaySnapshot", fmt]);
      return {
        format: 1, // RGBA8888
        width: 2,
        height: 2,
        virtualNs: 3_000_000n,
        bytes: new Uint8Array(16).fill(0xff),
      };
    }
    async getDisplaySnapshot(fmt) {
      this.calls.push(["getDisplaySnapshot", fmt]);
      return { format: 0, width: 2, height: 2, virtualNs: 3_000_000n, bytes: new Uint8Array([0x89, 0x50]) };
    }
    async getLabLogicSnapshot(opts) {
      this.calls.push(["getLabLogicSnapshot", opts]);
      return { returnedEvents: 4, data: new Uint8Array([65, 66]) };
    }
    async pollLabAudio() {
      this.calls.push(["pollLabAudio"]);
      return null;
    }
    async run() {
      this.calls.push(["run"]);
    }
    async pause() {
      this.calls.push(["pause"]);
    }
    async reset() {
      this.calls.push(["reset"]);
    }
    async seek(target) {
      this.calls.push(["seek", target]);
    }
    async sendInput(input) {
      this.calls.push(["sendInput", input]);
    }
  }

  const fakeRpc = new FakeRpcClient();
  const fakePool = {
    acquire: () => fakeRpc,
    release: () => {},
    ensureConnected: async () => null,
    disposeAll: () => {},
  };

  const vscodeMock = {
    ViewColumn: { Beside: 2 },
    Uri: {
      file: (p) => ({ fsPath: p }),
      joinPath: (base, name) => ({ fsPath: path.join(base.fsPath, name) }),
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: "/ws" } }],
      fs: {
        writeFile: async (uri, bytes) => {
          writtenFiles.push({ path: uri.fsPath, len: bytes.length });
        },
      },
    },
    window: {
      createWebviewPanel: () => ({
        webview: {
          html: "",
          postMessage: async (m) => {
            posted.push(m);
            return true;
          },
          onDidReceiveMessage: (fn) => {
            onWebviewMsg = fn;
            return { dispose: () => {} };
          },
        },
        reveal: () => {},
        onDidDispose: (fn) => {
          onPanelDispose = fn;
          return { dispose: () => {} };
        },
        dispose: () => {
          onPanelDispose?.();
        },
      }),
      showSaveDialog: async (opts) => opts.defaultUri,
      showInformationMessage: (m) => {
        infoMsgs.push(m);
        return Promise.resolve(undefined);
      },
    },
    l10n: { t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => args[Number(i)] ?? "") },
  };

  delete Module._cache[path.join(distDir, "board-panel.js")];
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    if (request === "./rpc-client") {
      return {
        sharedRpcPool: fakePool,
        AuthRequiredError: class extends Error {},
        RpcError: class extends Error {
          constructor(code, msg) {
            super(msg);
            this.code = code;
          }
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { BoardPanel, formatVirtualTime } = Module._load(
      path.join(distDir, "board-panel.js"),
      null,
      false
    );

    assert.equal(formatVirtualTime(500n), "500 ns");
    assert.equal(formatVirtualTime(2500n), "2.5 us");
    assert.equal(formatVirtualTime(2_500_000n), "2.50 ms");
    assert.equal(formatVirtualTime(2_500_000_000n), "2.500 s");

    BoardPanel.open("ws://127.0.0.1:4567");
    await new Promise((r) => setTimeout(r, 30));

    // Bootstrap posted parts, connectionState, status, and RGBA8888 snapshot
    assert.ok(posted.some((m) => m.type === "parts" && m.parts.panelWidth === 2));
    assert.ok(posted.some((m) => m.type === "connectionState" && m.connected === true));
    assert.ok(posted.some((m) => m.type === "snapshot" && m.format === "rgba8888"));

    // Exercise webview message handlers
    await onWebviewMsg({ type: "pause" });
    await onWebviewMsg({ type: "tap", x: 1, y: 1 });
    await onWebviewMsg({ type: "button", index: 0, durationMs: 50 });
    await onWebviewMsg({ type: "run" });
    await onWebviewMsg({ type: "reset" });
    await onWebviewMsg({ type: "seek", target: "0" });
    await onWebviewMsg({ type: "savePng" });
    await onWebviewMsg({ type: "exportVcd" });
    await onWebviewMsg({ type: "audioToggle", enabled: true });
    await onWebviewMsg({ type: "audioToggle", enabled: false });

    assert.ok(fakeRpc.calls.some((c) => c[0] === "pause"));
    assert.ok(fakeRpc.calls.some((c) => c[0] === "run"));
    assert.ok(fakeRpc.calls.some((c) => c[0] === "reset"));
    assert.ok(fakeRpc.calls.some((c) => c[0] === "seek" && c[1] === "0"));
    assert.equal(fakeRpc.calls.filter((c) => c[0] === "sendInput").length, 2);
    assert.equal(writtenFiles.length, 2);
    assert.ok(posted.some((m) => m.type === "status" && m.text.includes("queued while paused")));

    // Exercise LED event & reconnect state machine + cancelReconnect
    const { EventKind } = Module._load(path.join(distDir, "wire.js"), null, false);
    fakeRpc.emit("session", { kind: EventKind.LedChanged, address: 0x0001_0000 });
    assert.ok(posted.some((m) => m.type === "led"));

    fakeRpc.connected = false;
    fakeRpc.emit("close", 1006, "dropped");
    assert.ok(posted.some((m) => m.type === "reconnecting" && m.active === true));
    await onWebviewMsg({ type: "cancelReconnect" });
    assert.ok(posted.some((m) => m.type === "reconnecting" && m.active === false));

    BoardPanel.disposeCurrent();
  } finally {
    Module._load = origLoad;
    delete Module._cache[path.join(distDir, "board-panel.js")];
  }
});

test("RA8EMU-1770: extension.ts wires probe commands, RTT/VCOM terminals, SVD view, and ra8-probe debugger", async () => {
  const origLoad = Module._load;
  const commands = new Map();
  const debugProviders = new Map();
  const debugFactories = new Map();
  const terminals = [];
  const infoMsgs = [];

  class FakeEmitter {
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
  }

  const vscodeMock = {
    EventEmitter: FakeEmitter,
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
      getConfiguration: () => ({ get: (_k, d) => d }),
    },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, append: () => {}, show: () => {}, dispose: () => {} }),
      registerTreeDataProvider: () => ({ dispose: () => {} }),
      createTerminal: (opts) => {
        const t = { name: opts.name, pty: opts.pty, shown: false, disposed: false, show() { this.shown = true; }, dispose() { this.disposed = true; } };
        terminals.push(t);
        return t;
      },
      showErrorMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
      showInformationMessage: (m) => {
        infoMsgs.push(m);
        return Promise.resolve(undefined);
      },
      showQuickPick: (items) => Promise.resolve(items[0]),
    },
    debug: {
      activeDebugSession: undefined,
      activeStackItem: undefined,
      registerDebugConfigurationProvider: (type, p) => {
        debugProviders.set(type, p);
        return { dispose: () => {} };
      },
      registerDebugAdapterDescriptorFactory: (type, f) => {
        debugFactories.set(type, f);
        return { dispose: () => {} };
      },
      registerDebugAdapterTrackerFactory: () => ({ dispose: () => {} }),
      onDidChangeActiveDebugSession: () => ({ dispose: () => {} }),
      onDidTerminateDebugSession: () => ({ dispose: () => {} }),
    },
    commands: {
      registerCommand: (id, cb) => {
        commands.set(id, cb);
        return { dispose: () => {} };
      },
      executeCommand: () => Promise.resolve(undefined),
    },
    tests: {
      createTestController: () => ({
        items: { replace: () => {}, add: () => {}, forEach: () => {} },
        createRunProfile: () => ({ dispose: () => {} }),
        dispose: () => {},
      }),
    },
    TestRunProfileKind: { Run: 1 },
    TreeItem: class {
      constructor(label, state) {
        this.label = label;
        this.collapsibleState = state;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    l10n: { t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => args[Number(i)] ?? "") },
  };

  const spawnedCmds = [];
  const fakeChildProc = {
    spawn: (_bin, args) => {
      spawnedCmds.push(args[0]);
      const proc = new EventEmitter();
      proc.stdin = new PassThrough();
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
              halted: true,
              pnr: "R7KA8D2",
            }) + "\n"
          );
          proc.emit("close", 0, null);
        } else if (args[0] === "reset") {
          proc.stdout.write('{"status":"OK","halted":true}\n');
          proc.emit("close", 0, null);
        } else if (args[0] === "wake") {
          proc.stdout.write('{"status":"OK","target":"ra8d2","attempts":2,"lpscr_cleared":true,"flashed_recovery":false}\n');
          proc.emit("close", 0, null);
        } else if (args[0] === "fault-dump") {
          proc.stdout.write(
            JSON.stringify({
              status: "OK",
              target: "ra8d2",
              cores: [{ core: 0, pc: 0x02000100, lr: 0, sp: 0, xpsr: 0, dhcsr: 3, cfsr: 0x200, hfsr: 0, mmfar: 0, bfar: 0, shcsr: 0 }],
            }) + "\n"
          );
          proc.emit("close", 0, null);
        } else if (args[0] === "verify") {
          proc.stdout.write('{"status":"OK","target":"ra8d2","segments":1,"bytes":1024}\n');
          proc.emit("close", 0, null);
        } else if (args[0] === "erase") {
          proc.stdout.write('{"status":"OK","target":"ra8d2","kind":"chip","addr":33554432,"bytes":1048576}\n');
          proc.emit("close", 0, null);
        }
      });
      return proc;
    },
  };

  for (const name of ["extension.js", "probe-manager.js", "probe-cli.js", "probe-debug.js", "rtt-terminal.js", "svd-view.js", "hil-runner.js"]) {
    delete Module._cache[path.join(distDir, name)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    if (request === "node:child_process") return fakeChildProc;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const ext = Module._load(path.join(distDir, "extension.js"), null, false);
    const subs = [];
    ext.activate({ subscriptions: subs });

    assert.ok(debugProviders.has("ra8"));
    assert.ok(debugProviders.has("ra8-probe"));
    assert.ok(debugFactories.has("ra8"));
    assert.ok(debugFactories.has("ra8-probe"));

    // Resolve ra8-probe launch config via registered provider
    const probeCfg = debugProviders.get("ra8-probe").resolveDebugConfiguration(undefined, {
      type: "ra8-probe",
      request: "launch",
      name: "HW",
      program: "app.elf",
      target: "ek-ra8d2",
    });
    assert.equal(probeCfg.target, "ra8d2");
    assert.equal(probeCfg.core, "both");

    // Run new ra8_probe CLI commands
    await commands.get("ra8.probeInfo")({ serial: "001086567198" });
    await commands.get("ra8.resetHardwareHalt")({ serial: "001086567198" });
    await commands.get("ra8.wakeHardware")({ target: "ek-ra8d2", serial: "001086567198" });
    await commands.get("ra8.faultDump")({ serial: "001086567198" });
    await commands.get("ra8.verifyHardware")({ image: "app.elf", target: "ek-ra8d2", serial: "001086567198" });
    await commands.get("ra8.eraseHardware")({ target: "ek-ra8d2", serial: "001086567198" });
    assert.ok(spawnedCmds.includes("info"));
    assert.ok(spawnedCmds.includes("reset"));
    assert.ok(spawnedCmds.includes("wake"));
    assert.ok(spawnedCmds.includes("fault-dump"));
    assert.ok(spawnedCmds.includes("verify"));
    assert.ok(spawnedCmds.includes("erase"));

    // Open RTT and VCOM terminals
    await commands.get("ra8.openRtt")({ target: "ek-ra8d2", serial: "001086567198" });
    await commands.get("ra8.openVcom")({ vcomPath: "/dev/ttyACM0" });
    assert.equal(terminals.length, 2);
    assert.match(terminals[0].name, /RA8 RTT/);
    assert.match(terminals[1].name, /RA8 VCOM/);

    // Deactivate disposes RTT & VCOM terminals cleanly
    ext.deactivate();
    assert.equal(terminals[0].disposed, true);
    assert.equal(terminals[1].disposed, true);
    for (const d of subs) d.dispose?.();
  } finally {
    Module._load = origLoad;
    for (const name of ["extension.js", "probe-manager.js", "probe-cli.js", "probe-debug.js", "rtt-terminal.js", "svd-view.js", "hil-runner.js"]) {
      delete Module._cache[path.join(distDir, name)];
    }
  }
});
