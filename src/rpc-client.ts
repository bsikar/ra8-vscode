import { EventEmitter } from "node:events";
import {
  AppCode,
  type BoardParts,
  Core,
  Direction,
  type DirtyRect,
  DisplayFormat,
  type DisplaySnapshot,
  type Hello,
  Kind,
  Method,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  RpcCode,
  RunMode,
  type SessionEvent,
  Topic,
  type UartEvent,
  decodeBoardParts,
  decodeDirtyRect,
  decodeDisplaySnapshot,
  decodeEvent,
  decodeFault,
  decodeHello,
  decodeNow,
  decodeResponse,
  decodeSessionEvent,
  decodeUart,
  encodeConsoleInput,
  encodeCoreOnly,
  encodeDisplaySnapshot,
  encodeFrame,
  encodeHello,
  encodeInput,
  encodePlay,
  encodeRequest,
  encodeRun,
  encodeSeek,
  encodeSubscribe,
  faultCodeName,
  splitFrames,
  ticketEndpointFor,
} from "./wire";

interface PendingCall {
  resolve: (payload: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RpcError extends Error {
  public readonly code: number;

  public constructor(code: number) {
    super(`RPC error code ${code}`);
    this.name = "RpcError";
    this.code = code;
  }
}

/**
 * Thin WebSocket RPC client for `ra8_emulator serve`.
 * Supports `POST /auth/ws-ticket` bearer-token exchange (token kept in memory only).
 */
export class Ra8RpcClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private rx: Uint8Array = new Uint8Array(0);
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private hello: Hello | null = null;
  private connectGen = 0;
  private connectAbort: AbortController | null = null;
  private cancelHandshake: ((err: Error) => void) | null = null;

  public get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.hello !== null;
  }

