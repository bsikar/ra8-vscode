import { EventEmitter } from "node:events";
import {
  AppCode,
  type BoardParts,
  Core,
  type CoverageSnapshot,
  Direction,
  type DirtyRect,
  DisplayFormat,
  type DisplaySnapshot,
  type Hello,
  Kind,
  type LabAudioPoll,
  type LabLogicSnapshot,
  type LogicFormat,
  MAX_CONSOLE_INPUT_BYTES,
  Method,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  RpcCode,
  RunMode,
  type SessionEvent,
  Topic,
  UART_CHANNEL_ALL,
  type UartEvent,
  type UartTailReply,
  buildAuthSubprotocols,
  decodeBoardParts,
  decodeCoverageSnapshot,
  decodeDirtyRect,
  decodeDisplaySnapshot,
  decodeEvent,
  decodeFault,
  decodeHello,
  decodeLabAudioPoll,
  decodeLabLogicSnapshot,
  decodeNow,
  decodeResponse,
  decodeSessionEvent,
  decodeUart,
  decodeUartTail,
  encodeConsoleInput,
  encodeCoreOnly,
  encodeDisplaySnapshot,
  encodeFrame,
  encodeHello,
  encodeInput,
  encodeLabAudioPoll,
  encodeLabLogicSnapshot,
  encodePlay,
  encodeRequest,
  encodeRun,
  encodeSeek,
  encodeSubscribe,
  encodeUartTail,
  faultCodeName,
  isObserverCaps,
  normalizePoolKey,
  rpcErrorMessage,
  splitFrames,
  ticketEndpointFor,
  validateServeWsUrl,
} from "./wire";

