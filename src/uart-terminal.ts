import * as vscode from "vscode";
import { sharedRpcPool } from "./rpc-client";
import { Core, Topic, type UartEvent } from "./wire";

/**
 * VS Code Pseudoterminal bound directly to target UART RX/TX over `ra8_emulator serve`.
 * Uses a dedicated per-terminal streaming TextDecoder so UTF-8 never corrupts across terminals.
 */
export function openUartTerminal(wsUrl: string, bearerToken?: string): vscode.Terminal {
  const writeEmitter = new vscode.EventEmitter<string>();
  const rpc = sharedRpcPool.acquire(wsUrl);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let closed = false;
  let lastRpcError: Error | null = null;
  const write = (text: string) => {
    if (!closed) writeEmitter.fire(text);
  };
  const subscribeUart = () => {
    if (closed || !rpc.connected) return;
    void rpc
      .subscribe(Core.Cpu0, Topic.Uart)
      .then(() => {
        if (!closed) write("[ra8-uart] attached (CPU0 UART)\r\n");
      })
      .catch((err: unknown) => {
        if (err === lastRpcError) return;
        const msg = err instanceof Error ? err.message : String(err);
        write(`[ra8-uart] error: ${msg}\r\n`);
      });
  };
  const onUart = (ev: UartEvent) => {
    const text = decoder.decode(ev.bytes, { stream: true }).replace(/\r?\n/g, "\r\n");
    if (text) write(text);
  };
  const onError = (err: Error) => {
    lastRpcError = err;
    write(`\r\n[ra8-uart] error: ${err.message}\r\n`);
  };
  const onClose = () => write("\r\n[ra8-uart] disconnected\r\n");
  const onConnected = () => subscribeUart();

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => {
      write(`[ra8-uart] connecting to ${wsUrl}...\r\n`);
      rpc.on("uart", onUart);
      rpc.on("error", onError);
      rpc.on("close", onClose);
      rpc.on("connected", onConnected);
      void sharedRpcPool
        .ensureConnected(wsUrl, { bearerToken })
        .then((hello) => {
          if (closed) return;
          if (hello === null && rpc.connected) subscribeUart();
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
      rpc.off("uart", onUart);
      rpc.off("error", onError);
      rpc.off("close", onClose);
      rpc.off("connected", onConnected);
      sharedRpcPool.release(wsUrl);
      writeEmitter.dispose();
    },
  };

  const term = vscode.window.createTerminal({ name: "RA8 UART", pty });
  term.show();
  return term;
}
