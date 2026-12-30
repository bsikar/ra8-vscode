import * as vscode from "vscode";
import { sharedRpcPool } from "./rpc-client";
import { type UartController, createUartController } from "./uart-controller";
import { normalizePoolKey } from "./wire";

interface ActiveUartTerminal {
  term: vscode.Terminal;
  controller: UartController;
  wsUrl: string;
}

let activeUart: ActiveUartTerminal | null = null;

/**
 * VS Code Pseudoterminal bound directly to target UART RX/TX over `ra8_emulator serve`.
 * Reuses an existing `"RA8 UART"` terminal when reopened for the same URL (and reconnects
 * if disconnected) instead of spawning duplicate tabs.
 */
export function openUartTerminal(
  wsUrl: string,
  bearerToken?: string,
  promptToken?: (url: string) => Promise<string | undefined>
): vscode.Terminal {
  if (activeUart && normalizePoolKey(activeUart.wsUrl) === normalizePoolKey(wsUrl)) {
    activeUart.term.show();
    activeUart.controller.reconnect();
    return activeUart.term;
  }
  if (activeUart) {
    disposeUartTerminal();
  }

  const writeEmitter = new vscode.EventEmitter<string>();
  const controller = createUartController(sharedRpcPool, wsUrl, bearerToken, {
    write: (text) => writeEmitter.fire(text),
    promptToken: promptToken ? () => promptToken(wsUrl) : undefined,
    onDispose: () => {
      writeEmitter.dispose();
      if (activeUart?.controller === controller) {
        activeUart = null;
      }
    },
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => controller.open(),
    handleInput: (data: string) => controller.handleInput(data),
    close: () => controller.close(),
  };

  const term = vscode.window.createTerminal({ name: "RA8 UART", pty });
  activeUart = { term, controller, wsUrl };
  term.show();
  return term;
}

export function disposeUartTerminal(): void {
  const current = activeUart;
  activeUart = null;
  if (!current) return;
  current.controller.close();
  current.term.dispose();
}
