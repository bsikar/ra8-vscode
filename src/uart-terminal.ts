import * as vscode from "vscode";
import { Ra8RpcClient } from "./rpc-client";
import { Core, Topic, type UartEvent } from "./wire";

/**
 * VS Code Pseudoterminal bound directly to target UART RX/TX over `ra8_emulator serve`.
 * Uses a dedicated per-terminal streaming TextDecoder so UTF-8 never corrupts across terminals.
 */
export function openUartTerminal(wsUrl: string, bearerToken?: string): vscode.Terminal {
  const writeEmitter = new vscode.EventEmitter<string>();
  const rpc = new Ra8RpcClient();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => {
      writeEmitter.fire(`[ra8-uart] connecting to ${wsUrl}...\r\n`);
      rpc.on("uart", (ev: UartEvent) => {
        const text = decoder.decode(ev.bytes, { stream: true }).replace(/\r?\n/g, "\r\n");
        if (text) writeEmitter.fire(text);
      });
      rpc.on("close", () => writeEmitter.fire("\r\n[ra8-uart] disconnected\r\n"));
      void rpc
        .connect(wsUrl, { bearerToken })
        .then(() => rpc.subscribe(Core.Cpu0, Topic.Uart))
        .then(() => writeEmitter.fire("[ra8-uart] attached (CPU0 UART)\r\n"))
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          writeEmitter.fire(`[ra8-uart] error: ${msg}\r\n`);
        });
    },
    handleInput: (data: string) => {
      if (!rpc.connected) return;
      void rpc.sendUart(encoder.encode(data)).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        writeEmitter.fire(`\r\n[ra8-uart] tx error: ${msg}\r\n`);
      });
    },
    close: () => {
      rpc.disconnect();
      writeEmitter.dispose();
    },
  };

  const term = vscode.window.createTerminal({ name: "RA8 UART", pty });
  term.show();
  return term;
}
