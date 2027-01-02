import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distDir = path.join(repoRoot, "dist");

function collectNlsTokens(obj, out = new Set()) {
  if (typeof obj === "string") {
    const m = /^%(.+)%$/.exec(obj);
    if (m) out.add(m[1]);
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectNlsTokens(item, out);
  } else if (obj && typeof obj === "object") {
    for (const val of Object.values(obj)) collectNlsTokens(val, out);
  }
  return out;
}

test("Extension Host activation & manifest smoke check", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const nls = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.nls.json"), "utf8"));

  // 1. Every %key% in package.json resolves in package.nls.json
  const tokens = collectNlsTokens(pkg);
  for (const key of tokens) {
    assert.ok(
      typeof nls[key] === "string" && nls[key].length > 0,
      `Missing package.nls.json entry for %${key}%`
    );
  }

  // 2. Activity Bar icon exists and is valid SVG
  const containers = pkg.contributes?.viewsContainers?.activitybar ?? [];
  assert.ok(containers.length >= 1, "Expected Activity Bar viewsContainer");
  for (const c of containers) {
    const iconPath = path.join(repoRoot, c.icon);
    assert.ok(fs.existsSync(iconPath), `Missing Activity Bar icon: ${c.icon}`);
    const svg = fs.readFileSync(iconPath, "utf8");
    assert.ok(svg.includes("<svg"), `Icon ${c.icon} must be valid SVG`);
  }

  // 3. Activate compiled dist/extension.js and verify every command, view, debugger, and TestController registers cleanly
  const registeredCommands = new Set();
  const registeredViews = new Set();
  const registeredDebugConfigs = new Set();
  const registeredDebugFactories = new Set();
  const createdControllers = [];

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
      workspaceFolders: [],
      getConfiguration: () => ({ get: (_k, def) => def }),
    },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, append: () => {}, show: () => {}, dispose: () => {} }),
      registerTreeDataProvider: (id) => {
        registeredViews.add(id);
        return { dispose: () => {} };
      },
      showErrorMessage: () => Promise.resolve(undefined),
      showWarningMessage: () => Promise.resolve(undefined),
      showInformationMessage: () => Promise.resolve(undefined),
    },
    debug: {
      activeDebugSession: undefined,
      activeStackItem: undefined,
      registerDebugConfigurationProvider: (type) => {
        registeredDebugConfigs.add(type);
        return { dispose: () => {} };
      },
      registerDebugAdapterDescriptorFactory: (type) => {
        registeredDebugFactories.add(type);
        return { dispose: () => {} };
      },
      registerDebugAdapterTrackerFactory: () => ({ dispose: () => {} }),
      onDidChangeActiveDebugSession: () => ({ dispose: () => {} }),
      onDidTerminateDebugSession: () => ({ dispose: () => {} }),
    },
    commands: {
      registerCommand: (id) => {
        registeredCommands.add(id);
        return { dispose: () => {} };
      },
      executeCommand: () => Promise.resolve(undefined),
    },
    tests: {
      createTestController: (id, label) => {
        createdControllers.push({ id, label });
        return {
          items: { replace: () => {}, add: () => {}, forEach: () => {} },
          createRunProfile: () => ({ dispose: () => {} }),
          dispose: () => {},
        };
      },
    },
    TestRunProfileKind: { Run: 1 },
    l10n: { t: (s) => s },
  };

  const origLoad = Module._load;
  for (const name of fs.readdirSync(distDir)) {
    if (name.endsWith(".js")) delete Module._cache[path.join(distDir, name)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const ext = Module._load(path.join(distDir, "extension.js"), null, false);
    const subscriptions = [];
    ext.activate({ subscriptions });

    // Every contributed command in package.json is registered by activate()
    for (const cmd of pkg.contributes.commands) {
      assert.ok(
        registeredCommands.has(cmd.command),
        `Contributed command "${cmd.command}" was not registered in activate()`
      );
    }

    // Both debuggers registered
    for (const dbg of pkg.contributes.debuggers) {
      assert.ok(registeredDebugConfigs.has(dbg.type), `Missing DebugConfigurationProvider for ${dbg.type}`);
      assert.ok(registeredDebugFactories.has(dbg.type), `Missing DebugAdapterDescriptorFactory for ${dbg.type}`);
    }

    // Both Activity Bar views registered
    for (const view of pkg.contributes.views["ra8-workbench"]) {
      assert.ok(registeredViews.has(view.id), `Missing TreeDataProvider for view ${view.id}`);
    }

    // Test Explorer controller registered
    assert.equal(createdControllers.length, 1);
    assert.equal(createdControllers[0].id, "ra8Verify");

    // Clean disposal
    for (const d of subscriptions) d.dispose?.();
    ext.deactivate();
  } finally {
    Module._load = origLoad;
    for (const name of fs.readdirSync(distDir)) {
      if (name.endsWith(".js")) delete Module._cache[path.join(distDir, name)];
    }
  }
});
