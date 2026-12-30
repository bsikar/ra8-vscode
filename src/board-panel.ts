import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { AuthRequiredError, type Ra8RpcClient, RpcError, sharedRpcPool } from "./rpc-client";
import {
  AppCode,
  Core,
  type DirtyRect,
  DisplayFormat,
  EventKind,
  InputKind,
  LogicFormat,
  MAX_DISPLAY_DIM,
  RpcCode,
  type SessionEvent,
  Topic,
  chooseSnapshotFormat,
  contrastTextForHex,
  decodeLedEvent,
  dirtyRectToRgba,
  displaySnapshotToRgba,
  isGrayscaleDirtyRect,
  isLoopbackUrl,
  normalizePoolKey,
  rgb565ToCssHex,
  validateServeWsUrl,
} from "./wire";

const SNAPSHOT_MIN_INTERVAL_MS = 33; // ~30 Hz cap for color snapshot refreshes
const AUDIO_POLL_INTERVAL_MS = 40;
const AUDIO_POLL_MAX_SAMPLES = 8192; // 8192 i16 samples / 40ms = 204.8k samples/s (> 96k/s for 48 kHz stereo)
const AUDIO_PRIME_MAX_DRAIN_CHUNKS = 8;
const MAX_PENDING_GRAY_RECTS = 16;
const RECONNECT_MAX_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 10_000;

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function parseClampedCoord(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(MAX_DISPLAY_DIM - 1, Math.round(raw)));
}

function parseButtonIndex(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 0xff) return null;
  return raw;
}

function parseDurationNs(raw: unknown, fallbackNs: bigint): bigint {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallbackNs;
  const clampedMs = Math.min(30_000, Math.max(0, Math.round(raw)));
  return BigInt(clampedMs) * 1_000_000n;
}

export function defaultSaveUri(filename: string): vscode.Uri {
  const folderUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (folderUri) {
    return vscode.Uri.joinPath(folderUri, filename);
  }
  return vscode.Uri.file(path.join(os.homedir(), filename));
}

export function formatVirtualTime(ns: bigint): string {
  if (ns < 1_000n) return `${ns} ns`;
  if (ns < 1_000_000n) return `${(Number(ns) / 1e3).toFixed(1)} us`;
  if (ns < 1_000_000_000n) return `${(Number(ns) / 1e6).toFixed(2)} ms`;
  return `${(Number(ns) / 1e9).toFixed(3)} s`;
}

export type TokenPrompter = (wsUrl: string, reason?: string) => Promise<string | undefined>;

/**
 * Single-pass live GLCDC/e-paper board panel for VS Code.
 * Renders full-color RGB frames via `0x01D2` (`display_snapshot` PNG / RGBA8888 / RGB565),
 * falling back cleanly to `DirtyRect` events on older servers without `0x01D2`.
 */
export class BoardPanel {
  private static current: BoardPanel | null = null;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly promptToken?: TokenPrompter;
  private rpc: Ra8RpcClient;
  private rpcUrl: string;
  private tokenOrigin: string | null;
  private bearerToken?: string;
  private disposed = false;
  private lastRpcError: Error | null = null;
  private displaySnapshotSupported: boolean | null = null;
  private forcePngSnapshot = false;
  private snapshotInFlight = false;
  private snapshotDirty = false;
  private snapshotSeq = 0;
  private connectGen = 0;
  private connecting = false;
  private manualReconnect = false;
  private targetPaused = false;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private audioTimer: ReturnType<typeof setInterval> | null = null;
  private audioGen = 0;
  private audioInFlight = false;
  private audioPrimed = false;
  private audioNextSeq = 0n;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private lastSnapshotMs = 0;
  private panelWidth = 0;
  private panelHeight = 0;
  private pendingGrayRects: DirtyRect[] = [];

