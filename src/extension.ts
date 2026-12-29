import { type ChildProcess, spawn } from "node:child_process";
import * as vscode from "vscode";
import { BoardPanel } from "./board-panel";
import { waitForDapReady } from "./dap-launch";
import { sharedRpcPool } from "./rpc-client";
import { openUartTerminal } from "./uart-terminal";

class Ra8DebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory, vscode.Disposable {
  private readonly procs = new Map<string, ChildProcess>();

  public async createDebugAdapterDescriptor(
    session: vscode.DebugSession
  ): Promise<vscode.DebugAdapterDescriptor> {
    const cfg = session.configuration;
    const port = Number(cfg["port"] ?? 4711);
    const host = String(cfg["host"] ?? "127.0.0.1");

    if (cfg["request"] === "attach") {
      return new vscode.DebugAdapterServer(port, host);
    }

    const emuBin =
      String(cfg["emulatorPath"] ?? "").trim() ||
      vscode.workspace.getConfiguration("ra8").get<string>("emulatorPath", "ra8_emulator");
    const args: string[] = ["dap"];
    if (cfg["part"]) args.push("--part", String(cfg["part"]));
    args.push(String(port));

    const proc = spawn(emuBin, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.procs.set(session.id, proc);
    proc.once("error", () => this.procs.delete(session.id));
    proc.once("exit", () => this.procs.delete(session.id));

    let boundPort = port;
    try {
      boundPort = await waitForDapReady(proc, port, 5000);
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
    proc.kill();
  }

  public dispose(): void {
    for (const proc of this.procs.values()) proc.kill();
    this.procs.clear();
  }
}

async function promptTokenIfNonLoopback(wsUrl: string): Promise<string | undefined> {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return vscode.window.showInputBox({
    prompt: `Bearer token for ${wsUrl} (kept in memory only, leave blank if unauthenticated)`,
    password: true,
    ignoreFocusOut: true,
  });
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

export function activate(context: vscode.ExtensionContext): void {
  const factory = new Ra8DebugAdapterFactory();
  context.subscriptions.push(
    factory,
    { dispose: () => sharedRpcPool.disposeAll() },
    vscode.debug.registerDebugAdapterDescriptorFactory("ra8", factory),
    vscode.debug.onDidTerminateDebugSession((s) => factory.cleanupSession(s.id)),
    vscode.commands.registerCommand("ra8.openBoard", async () => {
      const wsUrl = vscode.workspace.getConfiguration("ra8").get<string>("serveUrl", "ws://127.0.0.1:4567");
      const token = await promptTokenIfNonLoopback(wsUrl);
      BoardPanel.open(wsUrl, token || undefined);
    }),
    vscode.commands.registerCommand("ra8.openUart", async () => {
      const wsUrl = vscode.workspace.getConfiguration("ra8").get<string>("serveUrl", "ws://127.0.0.1:4567");
      const token = await promptTokenIfNonLoopback(wsUrl);
      openUartTerminal(wsUrl, token || undefined);
    }),
    vscode.commands.registerCommand("ra8.stepBack", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await target.session.customRequest("stepBack", {
        threadId: target.threadId,
        granularity: "instruction",
      });
    }),
    vscode.commands.registerCommand("ra8.reverseContinue", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await target.session.customRequest("reverseContinue", { threadId: target.threadId });
    })
  );
}

export function deactivate(): void {
  // All resources registered on context.subscriptions are disposed by VS Code.
}