interface PendingCall {
  resolve: (payload: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RpcError extends Error {
  public readonly code: number;

  public constructor(code: number) {
    super(`${rpcErrorMessage(code)} (code ${code})`);
    this.name = "RpcError";
    this.code = code;
  }
}

export class AuthRequiredError extends Error {
  public readonly status?: number;

  public constructor(message: string, status?: number) {
    super(message);
    this.name = "AuthRequiredError";
    this.status = status;
  }
}

export interface ConnectOptions {
  bearerToken?: string;
  observer?: boolean;
  timeoutMs?: number;
  /** Prefer `Sec-WebSocket-Protocol: ra8-rpc, ra8-bearer.<token>` directly instead of `/auth/ws-ticket`. */
  useBearerSubprotocol?: boolean;
}

/**
 * Thin WebSocket RPC client for `ra8_emulator serve`.
 * Supports `POST /auth/ws-ticket` bearer-token exchange (delivering the ticket via
 * `Sec-WebSocket-Protocol: ra8-rpc, ra8-ticket.<ticket>` to avoid query-string leakage)
 * and `Sec-WebSocket-Protocol: ra8-rpc, ra8-bearer.<tok>` fallback (token kept in memory only).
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

  public get isObserver(): boolean {
    return this.hello !== null && isObserverCaps(this.hello.caps);
  }

  private async probeHttpAuthChallenge(
    wsUrl: string,
    observer: boolean,
    timeoutMs: number
  ): Promise<number | null> {
    let endpoint: string;
    try {
      endpoint = ticketEndpointFor(wsUrl, observer);
    } catch {
      return null;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(timeoutMs, 1500));
    if (typeof timer.unref === "function") timer.unref();
    try {
      const resp = await fetch(endpoint, { method: "POST", signal: ac.signal });
      if (resp.status === 401 || resp.status === 403) {
        return resp.status;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async connect(wsUrl: string, opts?: ConnectOptions): Promise<Hello> {
    this.disconnect(true);
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error("Global WebSocket API is unavailable in this host runtime");
    }
    const parsedUrl = validateServeWsUrl(wsUrl);
    const gen = this.connectGen;
    const timeoutMs = opts?.timeoutMs ?? 5000;
    let targetUrl = parsedUrl.toString();
    let protocols: string[] | undefined;

    if (opts?.bearerToken) {
      if (opts.useBearerSubprotocol) {
        const sub = buildAuthSubprotocols("bearer", opts.bearerToken);
        if (!sub) {
          throw new Error("Bearer token contains characters invalid for Sec-WebSocket-Protocol");
        }
        protocols = sub;
        if (opts.observer) {
          const u = new URL(targetUrl);
          u.searchParams.set("role", "observer");
          targetUrl = u.toString();
        }
      } else {
        const endpoint = ticketEndpointFor(targetUrl, Boolean(opts.observer));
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
          if (resp.status === 401 || resp.status === 403) {
            throw new AuthRequiredError(`Auth ticket exchange rejected (HTTP ${resp.status})`, resp.status);
          }
          if (resp.status === 404 || resp.status === 405) {
            // Fall back to RFC 6455 subprotocol bearer auth if server omits `/auth/ws-ticket`.
            const sub = buildAuthSubprotocols("bearer", opts.bearerToken);
            if (!sub) {
              throw new Error(`Auth ticket endpoint unavailable (HTTP ${resp.status}) and token is not valid for subprotocol auth`);
            }
            protocols = sub;
            if (opts.observer) {
              const u = new URL(targetUrl);
              u.searchParams.set("role", "observer");
              targetUrl = u.toString();
            }
          } else {
            if (!resp.ok) throw new Error(`Auth ticket exchange failed (HTTP ${resp.status})`);
            const body = (await resp.json()) as { ticket?: string };
            if (this.connectGen !== gen) {
              throw new Error("Client disconnected");
            }
            if (!body.ticket) throw new Error("Auth ticket response missing ticket");
            const ticketProtocols = buildAuthSubprotocols("ticket", body.ticket);
            if (ticketProtocols) {
              protocols = ticketProtocols;
              if (opts.observer) {
                const u = new URL(targetUrl);
                u.searchParams.set("role", "observer");
                targetUrl = u.toString();
              }
            } else {
              const u = new URL(targetUrl);
              u.searchParams.set("ticket", body.ticket);
              if (opts.observer) u.searchParams.set("role", "observer");
              targetUrl = u.toString();
            }
          }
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
      }
    } else if (opts?.observer) {
      const u = new URL(targetUrl);
      u.searchParams.set("role", "observer");
      targetUrl = u.toString();
    }

    if (this.connectGen !== gen) {
      throw new Error("Client disconnected");
    }

    return new Promise<Hello>((resolve, reject) => {
      const socket = protocols ? new WebSocket(targetUrl, protocols) : new WebSocket(targetUrl);
      socket.binaryType = "arraybuffer";
      this.ws = socket;
      let settled = false;
      let sawError = false;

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
      // Defer error rejection to `onclose` so WS close codes (1008/4401/4403) and HTTP 401/403
      // upgrade rejections on authenticated loopback servers are detected as `AuthRequiredError`.
      socket.onerror = () => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        sawError = true;
      };
      socket.onclose = (ev) => {
        if (this.connectGen !== gen || this.ws !== socket) return;
        const wasConnected = this.hello !== null;
        this.ws = null;
        this.hello = null;
        this.rx = new Uint8Array(0);
        this.failPending(new Error(`WebSocket closed (${ev.code})`));
        if (!settled) {
          if (ev.code === 1008 || ev.code === 4401 || ev.code === 4403) {
            const status = ev.code === 4403 ? 403 : 401;
            finishErr(new AuthRequiredError(`Authentication required (WebSocket close ${ev.code})`, status));
          } else if (!wasConnected && !opts?.bearerToken && (sawError || ev.code === 1006)) {
            void this.probeHttpAuthChallenge(wsUrl, Boolean(opts?.observer), timeoutMs).then((status) => {
              if (settled || this.connectGen !== gen) return;
              if (status !== null) {
                finishErr(new AuthRequiredError(`Authentication required (HTTP ${status})`, status));
              } else {
                finishErr(
                  new Error(
                    sawError
                      ? `WebSocket connection failed (${wsUrl})`
                      : `WebSocket closed before handshake (${ev.code})`
                  )
                );
              }
            });
          } else {
            finishErr(
              new Error(
                sawError
                  ? `WebSocket connection failed (${wsUrl})`
                  : `WebSocket closed before handshake (${ev.code})`
              )
            );
          }
        }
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
          const wasConnected = this.hello !== null;
          finishErr(error);
          this.failPending(error);
          this.disconnect();
          if (!duringHandshake && this.listenerCount("error") > 0) {
            this.emit("error", error);
          }
          if (wasConnected) {
            this.emit("close");
          }
        }
      };
    });
  }

  public disconnect(emitClose = false): void {
    const wasConnected = this.hello !== null;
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
    if (emitClose && wasConnected) {
      this.emit("close");
    }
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

  public async getCoverageSnapshot(core = Core.Cpu0, timeoutMs = 5000): Promise<CoverageSnapshot | null> {
    try {
      return decodeCoverageSnapshot(
        await this.call(Method.CoverageSnapshot, encodeCoreOnly(core), timeoutMs)
      );
    } catch (err) {
      if (
        err instanceof RpcError &&
        (err.code === AppCode.Refused || err.code === RpcCode.UnknownMethod)
      ) {
        return null;
      }
      throw err;
    }
  }

  public async resetCoverage(core = Core.Cpu0, timeoutMs = 5000): Promise<boolean> {
    try {
      await this.call(Method.CoverageReset, encodeCoreOnly(core), timeoutMs);
      return true;
    } catch (err) {
      if (
        err instanceof RpcError &&
        (err.code === AppCode.Refused || err.code === RpcCode.UnknownMethod)
      ) {
        return false;
      }
      throw err;
    }
  }

  public async getLabLogicSnapshot(
    args?: { sinceNs?: bigint; untilNs?: bigint; maxEvents?: number; format?: LogicFormat },
    timeoutMs = 5000
  ): Promise<LabLogicSnapshot | null> {
    try {
      return decodeLabLogicSnapshot(
        await this.call(Method.LabLogicSnapshot, encodeLabLogicSnapshot(args), timeoutMs)
      );
    } catch (err) {
      if (
        err instanceof RpcError &&
        (err.code === AppCode.Refused || err.code === RpcCode.UnknownMethod)
      ) {
        return null;
      }
      throw err;
    }
  }

  public async pollLabAudio(
    sinceSeq = 0n,
    maxSamples = 8192,
    timeoutMs = 5000
  ): Promise<LabAudioPoll | null> {
    try {
      return decodeLabAudioPoll(
        await this.call(Method.LabAudioPoll, encodeLabAudioPoll(sinceSeq, maxSamples), timeoutMs)
      );
    } catch (err) {
      if (
        err instanceof RpcError &&
        (err.code === AppCode.Refused || err.code === RpcCode.UnknownMethod)
      ) {
        return null;
      }
      throw err;
    }
  }

  public async getUartTail(
    channel = UART_CHANNEL_ALL,
    sinceSeq = 0n,
    maxBytes = 16_384,
    timeoutMs = 5000
  ): Promise<UartTailReply | null> {
    try {
      return decodeUartTail(
        await this.call(Method.UartTail, encodeUartTail(channel, sinceSeq, maxBytes), timeoutMs)
      );
    } catch (err) {
      if (
        err instanceof RpcError &&
        (err.code === AppCode.Refused || err.code === RpcCode.UnknownMethod)
      ) {
        return null;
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
        if (
          !(err instanceof RpcError) ||
          (err.code !== RpcCode.UnknownMethod && err.code !== AppCode.Refused)
        ) {
          throw err;
        }
      }
    }
    return this.call(Method.Run, encodeRun(Core.Cpu0, RunMode.Cont, budget));
  }

  public async pause(): Promise<void> {
    await this.call(Method.Interrupt, encodeCoreOnly(Core.Cpu0)).catch(() => undefined);
    await this.call(Method.Pause, encodeCoreOnly(Core.Cpu0));
  }

  public async reset(): Promise<Uint8Array> {
    // `ResetImage` (`0x013F`) refuses (`AppCode.Refused`) while a transport playback job is running.
    await this.pause().catch(() => undefined);
    return this.call(Method.ResetImage, encodeCoreOnly(Core.Cpu0));
  }

  public seek(target: string): Promise<Uint8Array> {
    return this.call(Method.Seek, encodeSeek(target));
  }

  public sendInput(args: Parameters<typeof encodeInput>[0]): Promise<Uint8Array> {
    return this.call(Method.Input, encodeInput(args));
  }

  public async sendUart(bytes: Uint8Array, core = Core.Cpu0): Promise<Uint8Array> {
    if (bytes.length <= MAX_CONSOLE_INPUT_BYTES) {
      return this.call(Method.ConsoleInput, encodeConsoleInput(core, bytes));
    }
    let last: Uint8Array = new Uint8Array(0);
    for (let off = 0; off < bytes.length; off += MAX_CONSOLE_INPUT_BYTES) {
      const chunk = bytes.subarray(off, Math.min(off + MAX_CONSOLE_INPUT_BYTES, bytes.length));
      last = await this.call(Method.ConsoleInput, encodeConsoleInput(core, chunk));
    }
    return last;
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
      if (f.kind === Kind.Fault) {
        const fault = decodeFault(f.payload);
        throw new Error(`RPC fault: ${faultCodeName(fault.code)} (code=${fault.code}, peer v=${fault.version})`);
      }
      if (this.hello === null) {
        if (f.kind !== Kind.Hello) {
          throw new Error(`Protocol error: expected Hello before frame kind ${f.kind}`);
        }
        const h = decodeHello(f.payload);
        if (h.magic !== PROTOCOL_MAGIC || h.version !== PROTOCOL_VERSION) {
          throw new Error(`Protocol mismatch (magic=0x${h.magic.toString(16)}, v=${h.version})`);
        }
        this.hello = h;
        onHello(h);
        this.emit("connected", h);
        continue;
      }
      if (f.kind === Kind.Hello) {
        throw new Error("Protocol error: unexpected duplicate Hello");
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
 * Ref-counted pool keyed by normalized `wsUrl` so co-open views (Board Panel + UART Console)
 * share one controller WebSocket instead of demoting the second client to observer.
 */
export class SharedRpcPool {
  private readonly entries = new Map<string, SharedRpcEntry>();

  public acquire(wsUrl: string): Ra8RpcClient {
    const key = normalizePoolKey(wsUrl);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { client: new Ra8RpcClient(), refs: 0, connectPromise: null };
      this.entries.set(key, entry);
    }
    entry.refs++;
    return entry.client;
  }

  public async ensureConnected(
    wsUrl: string,
    opts?: ConnectOptions & { force?: boolean }
  ): Promise<Hello | null> {
    const key = normalizePoolKey(wsUrl);
    const entry = this.entries.get(key);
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
    const key = normalizePoolKey(wsUrl);
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refs--;
    if (entry.refs <= 0) {
      this.entries.delete(key);
      entry.connectPromise = null;
      entry.client.disconnect();
    }
  }

  public disposeAll(): void {
    for (const entry of this.entries.values()) {
      entry.connectPromise = null;
      entry.client.disconnect(true);
    }
    this.entries.clear();
  }
}

export const sharedRpcPool = new SharedRpcPool();