  private readonly onLcd = (rect: DirtyRect) => {
    if (this.disposed || rect.width === 0 || rect.height === 0) return;
    this.postVirtualTime(rect.virtualNs);
    if (!isGrayscaleDirtyRect(rect) || this.displaySnapshotSupported === false) {
      this.postDirtyRect(rect);
      return;
    }
    if (this.displaySnapshotSupported === null) {
      if (this.pendingGrayRects.length >= MAX_PENDING_GRAY_RECTS) {
        this.pendingGrayRects.shift();
      }
      this.pendingGrayRects.push(rect);
    }
    this.scheduleColorSnapshot(false);
  };
  private readonly onSession = (ev: SessionEvent) => {
    if (this.disposed || ev.kind !== EventKind.LedChanged) return;
    const led = decodeLedEvent(ev.address);
    void this.panel.webview.postMessage({ type: "led", ...led });
  };
  private readonly onRpcConnected = () => {
    if (this.disposed) return;
    this.cancelAutoReconnect();
    void this.bootstrapSession(this.connectGen);
  };
  private readonly onRpcError = (err: Error) => {
    this.lastRpcError = err;
    if (!this.rpc.connected) {
      this.clearSnapshotTimer();
      this.stopAudioPolling();
      if (!this.disposed) {
        void this.panel.webview.postMessage({ type: "audioState", active: false });
        void this.panel.webview.postMessage({ type: "connectionState", connected: false, observer: false });
      }
    }
    if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: `Error: ${err.message}` });
  };
  private readonly onRpcClose = () => {
    this.clearSnapshotTimer();
    this.stopAudioPolling();
    if (!this.disposed) {
      void this.panel.webview.postMessage({ type: "audioState", active: false });
      void this.panel.webview.postMessage({ type: "connectionState", connected: false, observer: false });
      void this.panel.webview.postMessage({ type: "status", text: "Disconnected" });
      if (!this.manualReconnect && !this.connecting) {
        this.scheduleAutoReconnect();
      }
    }
  };

  public static open(wsUrl: string, bearerToken?: string, promptToken?: TokenPrompter): void {
    if (BoardPanel.current) {
      const existing = BoardPanel.current;
      existing.panel.reveal(vscode.ViewColumn.Beside);
      if (normalizePoolKey(wsUrl) !== normalizePoolKey(existing.rpcUrl)) {
        existing.tokenOrigin = originOf(wsUrl);
        existing.bearerToken = bearerToken;
        void existing.panel.webview.postMessage({ type: "url", url: wsUrl });
        void existing.connect(wsUrl, bearerToken, false);
      } else if (!existing.rpc.connected && !existing.connecting) {
        if (bearerToken !== undefined) {
          existing.tokenOrigin = originOf(wsUrl);
          existing.bearerToken = bearerToken;
        }
        void existing.connect(wsUrl, existing.bearerToken, true);
      }
      return;
    }
    BoardPanel.current = new BoardPanel(wsUrl, bearerToken, promptToken);
  }

  public static disposeCurrent(): void {
    const current = BoardPanel.current;
    if (!current) return;
    current.panel.dispose();
    current.dispose();
  }

  private constructor(wsUrl: string, bearerToken?: string, promptToken?: TokenPrompter) {
    this.tokenOrigin = originOf(wsUrl);
    this.bearerToken = bearerToken;
    this.promptToken = promptToken;
    this.rpcUrl = wsUrl;
    this.rpc = sharedRpcPool.acquire(wsUrl);
    this.panel = vscode.window.createWebviewPanel(
      "ra8Board",
      "RA8 Live Board",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    this.panel.webview.html = this.buildHtml(wsUrl);

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg: unknown) => {
        if (typeof msg !== "object" || msg === null) return;
        void this.handleWebviewMessage(msg as Record<string, unknown>);
      }),
      this.panel.onDidDispose(() => this.dispose())
    );

    this.attachRpcListeners(this.rpc);
    void this.connect(wsUrl, bearerToken, false);
  }

  private attachRpcListeners(client: Ra8RpcClient): void {
    client.on("lcd", this.onLcd);
    client.on("session", this.onSession);
    client.on("connected", this.onRpcConnected);
    client.on("error", this.onRpcError);
    client.on("close", this.onRpcClose);
  }

  private detachRpcListeners(client: Ra8RpcClient): void {
    client.off("lcd", this.onLcd);
    client.off("session", this.onSession);
    client.off("connected", this.onRpcConnected);
    client.off("error", this.onRpcError);
    client.off("close", this.onRpcClose);
  }

  private clearSnapshotTimer(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
  }

  private stopAudioPolling(): void {
    this.audioGen++;
    if (this.audioTimer) {
      clearInterval(this.audioTimer);
      this.audioTimer = null;
    }
    this.audioInFlight = false;
    this.audioPrimed = false;
  }

  private cancelAutoReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    if (!this.disposed) {
      void this.panel.webview.postMessage({ type: "reconnecting", active: false });
    }
  }

  private scheduleAutoReconnect(): void {
    if (this.disposed || this.reconnectTimer || this.connecting) return;
    if (this.reconnectAttempt >= RECONNECT_MAX_ATTEMPTS) {
      void this.panel.webview.postMessage({ type: "reconnecting", active: false });
      void this.panel.webview.postMessage({
        type: "status",
        text: "Disconnected (click Connect to retry)",
      });
      return;
    }
    const delayMs = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt++;
    const attempt = this.reconnectAttempt;
    void this.panel.webview.postMessage({ type: "reconnecting", active: true });
    void this.panel.webview.postMessage({
      type: "status",
      text: `Reconnecting in ${(delayMs / 1000).toFixed(0)}s (attempt ${attempt}/${RECONNECT_MAX_ATTEMPTS})...`,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.rpc.connected || this.connecting) return;
      void this.connect(this.rpcUrl, this.bearerToken, true, true);
    }, delayMs);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  private postVirtualTime(ns: bigint): void {
    if (this.disposed) return;
    void this.panel.webview.postMessage({ type: "virtualTime", text: formatVirtualTime(ns) });
  }

  private postDirtyRect(rect: DirtyRect): void {
    try {
      const rgba = dirtyRectToRgba(rect);
      void this.panel.webview.postMessage({
        type: "lcd",
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        rgba,
      });
    } catch (err) {
      // Never throw synchronously out of EventEmitter("lcd") and kill the shared WebSocket.
      const detail = err instanceof Error ? err.message : String(err);
      void this.panel.webview.postMessage({ type: "status", text: `Ignored malformed LCD rect: ${detail}` });
    }
  }

  private scheduleColorSnapshot(immediate: boolean): void {
    if (this.disposed || !this.rpc.connected || this.displaySnapshotSupported === false) return;
    if (this.snapshotInFlight) {
      this.snapshotDirty = true;
      return;
    }
    const elapsed = Date.now() - this.lastSnapshotMs;
    const delay = immediate || elapsed >= SNAPSHOT_MIN_INTERVAL_MS ? 0 : SNAPSHOT_MIN_INTERVAL_MS - elapsed;
    if (delay === 0) {
      this.clearSnapshotTimer();
      void this.fetchColorSnapshot();
    } else if (!this.snapshotTimer) {
      this.snapshotTimer = setTimeout(() => {
        this.snapshotTimer = null;
        void this.fetchColorSnapshot();
      }, delay);
    }
  }

  private async fetchColorSnapshot(): Promise<void> {
    if (
      this.disposed ||
      !this.rpc.connected ||
      this.displaySnapshotSupported === false ||
      this.snapshotInFlight
    ) {
      return;
    }
    this.snapshotInFlight = true;
    this.snapshotDirty = false;
    const gen = this.connectGen;
    const preferred = chooseSnapshotFormat(this.panelWidth, this.panelHeight, this.forcePngSnapshot);
    try {
      const snap = await this.rpc.getColorDisplaySnapshot(preferred);
      if (gen !== this.connectGen || this.disposed) return;
      if (snap.format === DisplayFormat.Png && preferred === DisplayFormat.Rgba8888) {
        this.forcePngSnapshot = true;
      }
      this.displaySnapshotSupported = true;
      this.pendingGrayRects.length = 0;
      this.lastSnapshotMs = Date.now();
      this.postVirtualTime(snap.virtualNs);
      if (snap.width === 0 || snap.height === 0) return;
      this.panelWidth = snap.width;
      this.panelHeight = snap.height;
      const seq = ++this.snapshotSeq;
      const rgba = displaySnapshotToRgba(snap);
      if (rgba) {
        // Send plain Uint8Array over VS Code webview IPC (not Uint8ClampedArray).
        await this.panel.webview.postMessage({
          type: "snapshot",
          format: "rgba8888",
          seq,
          width: snap.width,
          height: snap.height,
          rgba: rgba.slice(),
        });
      } else {
        await this.panel.webview.postMessage({
          type: "snapshot",
          format: "png",
          seq,
          width: snap.width,
          height: snap.height,
          png: snap.bytes.slice(),
        });
      }
    } catch (err) {
      if (gen !== this.connectGen || this.disposed) return;
      if (err instanceof RpcError) {
        if (err.code === RpcCode.UnknownMethod) {
          this.displaySnapshotSupported = false;
          const queued = this.pendingGrayRects.splice(0, this.pendingGrayRects.length);
          for (const rect of queued) {
            if (!this.disposed) this.postDirtyRect(rect);
          }
        } else if (err.code === AppCode.TooLong) {
          this.forcePngSnapshot = true;
        }
      }
    } finally {
      if (gen === this.connectGen) {
        this.snapshotInFlight = false;
        if (
          this.snapshotDirty &&
          !this.disposed &&
          this.rpc.connected &&
          this.displaySnapshotSupported !== false
        ) {
          this.scheduleColorSnapshot(false);
        }
      }
    }
  }

  private async bootstrapSession(gen: number): Promise<void> {
    if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
    try {
      await this.rpc.subscribe(Core.Cpu0, Topic.LcdDirty, 60);
      if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
      await this.rpc.subscribe(Core.Cpu0, Topic.Session);
      if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
      const parts = await this.rpc.getBoardParts().catch(() => null);
      if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
      if (parts) {
        this.panelWidth = parts.panelWidth;
        this.panelHeight = parts.panelHeight;
        const ledColorCss = parts.ledColors.map((c) => rgb565ToCssHex(c));
        const ledTextCss = ledColorCss.map((hex) => contrastTextForHex(hex));
        await this.panel.webview.postMessage({
          type: "parts",
          parts: { ...parts, ledColorCss, ledTextCss },
        });
      }
      if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
      const nowNs = await this.rpc.now(Core.Cpu0).catch(() => null);
      if (nowNs !== null && gen === this.connectGen && !this.disposed) {
        this.postVirtualTime(nowNs);
      }
      const roleNote = this.rpc.isObserver ? " [observer]" : "";
      await this.panel.webview.postMessage({
        type: "connectionState",
        connected: true,
        observer: this.rpc.isObserver,
      });
      await this.panel.webview.postMessage({
        type: "status",
        text: `Connected (${this.rpcUrl})${roleNote}`,
      });
      this.scheduleColorSnapshot(true);
    } catch (err) {
      if (gen !== this.connectGen || this.disposed || err === this.lastRpcError) return;
      const detail = err instanceof Error ? err.message : String(err);
      await this.panel.webview.postMessage({ type: "status", text: `Error: ${detail}` });
    }
  }

  private async connect(
    wsUrl: string,
    bearerToken?: string,
    force = false,
    fromAutoReconnect = false
  ): Promise<void> {
    this.lastRpcError = null;
    if (!fromAutoReconnect) {
      this.cancelAutoReconnect();
    }
    const gen = ++this.connectGen;
    this.connecting = true;
    this.manualReconnect = force && !fromAutoReconnect;
    this.clearSnapshotTimer();
    this.stopAudioPolling();
    this.displaySnapshotSupported = null;
    this.forcePngSnapshot = false;
    this.snapshotInFlight = false;
    this.snapshotDirty = false;
    this.panelWidth = 0;
    this.panelHeight = 0;
    this.pendingGrayRects.length = 0;
    try {
      validateServeWsUrl(wsUrl);
      if (gen !== this.connectGen || this.disposed) return;
      if (normalizePoolKey(wsUrl) !== normalizePoolKey(this.rpcUrl)) {
        this.detachRpcListeners(this.rpc);
        sharedRpcPool.release(this.rpcUrl);
        this.rpcUrl = wsUrl;
        this.rpc = sharedRpcPool.acquire(wsUrl);
        this.attachRpcListeners(this.rpc);
      }
      await this.panel.webview.postMessage({ type: "connecting", active: true });
      await this.panel.webview.postMessage({ type: "status", text: `Connecting to ${wsUrl}...` });
      if (gen !== this.connectGen || this.disposed) return;
      let hello: unknown;
      try {
        hello = await sharedRpcPool.ensureConnected(wsUrl, { bearerToken, force });
      } catch (err) {
        if (err instanceof AuthRequiredError && this.promptToken) {
          this.cancelAutoReconnect();
          const prompted = await this.promptToken(wsUrl, "Authentication required");
          if (gen !== this.connectGen || this.disposed) return;
          if (prompted !== undefined && prompted.length > 0) {
            this.bearerToken = prompted;
            this.tokenOrigin = originOf(wsUrl);
            hello = await sharedRpcPool.ensureConnected(wsUrl, { bearerToken: prompted, force: true });
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (gen !== this.connectGen || this.disposed) return;
      this.cancelAutoReconnect();
      // When ensureConnected returns null, the pooled client was already connected (so "connected" did not re-fire).
      if (hello === null && this.rpc.connected) {
        await this.bootstrapSession(gen);
      }
    } catch (err) {
      if (gen !== this.connectGen || this.disposed || err === this.lastRpcError) return;
      const detail = err instanceof Error ? err.message : String(err);
      await this.panel.webview.postMessage({ type: "connectionState", connected: false, observer: false });
      await this.panel.webview.postMessage({ type: "status", text: `Error: ${detail}` });
      if (fromAutoReconnect && !(err instanceof AuthRequiredError)) {
        this.scheduleAutoReconnect();
      }
    } finally {
      if (gen === this.connectGen) {
        this.connecting = false;
        this.manualReconnect = false;
        if (!this.disposed) {
          await this.panel.webview.postMessage({ type: "connecting", active: false });
        }
      }
    }
  }

  private async savePngSnapshot(): Promise<void> {
    const snap = await this.rpc.getDisplaySnapshot(DisplayFormat.Png);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: defaultSaveUri("ra8-display.png"),
      filters: { "PNG Image": ["png"] },
      saveLabel: "Save Display PNG",
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, snap.bytes.slice());
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Saved RA8 display snapshot ({0}x{1}) to {2}", snap.width, snap.height, uri.fsPath)
    );
  }

  private async exportVcd(): Promise<void> {
    const snap = await this.rpc.getLabLogicSnapshot({ format: LogicFormat.Vcd });
    if (!snap) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t("RA8 Logic Recorder is unavailable on this session.")
      );
      return;
    }
    const uri = await vscode.window.showSaveDialog({
      defaultUri: defaultSaveUri("ra8-logic.vcd"),
      filters: { "Value Change Dump": ["vcd"] },
      saveLabel: "Export Logic VCD",
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, snap.data.slice());
    void vscode.window.showInformationMessage(
      vscode.l10n.t("Exported {0} logic transitions to {1}", snap.returnedEvents, uri.fsPath)
    );
  }

  private toggleAudio(enable: boolean): void {
    if (!enable) {
      this.stopAudioPolling();
      void this.panel.webview.postMessage({ type: "audioState", active: false });
      return;
    }
    if (this.audioTimer) return;
    this.audioNextSeq = 0n;
    this.audioPrimed = false;
    const gen = this.connectGen;
    const audioGen = ++this.audioGen;
    void this.panel.webview.postMessage({ type: "audioState", active: true });
    this.audioTimer = setInterval(() => {
      if (this.disposed || gen !== this.connectGen || audioGen !== this.audioGen || !this.rpc.connected) {
        this.stopAudioPolling();
        if (!this.disposed && audioGen === this.audioGen - 1) {
          void this.panel.webview.postMessage({ type: "audioState", active: false });
        }
        return;
      }
      if (this.audioInFlight) return;
      this.audioInFlight = true;
      void (async () => {
        // On first poll after enabling audio, advance past any stale ring backlog to the live head.
        if (!this.audioPrimed) {
          let cursor = this.audioNextSeq;
          for (let i = 0; i < AUDIO_PRIME_MAX_DRAIN_CHUNKS; i++) {
            const probe = await this.rpc.pollLabAudio(cursor, AUDIO_POLL_MAX_SAMPLES);
            if (this.disposed || gen !== this.connectGen || audioGen !== this.audioGen) return;
            if (!probe) {
              this.stopAudioPolling();
              void this.panel.webview.postMessage({ type: "audioState", active: false });
              void this.panel.webview.postMessage({
                type: "status",
                text: "Audio lab unavailable on this session",
              });
              return;
            }
            cursor = probe.nextSeq;
            if (probe.pcmLe16.length < AUDIO_POLL_MAX_SAMPLES * 2) break;
          }
          this.audioNextSeq = cursor;
          this.audioPrimed = true;
          return;
        }

        const chunk = await this.rpc.pollLabAudio(this.audioNextSeq, AUDIO_POLL_MAX_SAMPLES);
        if (this.disposed || gen !== this.connectGen || audioGen !== this.audioGen) return;
        if (!chunk) {
          this.stopAudioPolling();
          void this.panel.webview.postMessage({ type: "audioState", active: false });
          void this.panel.webview.postMessage({
            type: "status",
            text: "Audio lab unavailable on this session",
          });
          return;
        }
        this.audioNextSeq = chunk.nextSeq;
        if (chunk.pcmLe16.length > 0 && chunk.sampleRate > 0 && chunk.channels > 0) {
          void this.panel.webview.postMessage({
            type: "audioPcm",
            sampleRate: chunk.sampleRate,
            channels: chunk.channels,
            pcmLe16: chunk.pcmLe16.slice(),
          });
        }
      })()
        .catch((err: unknown) => {
          if (this.disposed || gen !== this.connectGen || audioGen !== this.audioGen) return;
          this.stopAudioPolling();
          const detail = err instanceof Error ? err.message : String(err);
          void this.panel.webview.postMessage({ type: "audioState", active: false });
          void this.panel.webview.postMessage({ type: "status", text: `Audio stopped: ${detail}` });
        })
        .finally(() => {
          if (audioGen === this.audioGen && gen === this.connectGen) {
            this.audioInFlight = false;
          }
        });
    }, AUDIO_POLL_INTERVAL_MS);
  }

  private async sendScheduledInput(
    build: (atNs: bigint) => Parameters<Ra8RpcClient["sendInput"]>[0]
  ): Promise<void> {
    const margins = [50_000_000n, 200_000_000n];
    for (let i = 0; i < margins.length; i++) {
      const nowNs = await this.rpc.now(Core.Cpu0);
      this.postVirtualTime(nowNs);
      try {
        await this.rpc.sendInput(build(nowNs + margins[i]!));
        if (this.targetPaused && !this.disposed) {
          void this.panel.webview.postMessage({
            type: "status",
            text: "Input queued while paused — click Run to deliver",
          });
        }
        return;
      } catch (err) {
        if (err instanceof RpcError && err.code === AppCode.Refused && i + 1 < margins.length) {
          continue;
        }
        throw err;
      }
    }
  }

  private async handleWebviewMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      switch (msg["type"]) {
        case "connect":
          if (this.connecting) return;
          if (typeof msg["url"] === "string") {
            const rawUrl = msg["url"].trim();
            validateServeWsUrl(rawUrl);
            const targetOrigin = originOf(rawUrl);
            let token: string | undefined;
            if (this.bearerToken && this.tokenOrigin && targetOrigin === this.tokenOrigin) {
              token = this.bearerToken;
            } else if (!isLoopbackUrl(rawUrl) && this.promptToken) {
              this.connecting = true;
              await this.panel.webview.postMessage({ type: "connecting", active: true });
              try {
                const prompted = await this.promptToken(rawUrl);
                if (prompted === undefined) return; // User cancelled prompt.
                token = prompted || undefined;
                if (token) {
                  this.bearerToken = token;
                  this.tokenOrigin = targetOrigin;
                }
              } finally {
                this.connecting = false;
                if (!this.disposed) {
                  await this.panel.webview.postMessage({ type: "connecting", active: false });
                }
              }
            }
            await this.connect(rawUrl, token, true);
          }
          break;
        case "cancelReconnect":
          this.cancelAutoReconnect();
          void this.panel.webview.postMessage({ type: "status", text: "Disconnected" });
          break;
        case "run":
          this.targetPaused = false;
          await this.rpc.run();
          break;
        case "pause":
          this.targetPaused = true;
          await this.rpc.pause();
          this.scheduleColorSnapshot(true);
          break;
        case "reset":
          this.targetPaused = true;
          await this.rpc.reset();
          this.scheduleColorSnapshot(true);
          break;
        case "refresh":
          this.scheduleColorSnapshot(true);
          break;
        case "savePng":
          await this.savePngSnapshot();
          break;
        case "exportVcd":
          await this.exportVcd();
          break;
        case "audioToggle":
          this.toggleAudio(Boolean(msg["enabled"]));
          break;
        case "seek":
          if (typeof msg["target"] === "string" && msg["target"].trim()) {
            try {
              await this.rpc.seek(msg["target"].trim());
              const nowNs = await this.rpc.now(Core.Cpu0).catch(() => null);
              if (nowNs !== null) this.postVirtualTime(nowNs);
              this.scheduleColorSnapshot(true);
            } catch (err) {
              if (
                err instanceof RpcError &&
                (err.code === AppCode.History || err.code === AppCode.Refused)
              ) {
                throw new Error(
                  "Seek unavailable — start ra8_emulator serve with --history off (RAM) or --history DIR."
                );
              }
              throw err;
            }
          }
          break;
        case "tap": {
          const x = parseClampedCoord(msg["x"]);
          const y = parseClampedCoord(msg["y"]);
          if (x === null || y === null) break;
          await this.sendScheduledInput((atNs) => ({
            core: Core.Cpu0,
            atNs,
            kind: InputKind.Tap,
            x,
            y,
          }));
          break;
        }
        case "longpress": {
          const x = parseClampedCoord(msg["x"]);
          const y = parseClampedCoord(msg["y"]);
          if (x === null || y === null) break;
          const durationNs = parseDurationNs(msg["durationMs"], 600_000_000n);
          await this.sendScheduledInput((atNs) => ({
            core: Core.Cpu0,
            atNs,
            kind: InputKind.LongPress,
            x,
            y,
            durationNs,
          }));
          break;
        }
        case "swipe": {
          const x = parseClampedCoord(msg["x"]);
          const y = parseClampedCoord(msg["y"]);
          const toX = parseClampedCoord(msg["toX"]);
          const toY = parseClampedCoord(msg["toY"]);
          if (x === null || y === null || toX === null || toY === null) break;
          const durationNs = parseDurationNs(msg["durationMs"], 200_000_000n);
          await this.sendScheduledInput((atNs) => ({
            core: Core.Cpu0,
            atNs,
            kind: InputKind.Swipe,
            x,
            y,
            toX,
            toY,
            durationNs,
          }));
          break;
        }
        case "button": {
          const button = parseButtonIndex(msg["index"]);
          if (button === null) break;
          const durationNs = parseDurationNs(msg["durationMs"], 0n);
          await this.sendScheduledInput((atNs) => ({
            core: Core.Cpu0,
            atNs,
            kind: InputKind.Button,
            button,
            durationNs,
          }));
          break;
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`RA8 Board: ${detail}`);
    }
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.connectGen++;
    this.cancelAutoReconnect();
    this.clearSnapshotTimer();
    this.stopAudioPolling();
    this.pendingGrayRects.length = 0;
    this.detachRpcListeners(this.rpc);
    sharedRpcPool.release(this.rpcUrl);
    for (const d of this.disposables.splice(0, this.disposables.length)) {
      d.dispose();
    }
    if (BoardPanel.current === this) BoardPanel.current = null;
  }

  private buildHtml(defaultUrl: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const safeUrl = defaultUrl.replace(/[&"<>]/g, (ch) =>
      ch === "&" ? "&amp;" : ch === '"' ? "&quot;" : ch === "<" ? "&lt;" : "&gt;"
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob: data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 12px; }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 10px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-contrastBorder, var(--vscode-input-border)); padding: 4px 6px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 1px solid var(--vscode-contrastBorder, transparent); padding: 4px 10px; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  button.active { outline: 2px solid var(--vscode-focusBorder); }
  button:focus-visible, input:focus-visible, canvas:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .status-row { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-bottom: 8px; font-size: 12px; color: var(--vscode-foreground); }
  #timeReadout { font-family: var(--vscode-editor-font-family, monospace); }
  .stage { position: relative; display: inline-block; max-width: 100%; }
  canvas { border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border)); image-rendering: pixelated; background: #000; display: block; cursor: crosshair; touch-action: none; }
  canvas.fit { max-width: 100%; max-height: 75vh; width: auto; height: auto; }
  .ripple { position: absolute; width: 16px; height: 16px; margin: -8px 0 0 -8px; border-radius: 50%; border: 2px solid #fff; pointer-events: none; opacity: 0.9; transform: scale(0.5); transition: transform 0.25s ease-out, opacity 0.25s ease-out; }
  .ripple.expand { transform: scale(1.8); opacity: 0; }
  .reticle { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border: 2px solid var(--vscode-focusBorder, #007fd4); border-radius: 50%; pointer-events: none; display: none; box-sizing: border-box; }
  .reticle.visible { display: block; }
  .leds, .buttons { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; align-items: center; }
  .led { padding: 3px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border)); background: var(--vscode-badge-background, transparent); color: var(--vscode-foreground); }
  .led.on { background: #2ea043; color: #ffffff; font-weight: 600; }
  .hidden { display: none; }
  @media (forced-colors: active) {
    button, input, canvas, .led { forced-color-adjust: auto; border: 1px solid ButtonText; }
    button:focus-visible, input:focus-visible, canvas:focus-visible { outline: 2px solid Highlight; }
  }
</style>
<style id="ledColorsStyle" nonce="${nonce}"></style>
</head>
<body>
  <div class="bar" role="toolbar" aria-label="RA8 Board Controls">
    <label for="url" class="sr-only">RA8 Serve WebSocket URL</label>
    <input id="url" aria-label="RA8 Serve WebSocket URL" value="${safeUrl}" size="26" />
    <button id="connectBtn" type="button">Connect</button>
    <button id="cancelReconnectBtn" type="button" class="hidden">Cancel Reconnect</button>
    <button id="runBtn" type="button" data-mutating="true" disabled>Run</button>
    <button id="pauseBtn" type="button" data-mutating="true" disabled>Pause</button>
    <button id="resetBtn" type="button" data-mutating="true" disabled>Reset</button>
    <button id="refreshBtn" type="button" data-requires-conn="true" disabled>Snapshot</button>
    <button id="savePngBtn" type="button" data-requires-conn="true" disabled>Save PNG</button>
    <button id="vcdBtn" type="button" data-requires-conn="true" disabled>Export VCD</button>
    <button id="audioBtn" type="button" data-requires-conn="true" aria-pressed="false" disabled>Audio: Off</button>
    <button id="zoomBtn" type="button" aria-pressed="true">Zoom: Fit</button>
    <label for="seekInput" class="sr-only">Time-travel seek target</label>
    <input id="seekInput" aria-label="Time-travel seek target" placeholder="seek (e.g. 0ns, prev)" size="16" data-mutating="true" disabled />
    <button id="seekBtn" type="button" data-mutating="true" disabled>Seek</button>
  </div>
  <main>
    <div class="status-row">
      <div id="status" role="status" aria-live="polite">Idle</div>
      <div id="timeReadout" aria-label="Virtual board time">Time: --</div>
    </div>
    <div class="stage" id="stage">
      <canvas id="lcd" class="fit" width="480" height="272" role="img" aria-label="RA8 Target Display (click, drag to swipe, or focus and use arrow keys plus Enter to tap)" tabindex="0"></canvas>
      <div id="reticle" class="reticle" aria-hidden="true"></div>
    </div>
    <div class="leds" id="leds" aria-label="Board LEDs"></div>
    <div class="buttons" id="buttons" aria-label="Board Hardware Buttons"></div>
  </main>
  <script nonce="${nonce}">
    const MAX_DISPLAY_DIM = ${MAX_DISPLAY_DIM};
    const vscode = acquireVsCodeApi();
    const canvas = document.getElementById('lcd');
    const stage = document.getElementById('stage');
    const reticle = document.getElementById('reticle');
    const ctx = canvas.getContext('2d');
    const statusEl = document.getElementById('status');
    const timeEl = document.getElementById('timeReadout');
    const ledsEl = document.getElementById('leds');
    const btnsEl = document.getElementById('buttons');
    const urlInput = document.getElementById('url');
    const connectBtn = document.getElementById('connectBtn');
    const cancelReconnectBtn = document.getElementById('cancelReconnectBtn');
    const seekInput = document.getElementById('seekInput');
    const audioBtn = document.getElementById('audioBtn');
    const zoomBtn = document.getElementById('zoomBtn');
    const ledColorsStyle = document.getElementById('ledColorsStyle');
    const ledNodes = [];
    const ledMeta = [];
    let lastSnapshotSeq = 0;
    let audioEnabled = false;
    let audioCtx = null;
    let audioPlayAt = 0;
    let isConnected = false;
    let isObserver = false;
    let isFitZoom = true;
    let kbX = 240;
    let kbY = 136;
    let activePointer = null;

    function clampDim(n) {
      const v = Math.floor(Number(n) || 0);
      return Math.max(1, Math.min(MAX_DISPLAY_DIM, v));
    }

    function resizeCanvasPreserving(rawW, rawH) {
      if (!(rawW > 0) || !(rawH > 0)) return;
      const nextW = clampDim(rawW);
      const nextH = clampDim(rawH);
      if (nextW === canvas.width && nextH === canvas.height) return;
      let snapshot = null;
      if (canvas.width > 0 && canvas.height > 0) {
        snapshot = document.createElement('canvas');
        snapshot.width = canvas.width;
        snapshot.height = canvas.height;
        const snapCtx = snapshot.getContext('2d');
        if (snapCtx) snapCtx.drawImage(canvas, 0, 0);
      }
      canvas.width = nextW;
      canvas.height = nextH;
      if (snapshot && ctx) ctx.drawImage(snapshot, 0, 0);
      kbX = Math.min(kbX, Math.max(0, nextW - 1));
      kbY = Math.min(kbY, Math.max(0, nextH - 1));
      updateReticlePosition();
    }

    function updateControlStates() {
      document.querySelectorAll('[data-requires-conn="true"]').forEach((el) => {
        el.disabled = !isConnected;
      });
      document.querySelectorAll('[data-mutating="true"]').forEach((el) => {
        el.disabled = !isConnected || isObserver;
      });
      btnsEl.querySelectorAll('button').forEach((b) => {
        b.disabled = !isConnected || isObserver;
      });
    }

    function showRipple(clientX, clientY) {
      const stageRect = stage.getBoundingClientRect();
      const dot = document.createElement('div');
      dot.className = 'ripple';
      dot.style.left = (clientX - stageRect.left) + 'px';
      dot.style.top = (clientY - stageRect.top) + 'px';
      stage.appendChild(dot);
      requestAnimationFrame(() => dot.classList.add('expand'));
      setTimeout(() => dot.remove(), 300);
    }

    function updateReticlePosition() {
      const r = canvas.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return;
      const sx = (kbX / canvas.width) * r.width;
      const sy = (kbY / canvas.height) * r.height;
      reticle.style.left = sx + 'px';
      reticle.style.top = sy + 'px';
    }

    function canvasCoordsFromEvent(ev) {
      const r = canvas.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return null;
      const rawX = Math.round(((ev.clientX - r.left) / r.width) * canvas.width);
      const rawY = Math.round(((ev.clientY - r.top) / r.height) * canvas.height);
      return {
        x: Math.max(0, Math.min(canvas.width - 1, rawX)),
        y: Math.max(0, Math.min(canvas.height - 1, rawY)),
      };
    }

    function toUint8Array(raw) {
      if (raw instanceof Uint8Array) return raw;
      if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      return new Uint8Array(raw);
    }

    function toUint8ClampedArray(raw) {
      if (raw instanceof Uint8ClampedArray) return raw;
      if (ArrayBuffer.isView(raw)) return new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
      return new Uint8ClampedArray(raw);
    }

    async function renderPngSnapshot(m) {
      const blob = new Blob([toUint8Array(m.png)], { type: 'image/png' });
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
          if (m.seq < lastSnapshotSeq) return;
          lastSnapshotSeq = m.seq;
          const nextW = m.width || bitmap.width;
          const nextH = m.height || bitmap.height;
          if (nextW > 0 && nextH > 0) resizeCanvasPreserving(nextW, nextH);
          if (ctx) ctx.drawImage(bitmap, 0, 0);
        } finally {
          bitmap.close();
        }
        return;
      }
      const url = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = url;
        });
        if (m.seq < lastSnapshotSeq) return;
        lastSnapshotSeq = m.seq;
        const nextW = m.width || img.naturalWidth;
        const nextH = m.height || img.naturalHeight;
        if (nextW > 0 && nextH > 0) resizeCanvasPreserving(nextW, nextH);
        if (ctx) ctx.drawImage(img, 0, 0);
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    function ensureAudioContext() {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return null;
      if (!audioCtx) audioCtx = new AudioCtor();
      if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => undefined);
      return audioCtx;
    }

    function playAudioPcm(m) {
      try {
        const bytes = toUint8Array(m.pcmLe16);
        const channels = Math.max(1, Math.min(8, m.channels | 0));
        const sampleRate = Math.max(8000, Math.min(192000, m.sampleRate | 0));
        const frameCount = Math.floor(bytes.byteLength / (2 * channels));
        if (frameCount <= 0) return;
        const ac = ensureAudioContext();
        if (!ac) return;
        const buf = ac.createBuffer(channels, frameCount, sampleRate);
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let ch = 0; ch < channels; ch++) {
          const chan = buf.getChannelData(ch);
          for (let i = 0; i < frameCount; i++) {
            chan[i] = dv.getInt16((i * channels + ch) * 2, true) / 32768;
          }
        }
        const src = ac.createBufferSource();
        src.buffer = buf;
        src.connect(ac.destination);
        const now = ac.currentTime;
        // Clamp upper bound to prevent unbounded playback latency drift after tab throttling.
        if (audioPlayAt > now + 0.25) {
          audioPlayAt = now + 0.02;
        }
        const startAt = Math.max(now + 0.01, audioPlayAt);
        src.start(startAt);
        audioPlayAt = startAt + buf.duration;
      } catch (err) {
        statusEl.textContent = 'Audio playback error: ' + (err && err.message ? err.message : String(err));
      }
    }

    function updateLedElement(el, name, on) {
      el.classList.toggle('on', on);
      el.textContent = (on ? '● ' : '○ ') + name + ': ' + (on ? 'ON' : 'OFF');
      el.setAttribute('aria-label', name + ': ' + (on ? 'ON' : 'OFF'));
    }

    function triggerConnect() {
      if (connectBtn.disabled) return;
      vscode.postMessage({ type: 'connect', url: urlInput.value });
    }
    function triggerSeek() {
      vscode.postMessage({ type: 'seek', target: seekInput.value });
    }

    connectBtn.onclick = triggerConnect;
    cancelReconnectBtn.onclick = () => vscode.postMessage({ type: 'cancelReconnect' });
    document.getElementById('runBtn').onclick = () => vscode.postMessage({ type: 'run' });
    document.getElementById('pauseBtn').onclick = () => vscode.postMessage({ type: 'pause' });
    document.getElementById('resetBtn').onclick = () => vscode.postMessage({ type: 'reset' });
    document.getElementById('refreshBtn').onclick = () => vscode.postMessage({ type: 'refresh' });
    document.getElementById('savePngBtn').onclick = () => vscode.postMessage({ type: 'savePng' });
    document.getElementById('vcdBtn').onclick = () => vscode.postMessage({ type: 'exportVcd' });
    audioBtn.onclick = () => {
      const next = !audioEnabled;
      // Create & resume AudioContext synchronously inside the user gesture to satisfy autoplay policy.
      if (next) {
        try {
          ensureAudioContext();
        } catch {
          // Ignore if WebAudio unavailable.
        }
      }
      vscode.postMessage({ type: 'audioToggle', enabled: next });
    };
    zoomBtn.onclick = () => {
      isFitZoom = !isFitZoom;
      canvas.classList.toggle('fit', isFitZoom);
      zoomBtn.textContent = isFitZoom ? 'Zoom: Fit' : 'Zoom: 1x';
      zoomBtn.setAttribute('aria-pressed', String(isFitZoom));
      updateReticlePosition();
    };
    document.getElementById('seekBtn').onclick = triggerSeek;
    urlInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') triggerConnect();
    });
    seekInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') triggerSeek();
    });

    canvas.addEventListener('pointerdown', (ev) => {
      if (!isConnected || isObserver) return;
      const coords = canvasCoordsFromEvent(ev);
      if (!coords) return;
      activePointer = {
        id: ev.pointerId,
        x: coords.x,
        y: coords.y,
        clientX: ev.clientX,
        clientY: ev.clientY,
        downAt: performance.now(),
      };
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore pointer capture errors.
      }
    });
    canvas.addEventListener('pointerup', (ev) => {
      if (!activePointer || activePointer.id !== ev.pointerId) return;
      const start = activePointer;
      activePointer = null;
      const end = canvasCoordsFromEvent(ev) || { x: start.x, y: start.y };
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const dist = Math.hypot(dx, dy);
      const durationMs = Math.max(0, Math.round(performance.now() - start.downAt));
      showRipple(ev.clientX, ev.clientY);
      if (dist >= 12) {
        vscode.postMessage({ type: 'swipe', x: start.x, y: start.y, toX: end.x, toY: end.y, durationMs });
      } else if (durationMs >= 500) {
        vscode.postMessage({ type: 'longpress', x: start.x, y: start.y, durationMs });
      } else {
        vscode.postMessage({ type: 'tap', x: start.x, y: start.y });
      }
    });
    canvas.addEventListener('pointercancel', () => {
      activePointer = null;
    });

    canvas.addEventListener('focus', () => {
      reticle.classList.add('visible');
      updateReticlePosition();
    });
    canvas.addEventListener('blur', () => {
      reticle.classList.remove('visible');
    });
    canvas.addEventListener('keydown', (ev) => {
      const step = ev.shiftKey ? 1 : 16;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        kbX = Math.max(0, kbX - step);
        updateReticlePosition();
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        kbX = Math.min(Math.max(0, canvas.width - 1), kbX + step);
        updateReticlePosition();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        kbY = Math.max(0, kbY - step);
        updateReticlePosition();
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        kbY = Math.min(Math.max(0, canvas.height - 1), kbY + step);
        updateReticlePosition();
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (isConnected && !isObserver) {
          vscode.postMessage({ type: 'tap', x: kbX, y: kbY });
        }
      }
    });

    window.addEventListener('message', (ev) => {
      const m = ev.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'status') {
        statusEl.textContent = m.text;
      } else if (m.type === 'virtualTime' && typeof m.text === 'string') {
        timeEl.textContent = 'Time: ' + m.text;
      } else if (m.type === 'connecting') {
        connectBtn.disabled = Boolean(m.active);
      } else if (m.type === 'reconnecting') {
        cancelReconnectBtn.classList.toggle('hidden', !m.active);
      } else if (m.type === 'connectionState') {
        isConnected = Boolean(m.connected);
        isObserver = Boolean(m.observer);
        updateControlStates();
      } else if (m.type === 'url' && typeof m.url === 'string') {
        urlInput.value = m.url;
      } else if (m.type === 'audioState') {
        audioEnabled = Boolean(m.active);
        audioBtn.textContent = audioEnabled ? 'Audio: On' : 'Audio: Off';
        audioBtn.setAttribute('aria-pressed', String(audioEnabled));
        audioBtn.classList.toggle('active', audioEnabled);
        if (!audioEnabled && audioCtx) {
          void audioCtx.close().catch(() => undefined);
          audioCtx = null;
          audioPlayAt = 0;
        }
      } else if (m.type === 'audioPcm') {
        if (audioEnabled) playAudioPcm(m);
      } else if (m.type === 'parts') {
        if (m.parts.panelWidth > 0 && m.parts.panelHeight > 0) {
          resizeCanvasPreserving(m.parts.panelWidth, m.parts.panelHeight);
        }
        ledsEl.innerHTML = '';
        ledNodes.length = 0;
        ledMeta.length = 0;
        const cssRules = [];
        const colors = Array.isArray(m.parts.ledColorCss) ? m.parts.ledColorCss : [];
        const textColors = Array.isArray(m.parts.ledTextCss) ? m.parts.ledTextCss : [];
        (m.parts.ledNames || []).forEach((name, idx) => {
          const el = document.createElement('span');
          el.className = 'led led-' + idx;
          el.setAttribute('role', 'status');
          updateLedElement(el, name, false);
          ledsEl.appendChild(el);
          ledNodes.push(el);
          ledMeta.push({ name });
          const hex = colors[idx];
          const fg = textColors[idx] === '#000000' ? '#000000' : '#ffffff';
          if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex)) {
            cssRules.push('.led-' + idx + '.on { background: ' + hex + '; color: ' + fg + '; }');
          }
        });
        ledColorsStyle.textContent = cssRules.join('\\n');
        btnsEl.innerHTML = '';
        (m.parts.switchNames || []).forEach((name, idx) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = name;
          b.disabled = !isConnected || isObserver;
          let pressedAt = 0;
          b.addEventListener('pointerdown', () => {
            pressedAt = performance.now();
          });
          b.onclick = () => {
            const durationMs = pressedAt > 0 ? Math.max(0, Math.round(performance.now() - pressedAt)) : 0;
            pressedAt = 0;
            vscode.postMessage({ type: 'button', index: idx, durationMs });
          };
          btnsEl.appendChild(b);
        });
      } else if (m.type === 'snapshot') {
        if (m.format === 'png') {
          void renderPngSnapshot(m).catch(() => undefined);
        } else if (m.format === 'rgba8888') {
          if (m.width <= 0 || m.height <= 0 || m.seq < lastSnapshotSeq) return;
          lastSnapshotSeq = m.seq;
          resizeCanvasPreserving(m.width, m.height);
          const pixels = toUint8ClampedArray(m.rgba);
          const img = new ImageData(pixels, m.width, m.height);
          if (ctx) ctx.putImageData(img, 0, 0);
        }
      } else if (m.type === 'lcd') {
        if (m.width <= 0 || m.height <= 0) return;
        const nextW = Math.min(MAX_DISPLAY_DIM, Math.max(canvas.width, m.x + m.width));
        const nextH = Math.min(MAX_DISPLAY_DIM, Math.max(canvas.height, m.y + m.height));
        if (nextW !== canvas.width || nextH !== canvas.height) {
          resizeCanvasPreserving(nextW, nextH);
        }
        const pixels = toUint8ClampedArray(m.rgba);
        const img = new ImageData(pixels, m.width, m.height);
        if (ctx) ctx.putImageData(img, m.x, m.y);
      } else if (m.type === 'led') {
        const el = ledNodes[m.index];
        const meta = ledMeta[m.index];
        if (el && meta) updateLedElement(el, meta.name, Boolean(m.on));
      }
    });
  </script>
</body>
</html>`;
  }
}
