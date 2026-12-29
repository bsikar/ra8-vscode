import { AuthRequiredError, type Ra8RpcClient, type SharedRpcPool } from "./rpc-client";
import { Core, Topic, type UartEvent } from "./wire";

interface ChannelStreamState {
  decoder: InstanceType<typeof TextDecoder>;
  prevCr: boolean;
}

/**
 * Pure, VS-Code-independent UART terminal state machine:
 * - Guards `open()` and `close()` against double-acquire / double-release on `SharedRpcPool`.
 * - Maintains per-`(core, channel)` streaming `TextDecoder` and `prevCr` state so
 *   split UTF-8 sequences and `\r` + `\n` across chunks never corrupt output.
 * - Backfills buffered target UART output via `0x01D8` (`uart_tail`) on connect.
 */
export class UartStreamFormatter {
  private readonly channels = new Map<string, ChannelStreamState>();

  public format(core: number, channel: number, bytes: Uint8Array): string {
    const key = `${core}:${channel}`;
    let state = this.channels.get(key);
    if (!state) {
      state = { decoder: new TextDecoder(), prevCr: false };
      this.channels.set(key, state);
    }
    const raw = state.decoder.decode(bytes, { stream: true });
    if (!raw) return "";
    let out = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      if (ch === "\n") {
        out += state.prevCr ? "\n" : "\r\n";
        state.prevCr = false;
      } else {
        out += ch;
        state.prevCr = ch === "\r";
      }
    }
    return out;
  }

  public reset(): void {
    this.channels.clear();
  }
}

export interface UartControllerHooks {
  write: (text: string) => void;
  promptToken?: () => Promise<string | undefined>;
  onDispose?: () => void;
}

export interface UartController {
  open(): void;
  handleInput(data: string): void;
  close(): void;
}

export function createUartController(
  pool: SharedRpcPool,
  wsUrl: string,
  initialBearerToken: string | undefined,
  hooks: UartControllerHooks
): UartController {
  const formatter = new UartStreamFormatter();
  const encoder = new TextEncoder();
  let rpc: Ra8RpcClient | null = null;
  let opened = false;
  let closed = false;
  let lastRpcError: Error | null = null;
  let bearerToken = initialBearerToken;
  let tailBackfilled = false;

  const write = (text: string) => {
    if (!closed && text) hooks.write(text);
  };

  const subscribeAndBackfill = () => {
    if (closed || !rpc || !rpc.connected) return;
    const client = rpc;
    void (async () => {
      try {
        if (!tailBackfilled) {
          tailBackfilled = true;
          const tail = await client.getUartTail(0, 0n, 16_384).catch(() => null);
          if (!closed && tail && tail.bytes.length > 0) {
            write(formatter.format(Core.Cpu0, tail.channel, tail.bytes));
          }
        }
        if (closed || !client.connected) return;
        await client.subscribe(Core.Cpu0, Topic.Uart);
        if (!closed) {
          const roleNote = client.isObserver ? " (observer, read-only)" : "";
          write(`[ra8-uart] attached (CPU0 UART${roleNote})\r\n`);
        }
      } catch (err) {
        if (err === lastRpcError || closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        write(`[ra8-uart] error: ${msg}\r\n`);
      }
    })();
  };

  const onUart = (ev: UartEvent) => {
    write(formatter.format(ev.core, ev.channel, ev.bytes));
  };
  const onError = (err: Error) => {
    lastRpcError = err;
    write(`\r\n[ra8-uart] error: ${err.message}\r\n`);
  };
  const onClose = () => write("\r\n[ra8-uart] disconnected\r\n");
  const onConnected = () => subscribeAndBackfill();

  const connectWithAuthRetry = async () => {
    try {
      const hello = await pool.ensureConnected(wsUrl, { bearerToken });
      if (closed) return;
      if (hello === null && rpc?.connected) subscribeAndBackfill();
    } catch (err) {
      if (closed) return;
      if (err instanceof AuthRequiredError && hooks.promptToken) {
        const prompted = await hooks.promptToken();
        if (closed) return;
        if (prompted !== undefined && prompted.length > 0) {
          bearerToken = prompted;
          try {
            const hello = await pool.ensureConnected(wsUrl, { bearerToken, force: true });
            if (!closed && hello === null && rpc?.connected) subscribeAndBackfill();
            return;
          } catch (retryErr) {
            if (retryErr === lastRpcError || closed) return;
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            write(`[ra8-uart] error: ${msg}\r\n`);
            return;
          }
        }
      }
      if (err === lastRpcError) return;
      const msg = err instanceof Error ? err.message : String(err);
      write(`[ra8-uart] error: ${msg}\r\n`);
    }
  };

  return {
    open: () => {
      if (opened || closed) return;
      opened = true;
      rpc = pool.acquire(wsUrl);
      write(`[ra8-uart] connecting to ${wsUrl}...\r\n`);
      rpc.on("uart", onUart);
      rpc.on("error", onError);
      rpc.on("close", onClose);
      rpc.on("connected", onConnected);
      void connectWithAuthRetry();
    },
    handleInput: (data: string) => {
      if (closed || !rpc || !rpc.connected) return;
      void rpc.sendUart(encoder.encode(data)).catch((err: unknown) => {
        if (closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        write(`\r\n[ra8-uart] tx error: ${msg}\r\n`);
      });
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (rpc) {
        rpc.off("uart", onUart);
        rpc.off("error", onError);
        rpc.off("close", onClose);
        rpc.off("connected", onConnected);
        rpc = null;
        pool.release(wsUrl);
      }
      formatter.reset();
      hooks.onDispose?.();
    },
  };
}
