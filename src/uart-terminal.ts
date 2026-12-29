import * as vscode from "vscode";
import { sharedRpcPool } from "./rpc-client";
import { createUartController } from "./uart-controller";

/**
 * VS Code Pseudoterminal bound directly to target UART RX/TX over `ra8_emulator serve`.
 */
export function openUartTerminal(
  wsUrl: string,
  bearerToken?: string,
  promptToken?: (url: string) => Promise<string | undefined>
): vscode.Terminal {
  const writeEmitter = new vscode.EventEmitter<string>();
  const controller = createUartController(sharedRpcPool, wsUrl, bearerToken, {
    write: (text) => writeEmitter.fire(text),
    promptToken: promptToken ? () => promptToken(wsUrl) : undefined,
    onDispose: () => writeEmitter.dispose(),
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => controller.open(),
    handleInput: (data: string) => controller.handleInput(data),
    close: () => controller.close(),
  };

  const term = vscode.window.createTerminal({ name: "RA8 UART", pty });
  term.show();
  return term;
}
