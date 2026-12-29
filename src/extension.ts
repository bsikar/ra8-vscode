import { type ChildProcess, spawn } from "node:child_process";
import * as vscode from "vscode";
import { BoardPanel } from "./board-panel";
import { DapCapabilityStore } from "./dap-capabilities";
import {
  buildDapArgs,
  buildStepBackArgs,
  terminateProcess,
  validateAttachConfig,
  waitForDapReady,
} from "./dap-launch";
import { sharedRpcPool } from "./rpc-client";
import { openUartTerminal } from "./uart-terminal";
import { type WebOpenMode, openWebWorkbench } from "./web-workbench";
import { validateServeWsUrl } from "./wire";

class Ra8DebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  public resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    if (!config.type && !config.request && !config.name) {
      return undefined;
    }
    if (config.request === "attach") {
      if (config.port === undefined) config.port = 4711;
      if (config.host === undefined) config.host = "127.0.0.1";
      if (config.stopOnEntry === undefined) config.stopOnEntry = true;
      return config;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showErrorMessage(
        "Launching ra8_emulator requires a trusted workspace. Trust this workspace or attach to an already-running DAP server."
      );
      return undefined;
    }
    if (config.part === undefined) config.part = "ra8d2";
    if (config.port === undefined) config.port = 0;
    if (config.stopOnEntry === undefined) config.stopOnEntry = true;
    if (config.cwd === undefined && folder) config.cwd = folder.uri.fsPath;
    return config;
  }
}

class Ra8DebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory, vscode.Disposable {
  private readonly procs = new Map<string, ChildProcess>();