  public async connect(
    wsUrl: string,
    opts?: { bearerToken?: string; observer?: boolean; timeoutMs?: number }
  ): Promise<Hello> {
    this.disconnect();
    const gen = this.connectGen;
    const timeoutMs = opts?.timeoutMs ?? 5000;
    let targetUrl = wsUrl;
    if (opts?.bearerToken) {
      const endpoint = ticketEndpointFor(wsUrl, Boolean(opts.observer));
      const ac = new AbortController();
      this.connectAbort = ac;
      let timedOut = false;
      const fetchTimer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
      try {
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${opts.bearerToken}` },
          signal: ac.signal,
        });
        if (this.connectGen !== gen) {
          throw new Error("Client disconnected");
        }
        if (!resp.ok) throw new Error(`Auth ticket exchange failed (HTTP ${resp.status})`);
        const body = (await resp.json()) as { ticket?: string };
        if (this.connectGen !== gen) {
          throw new Error("Client disconnected");
        }
        if (!body.ticket) throw new Error("Auth ticket response missing ticket");
        const u = new URL(wsUrl);
        u.searchParams.set("ticket", body.ticket);
        if (opts.observer) u.searchParams.set("role", "observer");
        targetUrl = u.toString();
      } catch (err) {
        if (this.connectGen !== gen) {
          throw new Error("Client disconnected");
        }
        if (timedOut) {
          throw new Error(`Auth ticket exchange timed out after ${timeoutMs}ms`);
        }
        throw err;
      } finally {
        clearTimeout(fetchTimer);
        if (this.connectAbort === ac) this.connectAbort = null;
      }
    } else if (opts?.observer) {
      const u = new URL(wsUrl);
      u.searchParams.set("role", "observer");
      targetUrl = u.toString();
    }

    if (this.connectGen !== gen) {
      throw new Error("Client disconnected");
    }

    return new Promise<Hello>((resolve, reject) => {
      const socket = new WebSocket(targetUrl);
      socket.binaryType = "arraybuffer";
      this.ws = socket;
      let settled = false;

      const finishOk = (h: Hello) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelHandshake === finishErr) this.cancelHandshake = null;
        resolve(h);
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelHandshake === finishErr) this.cancelHandshake = null;
        reject(err);
      };

      this.cancelHandshake = finishErr;

      const timer = setTimeout(() => {
        if (settled) return;
        finishErr(new Error(`RPC handshake timed out after ${timeoutMs}ms`));
        if (this.connectGen === gen && this.ws === socket) {
          this.disconnect();
        }
      }, timeoutMs);

      socket.onopen = () => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        try {
          socket.send(encodeFrame(Kind.Hello, encodeHello()));
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          finishErr(error);
          if (this.connectGen === gen && this.ws === socket) {
            this.disconnect();
          }
        }
      };
      socket.onerror = () => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        if (!settled) {
          finishErr(new Error(`WebSocket connection failed (${wsUrl})`));
          this.disconnect();
        }
      };
      socket.onclose = (ev) => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        const wasConnected = this.hello !== null;
        this.ws = null;
        this.hello = null;
        this.rx = new Uint8Array(0);
        this.failPending(new Error(`WebSocket closed (${ev.code})`));
        finishErr(new Error(`WebSocket closed before handshake (${ev.code})`));
        if (wasConnected) this.emit("close");
      };
      socket.onmessage = (ev) => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        try {
          const chunk = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(0);
          this.onBytes(chunk, finishOk);
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          const duringHandshake = !settled;
          finishErr(error);
          this.failPending(error);
          this.disconnect();
          if (!duringHandshake && this.listenerCount("error") > 0) {
            this.emit("error", error);
          }
        }
      };
    });
  }

  public disconnect(): void {
    this.connectGen++;
    if (this.connectAbort) {
      const ac = this.connectAbort;
      this.connectAbort = null;
      ac.abort();
    }
    const cancel = this.cancelHandshake;
    this.cancelHandshake = null;
    const s = this.ws;
    this.ws = null;
    this.hello = null;
    this.rx = new Uint8Array(0);
    if (s) {
      s.onopen = s.onmessage = s.onerror = s.onclose = null;
      try {
        s.close();
      } catch {
        // Ignore already-closed socket errors on teardown.
      }
    }
    if (cancel) cancel(new Error("Client disconnected"));
    this.failPending(new Error("Client disconnected"));
  }

  public async call(method: Method, args?: Uint8Array, timeoutMs = 5000): Promise<Uint8Array> {
    if (!this.connected || !this.ws) throw new Error("Not connected to ra8_emulator serve");
    const id = this.nextId++;
    const frame = encodeFrame(Kind.Request, encodeRequest(id, method, args));
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC method 0x${method.toString(16)} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(frame);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public subscribe(core: Core, topic: Topic, rateHz = 0): Promise<Uint8Array> {
    return this.call(Method.Subscribe, encodeSubscribe(core, topic, rateHz));
  }

  public async getBoardParts(): Promise<BoardParts> {
    return decodeBoardParts(await this.call(Method.BoardParts, encodeCoreOnly(Core.Cpu0)));
  }

  public async getDisplaySnapshot(
    format: DisplayFormat = DisplayFormat.Png,
    timeoutMs = 5000
  ): Promise<DisplaySnapshot> {
    const raw = await this.call(Method.DisplaySnapshot, encodeDisplaySnapshot(format), timeoutMs);
    return decodeDisplaySnapshot(raw);
  }

  public async getColorDisplaySnapshot(
    preferredFormat: DisplayFormat = DisplayFormat.Png,
    timeoutMs = 5000
  ): Promise<DisplaySnapshot> {
    try {
      return await this.getDisplaySnapshot(preferredFormat, timeoutMs);
    } catch (err) {
      if (
        preferredFormat === DisplayFormat.Rgba8888 &&
        err instanceof RpcError &&
        err.code === AppCode.TooLong
      ) {
        return this.getDisplaySnapshot(DisplayFormat.Png, timeoutMs);
      }
      throw err;
    }
  }

  public async now(core = Core.Cpu0): Promise<bigint> {
    return decodeNow(await this.call(Method.Now, encodeCoreOnly(core)));
  }

  public async run(budget = 0n): Promise<Uint8Array> {
    if (budget === 0n) {
      try {
        return await this.call(Method.Play, encodePlay(Direction.Fwd, 0n));
      } catch (err) {
        if (!(err instanceof RpcError) || err.code !== RpcCode.UnknownMethod) throw err;
      }
    }
    return this.call(Method.Run, encodeRun(Core.Cpu0, RunMode.Cont, budget));
  }

  public async pause(): Promise<void> {
    await this.call(Method.Interrupt, encodeCoreOnly(Core.Cpu0)).catch(() => undefined);
    await this.call(Method.Pause, encodeCoreOnly(Core.Cpu0));
  }

  public reset(): Promise<Uint8Array> {
    return this.call(Method.ResetImage, encodeCoreOnly(Core.Cpu0));
  }

  public seek(target: string): Promise<Uint8Array> {
    return this.call(Method.Seek, encodeSeek(target));
  }

  public sendInput(args: Parameters<typeof encodeInput>[0]): Promise<Uint8Array> {
    return this.call(Method.Input, encodeInput(args));
  }

  public sendUart(bytes: Uint8Array, core = Core.Cpu0): Promise<Uint8Array> {
    return this.call(Method.ConsoleInput, encodeConsoleInput(core, bytes));
  }

  private onBytes(chunk: Uint8Array, onHello: (h: Hello) => void): void {
    if (this.rx.length === 0) {
      this.rx = chunk;
    } else {
      const merged = new Uint8Array(this.rx.length + chunk.length);
      merged.set(this.rx, 0);
      merged.set(chunk, this.rx.length);
      this.rx = merged;
    }
    const { frames, remainder } = splitFrames(this.rx);
    this.rx =
      remainder.byteLength > 0 && remainder.buffer.byteLength > remainder.byteLength * 2
        ? remainder.slice()
        : remainder;
    for (const f of frames) {
      if (f.kind === Kind.Hello) {
        const h = decodeHello(f.payload);
        if (h.magic !== PROTOCOL_MAGIC || h.version !== PROTOCOL_VERSION) {
          throw new Error(`Protocol mismatch (magic=0x${h.magic.toString(16)}, v=${h.version})`);
        }
        this.hello = h;
        onHello(h);
        this.emit("connected", h);
      } else if (f.kind === Kind.Response) {
        const r = decodeResponse(f.payload);
        const wait = this.pending.get(r.id);
        if (!wait) continue;
        this.pending.delete(r.id);
        clearTimeout(wait.timer);
        if (r.ok) wait.resolve(r.payload);
        else wait.reject(new RpcError(r.code ?? 0));
      } else if (f.kind === Kind.Event) {
        const ev = decodeEvent(f.payload);
        if (ev.topic === Topic.LcdDirty) this.emit("lcd", decodeDirtyRect(ev.payload) as DirtyRect);
        else if (ev.topic === Topic.Uart) this.emit("uart", decodeUart(ev.payload) as UartEvent);
        else if (ev.topic === Topic.Session) this.emit("session", decodeSessionEvent(ev.payload) as SessionEvent);
      } else if (f.kind === Kind.Fault) {
        const fault = decodeFault(f.payload);
        throw new Error(`RPC fault: ${faultCodeName(fault.code)} (code=${fault.code}, peer v=${fault.version})`);
      }
    }
  }

  private failPending(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

interface SharedRpcEntry {
  client: Ra8RpcClient;
  refs: number;
  connectPromise: Promise<Hello> | null;
}

/**
 * Ref-counted pool keyed by wsUrl so co-open views (Board Panel + UART Console)
 * share one controller WebSocket instead of demoting the second client to observer.
 */
export class SharedRpcPool {
  private readonly entries = new Map<string, SharedRpcEntry>();

  public acquire(wsUrl: string): Ra8RpcClient {
    let entry = this.entries.get(wsUrl);
    if (!entry) {
      entry = { client: new Ra8RpcClient(), refs: 0, connectPromise: null };
      this.entries.set(wsUrl, entry);
    }
    entry.refs++;
    return entry.client;
  }

  public async ensureConnected(
    wsUrl: string,
    opts?: { bearerToken?: string; observer?: boolean; timeoutMs?: number; force?: boolean }
  ): Promise<Hello | null> {
    const entry = this.entries.get(wsUrl);
    if (!entry) return null;
    if (!opts?.force && entry.client.connected) return null;
    if (opts?.force || !entry.connectPromise) {
      const promise = entry.client.connect(wsUrl, opts).finally(() => {
        if (entry.connectPromise === promise) entry.connectPromise = null;
      });
      entry.connectPromise = promise;
    }
    return entry.connectPromise;
  }

  public release(wsUrl: string): void {
    const entry = this.entries.get(wsUrl);
    if (!entry) return;
    entry.refs--;
    if (entry.refs <= 0) {
      this.entries.delete(wsUrl);
      entry.connectPromise = null;
      entry.client.disconnect();
    }
  }

  public disposeAll(): void {
    for (const entry of this.entries.values()) {
      entry.connectPromise = null;
      entry.client.disconnect();
    }
    this.entries.clear();
  }
}

export const sharedRpcPool = new SharedRpcPool();
