import crypto from "node:crypto";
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
  RpcCode,
  type SessionEvent,
  Topic,
  chooseSnapshotFormat,
  decodeLedEvent,
  dirtyRectToRgba,
  displaySnapshotToRgba,
  isGrayscaleDirtyRect,
  normalizePoolKey,
  rgb565ToCssHex,
  validateServeWsUrl,
} from "./wire";

const SNAPSHOT_MIN_INTERVAL_MS = 33; // ~30 Hz cap for color snapshot refreshes
const AUDIO_POLL_INTERVAL_MS = 40;
const MAX_PENDING_GRAY_RECTS = 16;

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isLoopbackHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function parseClampedCoord(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(0xffff, Math.round(raw)));
}

function parseButtonIndex(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 0xff) return null;
  return raw;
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
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private audioTimer: ReturnType<typeof setInterval> | null = null;
  private audioInFlight = false;
  private audioNextSeq = 0n;
  private lastSnapshotMs = 0;
  private panelWidth = 0;
  private panelHeight = 0;
  private pendingGrayRects: DirtyRect[] = [];

  private readonly onLcd = (rect: DirtyRect) => {
    if (this.disposed || rect.width === 0 || rect.height === 0) return;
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
    void this.bootstrapSession(this.connectGen);
  };
  private readonly onRpcError = (err: Error) => {
    this.lastRpcError = err;
    if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: `Error: ${err.message}` });
  };
  private readonly onRpcClose = () => {
    this.clearSnapshotTimer();
    this.stopAudioPolling();
    if (!this.disposed) {
      void this.panel.webview.postMessage({ type: "audioState", active: false });
      void this.panel.webview.postMessage({ type: "status", text: "Disconnected" });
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
      }
      return;
    }
    BoardPanel.current = new BoardPanel(wsUrl, bearerToken, promptToken);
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
      { enableScripts: true, retainContextWhenHidden: true }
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
    if (this.audioTimer) {
      clearInterval(this.audioTimer);
      this.audioTimer = null;
    }
    this.audioInFlight = false;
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
        await this.panel.webview.postMessage({
          type: "parts",
          parts: { ...parts, ledColorCss },
        });
      }
      if (gen !== this.connectGen || this.disposed || !this.rpc.connected) return;
      const roleNote = this.rpc.isObserver ? " [observer]" : "";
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

  private async connect(wsUrl: string, bearerToken?: string, force = false): Promise<void> {
    this.lastRpcError = null;
    const gen = ++this.connectGen;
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
      await this.panel.webview.postMessage({ type: "status", text: `Connecting to ${wsUrl}...` });
      if (gen !== this.connectGen || this.disposed) return;
      let hello: unknown;
      try {
        hello = await sharedRpcPool.ensureConnected(wsUrl, { bearerToken, force });
      } catch (err) {
        if (err instanceof AuthRequiredError && this.promptToken) {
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
      // When ensureConnected returns null, the pooled client was already connected (so "connected" did not re-fire).
      if (hello === null && this.rpc.connected) {
        await this.bootstrapSession(gen);
      }
    } catch (err) {
      if (gen !== this.connectGen || this.disposed || err === this.lastRpcError) return;
      const detail = err instanceof Error ? err.message : String(err);
      await this.panel.webview.postMessage({ type: "status", text: `Error: ${detail}` });
    }
  }

  private async savePngSnapshot(): Promise<void> {
    const snap = await this.rpc.getDisplaySnapshot(DisplayFormat.Png);
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file("ra8-display.png"),
      filters: { "PNG Image": ["png"] },
      saveLabel: "Save Display PNG",
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, snap.bytes.slice());
    void vscode.window.showInformationMessage(`Saved RA8 display snapshot (${snap.width}x${snap.height}) to ${uri.fsPath}`);
  }

  private async exportVcd(): Promise<void> {
    const snap = await this.rpc.getLabLogicSnapshot({ format: LogicFormat.Vcd });
    if (!snap) {
      void vscode.window.showInformationMessage("RA8 Logic Recorder is unavailable on this session.");
      return;
    }
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file("ra8-logic.vcd"),
      filters: { "Value Change Dump": ["vcd"] },
      saveLabel: "Export Logic VCD",
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, snap.data.slice());
    void vscode.window.showInformationMessage(
      `Exported ${snap.returnedEvents} logic transitions to ${uri.fsPath}`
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
    const gen = this.connectGen;
    void this.panel.webview.postMessage({ type: "audioState", active: true });
    this.audioTimer = setInterval(() => {
      if (this.disposed || gen !== this.connectGen || !this.rpc.connected || this.audioInFlight) {
        return;
      }
      this.audioInFlight = true;
      void this.rpc
        .pollLabAudio(this.audioNextSeq, 2048)
        .then((chunk) => {
          if (this.disposed || gen !== this.connectGen) return;
          if (!chunk) {
            this.stopAudioPolling();
            void this.panel.webview.postMessage({ type: "audioState", active: false });
            void this.panel.webview.postMessage({ type: "status", text: "Audio lab unavailable on this session" });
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
        })
        .catch(() => {
          this.stopAudioPolling();
          if (!this.disposed) {
            void this.panel.webview.postMessage({ type: "audioState", active: false });
          }
        })
        .finally(() => {
          this.audioInFlight = false;
        });
    }, AUDIO_POLL_INTERVAL_MS);
  }

  private async handleWebviewMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      switch (msg["type"]) {
        case "connect":
          if (typeof msg["url"] === "string") {
            const rawUrl = msg["url"].trim();
            validateServeWsUrl(rawUrl);
            const targetOrigin = originOf(rawUrl);
            let token: string | undefined;
            if (this.bearerToken && this.tokenOrigin && targetOrigin === this.tokenOrigin) {
              token = this.bearerToken;
            } else if (!isLoopbackHost(rawUrl) && this.promptToken) {
              const prompted = await this.promptToken(rawUrl);
              if (prompted === undefined) return; // User cancelled prompt.
              token = prompted || undefined;
              if (token) {
                this.bearerToken = token;
                this.tokenOrigin = targetOrigin;
              }
            }
            await this.connect(rawUrl, token, true);
          }
          break;
        case "run":
          await this.rpc.run();
          break;
        case "pause":
          await this.rpc.pause();
          this.scheduleColorSnapshot(true);
          break;
        case "reset":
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
            await this.rpc.seek(msg["target"].trim());
            this.scheduleColorSnapshot(true);
          }
          break;
        case "tap": {
          const x = parseClampedCoord(msg["x"]);
          const y = parseClampedCoord(msg["y"]);
          if (x === null || y === null) break;
          const nowNs = await this.rpc.now(Core.Cpu0);
          await this.rpc.sendInput({
            core: Core.Cpu0,
            atNs: nowNs + 10_000_000n,
            kind: InputKind.Tap,
            x,
            y,
          });
          break;
        }
        case "button": {
          const button = parseButtonIndex(msg["index"]);
          if (button === null) break;
          const nowNs = await this.rpc.now(Core.Cpu0);
          await this.rpc.sendInput({
            core: Core.Cpu0,
            atNs: nowNs + 10_000_000n,
            kind: InputKind.Button,
            button,
          });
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
  input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 4px 6px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; cursor: pointer; }
  button.active { outline: 1px solid var(--vscode-focusBorder); }
  canvas { border: 1px solid var(--vscode-panel-border); max-width: 100%; image-rendering: pixelated; background: #000; display: block; cursor: crosshair; }
  .leds, .buttons { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .led { padding: 2px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--vscode-panel-border); opacity: 0.45; }
  .led.on { opacity: 1; background: #2ea043; color: #fff; }
  #status { font-size: 12px; opacity: 0.8; margin-bottom: 8px; }
</style>
<style id="ledColorsStyle" nonce="${nonce}"></style>
</head>
<body>
  <div class="bar">
    <input id="url" value="${safeUrl}" size="26" />
    <button id="connectBtn">Connect</button>
    <button id="runBtn">Run</button>
    <button id="pauseBtn">Pause</button>
    <button id="resetBtn">Reset</button>
    <button id="refreshBtn">Snapshot</button>
    <button id="savePngBtn">Save PNG</button>
    <button id="vcdBtn">Export VCD</button>
    <button id="audioBtn">Audio: Off</button>
    <input id="seekInput" placeholder="seek (e.g. 0ns, prev)" size="16" />
    <button id="seekBtn">Seek</button>
  </div>
  <div id="status">Idle</div>
  <canvas id="lcd" width="480" height="272"></canvas>
  <div class="leds" id="leds"></div>
  <div class="buttons" id="buttons"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const canvas = document.getElementById('lcd');
    const ctx = canvas.getContext('2d');
    const statusEl = document.getElementById('status');
    const ledsEl = document.getElementById('leds');
    const btnsEl = document.getElementById('buttons');
    const urlInput = document.getElementById('url');
    const seekInput = document.getElementById('seekInput');
    const audioBtn = document.getElementById('audioBtn');
    const ledColorsStyle = document.getElementById('ledColorsStyle');
    const ledNodes = [];
    let lastSnapshotSeq = 0;
    let audioEnabled = false;
    let audioCtx = null;
    let audioPlayAt = 0;

    function resizeCanvasPreserving(nextW, nextH) {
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

    function playAudioPcm(m) {
      const bytes = toUint8Array(m.pcmLe16);
      const channels = Math.max(1, m.channels | 0);
      const sampleRate = Math.max(8000, m.sampleRate | 0);
      const frameCount = Math.floor(bytes.byteLength / (2 * channels));
      if (frameCount <= 0) return;
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!audioCtx) audioCtx = new AudioCtor();
      if (audioCtx.state === 'suspended') void audioCtx.resume();
      const buf = audioCtx.createBuffer(channels, frameCount, sampleRate);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let ch = 0; ch < channels; ch++) {
        const chan = buf.getChannelData(ch);
        for (let i = 0; i < frameCount; i++) {
          chan[i] = dv.getInt16((i * channels + ch) * 2, true) / 32768;
        }
      }
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(audioCtx.destination);
      const now = audioCtx.currentTime;
      const startAt = Math.max(now + 0.01, audioPlayAt);
      src.start(startAt);
      audioPlayAt = startAt + buf.duration;
    }

    function triggerConnect() {
      vscode.postMessage({ type: 'connect', url: urlInput.value });
    }
    function triggerSeek() {
      vscode.postMessage({ type: 'seek', target: seekInput.value });
    }

    document.getElementById('connectBtn').onclick = triggerConnect;
    document.getElementById('runBtn').onclick = () => vscode.postMessage({ type: 'run' });
    document.getElementById('pauseBtn').onclick = () => vscode.postMessage({ type: 'pause' });
    document.getElementById('resetBtn').onclick = () => vscode.postMessage({ type: 'reset' });
    document.getElementById('refreshBtn').onclick = () => vscode.postMessage({ type: 'refresh' });
    document.getElementById('savePngBtn').onclick = () => vscode.postMessage({ type: 'savePng' });
    document.getElementById('vcdBtn').onclick = () => vscode.postMessage({ type: 'exportVcd' });
    audioBtn.onclick = () => {
      vscode.postMessage({ type: 'audioToggle', enabled: !audioEnabled });
    };
    document.getElementById('seekBtn').onclick = triggerSeek;
    urlInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') triggerConnect();
    });
    seekInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') triggerSeek();
    });

    canvas.addEventListener('click', (ev) => {
      const r = canvas.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || canvas.width <= 0 || canvas.height <= 0) return;
      const rawX = Math.round(((ev.clientX - r.left) / r.width) * canvas.width);
      const rawY = Math.round(((ev.clientY - r.top) / r.height) * canvas.height);
      const x = Math.max(0, Math.min(canvas.width - 1, rawX));
      const y = Math.max(0, Math.min(canvas.height - 1, rawY));
      vscode.postMessage({ type: 'tap', x, y });
    });

    window.addEventListener('message', (ev) => {
      const m = ev.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'status') {
        statusEl.textContent = m.text;
      } else if (m.type === 'url' && typeof m.url === 'string') {
        urlInput.value = m.url;
      } else if (m.type === 'audioState') {
        audioEnabled = Boolean(m.active);
        audioBtn.textContent = audioEnabled ? 'Audio: On' : 'Audio: Off';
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
        const cssRules = [];
        const colors = Array.isArray(m.parts.ledColorCss) ? m.parts.ledColorCss : [];
        (m.parts.ledNames || []).forEach((name, idx) => {
          const el = document.createElement('span');
          el.className = 'led led-' + idx;
          el.textContent = name;
          ledsEl.appendChild(el);
          ledNodes.push(el);
          const hex = colors[idx];
          if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex)) {
            cssRules.push('.led-' + idx + '.on { background: ' + hex + '; }');
          }
        });
        ledColorsStyle.textContent = cssRules.join('\\n');
        btnsEl.innerHTML = '';
        (m.parts.switchNames || []).forEach((name, idx) => {
          const b = document.createElement('button');
          b.textContent = name;
          b.onclick = () => vscode.postMessage({ type: 'button', index: idx });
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
        const nextW = Math.max(canvas.width, m.x + m.width);
        const nextH = Math.max(canvas.height, m.y + m.height);
        if (nextW !== canvas.width || nextH !== canvas.height) {
          resizeCanvasPreserving(nextW, nextH);
        }
        const pixels = toUint8ClampedArray(m.rgba);
        const img = new ImageData(pixels, m.width, m.height);
        if (ctx) ctx.putImageData(img, m.x, m.y);
      } else if (m.type === 'led') {
        const el = ledNodes[m.index];
        if (el) el.classList.toggle('on', Boolean(m.on));
      }
    });
  </script>
</body>
</html>`;
  }
}
