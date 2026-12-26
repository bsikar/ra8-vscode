import { EventEmitter } from "node:events";
import {
  type BoardParts,
  Core,
  type DirtyRect,
  type Hello,
  type InputKind,
  Kind,
  Method,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  RunMode,
  type SessionEvent,
  Topic,
  type UartEvent,
  decodeBoardParts,
  decodeDirtyRect,
  decodeEvent,
  decodeFault,
  decodeHello,
  decodeResponse,
  decodeSessionEvent,
  decodeUart,
  encodeConsoleInput,
  encodeCoreOnly,
  encodeFrame,
  encodeHello,
  encodeInput,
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

  public get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.hello !== null;
  }

  public async connect(
    wsUrl: string,
    opts?: { bearerToken?: string; observer?: boolean; timeoutMs?: number }
  ): Promise<Hello> {
    this.disconnect();
    const timeoutMs = opts?.timeoutMs ?? 5000;
    let targetUrl = wsUrl;
    if (opts?.bearerToken) {
      const endpoint = ticketEndpointFor(wsUrl, Boolean(opts.observer));
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.bearerToken}` },
      });
      if (!resp.ok) throw new Error(`Auth ticket exchange failed (HTTP ${resp.status})`);
      const body = (await resp.json()) as { ticket?: string };
      if (!body.ticket) throw new Error("Auth ticket response missing ticket");
      const u = new URL(wsUrl);
      u.searchParams.set("ticket", body.ticket);
      if (opts.observer) u.searchParams.set("role", "observer");
      targetUrl = u.toString();
    } else if (opts?.observer) {
      const u = new URL(wsUrl);
      u.searchParams.set("role", "observer");
      targetUrl = u.toString();
    }

    return new Promise<Hello>((resolve, reject) => {
      const socket = new WebSocket(targetUrl);
      socket.binaryType = "arraybuffer";
      this.ws = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.disconnect();
        reject(new Error(`RPC handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      socket.onopen = () => {
        socket.send(encodeFrame(Kind.Hello, encodeHello()));
      };
      socket.onerror = () => finishErr(new Error(`WebSocket connection failed (${wsUrl})`));
      socket.onclose = (ev) => {
        this.failPending(new Error(`WebSocket closed (${ev.code})`));
        this.hello = null;
        this.ws = null;
        finishErr(new Error(`WebSocket closed before handshake (${ev.code})`));
        this.emit("close");
      };
      socket.onmessage = (ev) => {
        try {
          const chunk = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(0);
          this.onBytes(chunk, (h) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(h);
            }
          });
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          finishErr(error);
          this.failPending(error);
          this.disconnect();
          if (this.listenerCount("error") > 0) this.emit("error", error);
        }
      };
    });
  }

  public disconnect(): void {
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
      this.ws!.send(frame);
    });
  }

  public subscribe(core: Core, topic: Topic, rateHz = 0): Promise<Uint8Array> {
    return this.call(Method.Subscribe, encodeSubscribe(core, topic, rateHz));
  }

  public async getBoardParts(): Promise<BoardParts> {
    return decodeBoardParts(await this.call(Method.BoardParts, encodeCoreOnly(Core.Cpu0)));
  }

  public run(budget = 0n): Promise<Uint8Array> {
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
    this.rx = remainder;
    for (const f of frames) {
      if (f.kind === Kind.Hello) {
        const h = decodeHello(f.payload);
        if (h.magic !== PROTOCOL_MAGIC || h.version !== PROTOCOL_VERSION) {
          throw new Error(`Protocol mismatch (magic=0x${h.magic.toString(16)}, v=${h.version})`);
        }
        this.hello = h;
        onHello(h);
      } else if (f.kind === Kind.Response) {
        const r = decodeResponse(f.payload);
        const wait = this.pending.get(r.id);
        if (!wait) continue;
        this.pending.delete(r.id);
        clearTimeout(wait.timer);
        if (r.ok) wait.resolve(r.payload);
        else wait.reject(new Error(`RPC error code ${r.code ?? 0}`));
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
