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
  let closed = false;
  let lastRpcError: Error | null = null;
  const write = (text: string) => {
    if (!closed) writeEmitter.fire(text);
  };

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => {
      write(`[ra8-uart] connecting to ${wsUrl}...\r\n`);
      rpc.on("uart", (ev: UartEvent) => {
        const text = decoder.decode(ev.bytes, { stream: true }).replace(/\r?\n/g, "\r\n");
        if (text) write(text);
      });
      rpc.on("error", (err: Error) => {
        lastRpcError = err;
        write(`\r\n[ra8-uart] error: ${err.message}\r\n`);
      });
      rpc.on("close", () => write("\r\n[ra8-uart] disconnected\r\n"));
      void rpc
        .connect(wsUrl, { bearerToken })
        .then(() => {
          if (closed) {
            rpc.disconnect();
            return;
          }
          return rpc.subscribe(Core.Cpu0, Topic.Uart).then(() => {
            if (closed) {
              rpc.disconnect();
              return;
            }
            write("[ra8-uart] attached (CPU0 UART)\r\n");
          });
        })
        .catch((err: unknown) => {
          if (err === lastRpcError) return;
          const msg = err instanceof Error ? err.message : String(err);
          write(`[ra8-uart] error: ${msg}\r\n`);
        });
    },
    handleInput: (data: string) => {
      if (closed || !rpc.connected) return;
      void rpc.sendUart(encoder.encode(data)).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        write(`\r\n[ra8-uart] tx error: ${msg}\r\n`);
      });
    },
    close: () => {
      closed = true;
      rpc.disconnect();
      writeEmitter.dispose();
    },
  };

  const term = vscode.window.createTerminal({ name: "RA8 UART", pty });
  term.show();
  return term;
}
