import { AuthRequiredError, type Ra8RpcClient, type SharedRpcPool } from "./rpc-client";
import { Core, Topic, UART_CHANNEL_ALL, type UartEvent } from "./wire";

const MAX_BACKFILL_CHUNKS = 8;
const BACKFILL_CHUNK_BYTES = 16_384;

interface ChannelStreamState {
  decoder: InstanceType<typeof TextDecoder>;
  prevCr: boolean;
}

/**
 * Strip orphaned UTF-8 continuation bytes (`0x80..0xBF`) from the head of a ring-wrapped
 * buffer so backfill starting mid-codepoint does not emit leading `U+FFFD` corruption.
 */
export function stripLeadingUtf8Continuation(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length && i < 4 && (bytes[i]! & 0xc0) === 0x80) {
    i++;
  }
  return i > 0 ? bytes.subarray(i) : bytes;
}

/**
 * Pure, VS-Code-independent UART terminal state machine:
 * - Guards `open()` and `close()` against double-acquire / double-release on `SharedRpcPool`.
 * - Maintains per-`(core, channel)` streaming `TextDecoder` and `prevCr` state so
 *   split UTF-8 sequences and `\r` + `\n` across chunks never corrupt output.
 * - Subscribes to live UART events while draining buffered target UART output via
 *   `0x01D8` (`uart_tail`) across `UART_CHANNEL_ALL` without losing live bytes in the gap.
 * - Serializes host TX writes in strict FIFO order and supports Enter-to-reconnect after disconnect.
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
  reconnect(): void;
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
  let connecting = false;
  let lastRpcError: Error | null = null;
  let bearerToken = initialBearerToken;
  let tailBackfilled = false;
  let backfilling = false;
  let pendingLiveEvents: UartEvent[] = [];
  let txChain: Promise<void> = Promise.resolve();

  const write = (text: string) => {
    if (!closed && text) hooks.write(text);
  };

  const flushPendingLive = () => {
    if (pendingLiveEvents.length === 0) return;
    const queued = pendingLiveEvents.splice(0, pendingLiveEvents.length);
    for (const ev of queued) {
      if (closed) break;
      write(formatter.format(ev.core, ev.channel, ev.bytes));
    }
  };

  const subscribeAndBackfill = () => {
    if (closed || !rpc || !rpc.connected) return;
    const client = rpc;
    void (async () => {
      backfilling = true;
      pendingLiveEvents = [];
      try {
        // Subscribe before fetching tail so no live bytes are dropped in the gap;
        // live events arriving during backfill are queued and flushed right after.
        await client.subscribe(Core.Cpu0, Topic.Uart);
        if (closed || !client.connected) return;

        if (!tailBackfilled) {
          tailBackfilled = true;
          let sinceSeq = 0n;
          const chunks: Array<{ channel: number; bytes: Uint8Array }> = [];
          let totalBytes = 0;
          for (let i = 0; i < MAX_BACKFILL_CHUNKS; i++) {
            if (closed || !client.connected) return;
            const tail = await client
              .getUartTail(UART_CHANNEL_ALL, sinceSeq, BACKFILL_CHUNK_BYTES)
              .catch(() => null);
            if (!tail || tail.bytes.length === 0) break;
            const cleaned =
              i === 0 && tail.dropped > 0n ? stripLeadingUtf8Continuation(tail.bytes) : tail.bytes;
            if (cleaned.length > 0) {
              chunks.push({ channel: tail.channel, bytes: cleaned });
              totalBytes += cleaned.length;
            }
            if (tail.nextSeq <= sinceSeq || tail.bytes.length < BACKFILL_CHUNK_BYTES) break;
            sinceSeq = tail.nextSeq;
          }
          // Retain the newest BACKFILL_CHUNK_BYTES if total boot output exceeded one window
          // so the latest prompt/logs are always visible.
          let skip = Math.max(0, totalBytes - BACKFILL_CHUNK_BYTES);
          let strippedWrap = false;
          for (const chunk of chunks) {
            if (closed) break;
            let slice = chunk.bytes;
            if (skip >= slice.length) {
              skip -= slice.length;
              continue;
            }
            if (skip > 0) {
              slice = slice.subarray(skip);
              skip = 0;
              if (!strippedWrap) {
                slice = stripLeadingUtf8Continuation(slice);
                strippedWrap = true;
              }
            }
            if (slice.length > 0) {
              write(formatter.format(Core.Cpu0, chunk.channel, slice));
            }
          }
        }
        if (closed || !client.connected) return;
        backfilling = false;
        flushPendingLive();
        if (!closed) {
          const roleNote = client.isObserver ? " (observer, read-only)" : "";
          write(`[ra8-uart] attached (CPU0 UART${roleNote})\r\n`);
        }
      } catch (err) {
        backfilling = false;
        pendingLiveEvents.length = 0;
        if (err === lastRpcError || closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        write(`[ra8-uart] error: ${msg}\r\n`);
      }
    })();
  };

  const onUart = (ev: UartEvent) => {
    if (backfilling) {
      pendingLiveEvents.push(ev);
      return;
    }
    write(formatter.format(ev.core, ev.channel, ev.bytes));
  };
  const onError = (err: Error) => {
    lastRpcError = err;
    write(`\r\n[ra8-uart] error: ${err.message}\r\n`);
  };
  const onClose = () => {
    tailBackfilled = false;
    backfilling = false;
    pendingLiveEvents.length = 0;
    formatter.reset();
    write("\r\n[ra8-uart] disconnected — press Enter to reconnect\r\n");
  };
  const onConnected = () => subscribeAndBackfill();

  const connectWithAuthRetry = async (force = false) => {
    if (closed || connecting) return;
    connecting = true;
    try {
      const hello = await pool.ensureConnected(wsUrl, { bearerToken, force });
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
    } finally {
      connecting = false;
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
      void connectWithAuthRetry(false);
    },
    reconnect: () => {
      if (closed || !opened || !rpc || rpc.connected) return;
      write(`[ra8-uart] reconnecting to ${wsUrl}...\r\n`);
      void connectWithAuthRetry(true);
    },
    handleInput: (data: string) => {
      if (closed || !rpc) return;
      if (!rpc.connected) {
        if (data.includes("\r") || data.includes("\n")) {
          write(`[ra8-uart] reconnecting to ${wsUrl}...\r\n`);
          void connectWithAuthRetry(true);
        }
        return;
      }
      const client = rpc;
      const encoded = encoder.encode(data);
      // Serialize TX sends in strict FIFO order so rapid keystrokes and multi-chunk pastes never interleave.
      txChain = txChain
        .then(async () => {
          if (closed || !client.connected) return;
          await client.sendUart(encoded);
        })
        .catch((err: unknown) => {
          if (closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          write(`\r\n[ra8-uart] tx error: ${msg}\r\n`);
        });
    },
    close: () => {
      if (closed) return;
      closed = true;
      backfilling = false;
      pendingLiveEvents.length = 0;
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