  public async createDebugAdapterDescriptor(
    session: vscode.DebugSession
  ): Promise<vscode.DebugAdapterDescriptor> {
    const cfg = session.configuration;

    if (cfg["request"] === "attach") {
      const { host, port } = validateAttachConfig({ host: cfg["host"], port: cfg["port"] });
      return new vscode.DebugAdapterServer(port, host);
    }

    if (!vscode.workspace.isTrusted) {
      throw new Error(
        "Launching ra8_emulator requires a trusted workspace. Trust this workspace or use request: 'attach'."
      );
    }

    const emuBin =
      String(cfg["emulatorPath"] ?? "").trim() ||
      vscode.workspace.getConfiguration("ra8").get<string>("emulatorPath", "ra8_emulator");
    const args = buildDapArgs({
      part: cfg["part"],
      port: cfg["port"],
      history: cfg["history"],
      cpu1: cfg["cpu1"],
      boardProfile: cfg["boardProfile"],
    });
    const requestedPort = Number(args[args.length - 1]);
    const cwd =
      typeof cfg["cwd"] === "string" && cfg["cwd"].trim().length > 0
        ? cfg["cwd"].trim()
        : session.workspaceFolder?.uri.fsPath;

    const proc = spawn(emuBin, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    this.procs.set(session.id, proc);
    proc.once("error", () => this.procs.delete(session.id));
    proc.once("exit", () => this.procs.delete(session.id));

    let boundPort = requestedPort;
    try {
      boundPort = await waitForDapReady(proc, requestedPort, 5000);
    } catch (err) {
      this.cleanupSession(session.id);
      throw err;
    }
    return new vscode.DebugAdapterServer(boundPort, "127.0.0.1");
  }

  public cleanupSession(sessionId: string): void {
    const proc = this.procs.get(sessionId);
    if (!proc) return;
    this.procs.delete(sessionId);
    terminateProcess(proc, 1500);
  }

  public dispose(): void {
    for (const proc of this.procs.values()) terminateProcess(proc, 1500);
    this.procs.clear();
  }
}

function isLoopbackWsUrl(wsUrl: string): boolean {
  const host = validateServeWsUrl(wsUrl).hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * Prompt for a bearer token. Returns:
 * - `undefined` if user pressed Escape (cancel action)
 * - `""` if user left blank (proceed unauthenticated)
 * - non-empty string for bearer token (kept in memory only)
 */
async function promptForBearerToken(wsUrl: string, reason?: string): Promise<string | undefined> {
  const prefix = reason ? `${reason} — ` : "";
  return vscode.window.showInputBox({
    prompt: `${prefix}Bearer token for ${wsUrl} (kept in memory only, leave blank if unauthenticated)`,
    password: true,
    ignoreFocusOut: true,
  });
}

async function resolveInitialToken(wsUrl: string): Promise<{ cancelled: boolean; token?: string }> {
  if (isLoopbackWsUrl(wsUrl)) {
    return { cancelled: false, token: undefined };
  }
  const entered = await promptForBearerToken(wsUrl);
  if (entered === undefined) return { cancelled: true };
  return { cancelled: false, token: entered || undefined };
}

function activeRa8Target(): { session: vscode.DebugSession; threadId: number } | null {
  const item = vscode.debug.activeStackItem;
  if (item && item.session.type === "ra8") {
    return { session: item.session, threadId: item.threadId };
  }
  const session = vscode.debug.activeDebugSession;
  if (!session || session.type !== "ra8") return null;
  return { session, threadId: 1 };
}

function syncStepBackContext(store: DapCapabilityStore, session?: vscode.DebugSession): void {
  const active = session ?? vscode.debug.activeDebugSession;
  const enabled = Boolean(active && active.type === "ra8" && store.supportsStepBack(active.id));
  void vscode.commands.executeCommand("setContext", "ra8.supportsStepBack", enabled);
}

async function runReverseRequest(
  store: DapCapabilityStore,
  command: "stepBack" | "reverseContinue",
  args: Record<string, unknown>,
  session: vscode.DebugSession
): Promise<void> {
  const caps = store.get(session.id);
  if (caps && caps.supportsStepBack === false) {
    void vscode.window.showWarningMessage(
      'RA8 reverse debugging requires history frames: set "history": 64 in launch.json (or pass --history N to ra8_emulator dap).'
    );
    return;
  }
  try {
    await session.customRequest(command, args);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UnsupportedRequest/i.test(msg)) {
      void vscode.window.showWarningMessage(
        'RA8 reverse debugging is unavailable on this session: set "history": 64 in launch.json (or pass --history N to ra8_emulator dap).'
      );
      return;
    }
    void vscode.window.showErrorMessage(`RA8 ${command}: ${msg}`);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const factory = new Ra8DebugAdapterFactory();
  const configProvider = new Ra8DebugConfigurationProvider();
  const capabilityStore = new DapCapabilityStore();

  const trackerFactory: vscode.DebugAdapterTrackerFactory = {
    createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
      return {
        onDidSendMessage: (message: unknown) => {
          const updated = capabilityStore.observeAdapterMessage(session.id, message);
          const active = vscode.debug.activeDebugSession;
          if (updated && (!active || active.id === session.id)) {
            syncStepBackContext(capabilityStore, session);
          }
        },
        onWillStopSession: () => {
          capabilityStore.delete(session.id);
          syncStepBackContext(capabilityStore);
        },
      };
    },
  };

  syncStepBackContext(capabilityStore);

  context.subscriptions.push(
    factory,
    {
      dispose: () => {
        capabilityStore.clear();
        sharedRpcPool.disposeAll();
      },
    },
    vscode.debug.registerDebugConfigurationProvider("ra8", configProvider),
    vscode.debug.registerDebugAdapterDescriptorFactory("ra8", factory),
    vscode.debug.registerDebugAdapterTrackerFactory("ra8", trackerFactory),
    vscode.debug.onDidChangeActiveDebugSession((s) => syncStepBackContext(capabilityStore, s)),
    vscode.debug.onDidTerminateDebugSession((s) => {
      factory.cleanupSession(s.id);
      capabilityStore.delete(s.id);
      syncStepBackContext(capabilityStore);
    }),
    vscode.commands.registerCommand("ra8.openBoard", async () => {
      try {
        const wsUrl = vscode.workspace.getConfiguration("ra8").get<string>("serveUrl", "ws://127.0.0.1:4567");
        const { cancelled, token } = await resolveInitialToken(wsUrl);
        if (cancelled) return;
        BoardPanel.open(wsUrl, token, promptForBearerToken);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 Board: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.openUart", async () => {
      try {
        const wsUrl = vscode.workspace.getConfiguration("ra8").get<string>("serveUrl", "ws://127.0.0.1:4567");
        const { cancelled, token } = await resolveInitialToken(wsUrl);
        if (cancelled) return;
        openUartTerminal(wsUrl, token, (url) => promptForBearerToken(url, "Authentication required"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 UART: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.openWebWorkbench", async () => {
      try {
        const cfg = vscode.workspace.getConfiguration("ra8");
        const webUrl = cfg.get<string>("webUrl", "http://127.0.0.1:4567");
        const mode = cfg.get<WebOpenMode>("webOpenMode", "external");
        await openWebWorkbench(webUrl, mode);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 Web Workbench: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.stepBack", async (granularityOrContext?: unknown) => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        "stepBack",
        buildStepBackArgs(target.threadId, granularityOrContext),
        target.session
      );
    }),
    vscode.commands.registerCommand("ra8.stepBackInstruction", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        "stepBack",
        buildStepBackArgs(target.threadId, "instruction"),
        target.session
      );
    }),
    vscode.commands.registerCommand("ra8.reverseContinue", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        "reverseContinue",
        { threadId: target.threadId },
        target.session
      );
    })
  );
}

export function deactivate(): void {
  // All resources registered on context.subscriptions are disposed by VS Code.
}
