import { type ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import * as vscode from "vscode";
import { BoardPanel } from "./board-panel";
import { openUartTerminal } from "./uart-terminal";

function waitForPort(port: number, host: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ port, host });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for ra8_emulator dap on ${host}:${port}`));
        } else {
          setTimeout(attempt, 100);
        }
      });
    };
    attempt();
  });
}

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
    const args: string[] = ["dap", String(port)];
    if (cfg["program"]) args.push(String(cfg["program"]));
    if (cfg["part"]) args.push("--part", String(cfg["part"]));
    if (cfg["cpu1Program"]) args.push("--cpu1", String(cfg["cpu1Program"]));

    const proc = spawn(emuBin, args, { stdio: "pipe" });
    this.procs.set(session.id, proc);
    proc.once("exit", () => this.procs.delete(session.id));

    await waitForPort(port, "127.0.0.1", 5000);
    return new vscode.DebugAdapterServer(port, "127.0.0.1");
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

export function activate(context: vscode.ExtensionContext): void {
  const factory = new Ra8DebugAdapterFactory();
  context.subscriptions.push(
    factory,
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
      const session = vscode.debug.activeDebugSession;
      if (!session || session.type !== "ra8") return;
      await session.customRequest("stepBack", { threadId: 1 });
    }),
    vscode.commands.registerCommand("ra8.reverseContinue", async () => {
      const session = vscode.debug.activeDebugSession;
      if (!session || session.type !== "ra8") return;
      await session.customRequest("reverseContinue", { threadId: 1 });
    })
  );
}

export function deactivate(): void {
  // All resources registered on context.subscriptions are disposed by VS Code.
}
