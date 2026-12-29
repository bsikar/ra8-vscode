import crypto from "node:crypto";
import * as vscode from "vscode";
import { type Ra8RpcClient, RpcError, sharedRpcPool } from "./rpc-client";
import {
  AppCode,
  Core,
  type DirtyRect,
  DisplayFormat,
  EventKind,
  InputKind,
  RpcCode,
  type SessionEvent,
  Topic,
  chooseSnapshotFormat,
  decodeLedEvent,
  dirtyRectToRgba,
  isGrayscaleDirtyRect,
} from "./wire";

const SNAPSHOT_MIN_INTERVAL_MS = 33; // ~30 Hz cap for color snapshot refreshes
const MAX_PENDING_GRAY_RECTS = 16;

/**
 * Single-pass live GLCDC/e-paper board panel for VS Code.
 * Renders full-color RGB frames via `0x01D2` (`display_snapshot` PNG / RGBA8888),
 * falling back cleanly to `DirtyRect` events on older servers without `0x01D2`.
 */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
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

export class BoardPanel {
  private static current: BoardPanel | null = null;
  private readonly panel: vscode.WebviewPanel;
  private rpc: Ra8RpcClient;
  private rpcUrl: string;
  private readonly initialOrigin: string | null;
  private readonly bearerToken?: string;
  private disposed = false;
  private lastRpcError: Error | null = null;
  private displaySnapshotSupported: boolean | null = null;
  private forcePngSnapshot = false;
  private snapshotInFlight = false;
  private snapshotDirty = false;
  private snapshotSeq = 0;
  private connectGen = 0;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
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
  private readonly onRpcError = (err: Error) => {
    this.lastRpcError = err;
    if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: `Error: ${err.message}` });
  };
  private readonly onRpcClose = () => {
    this.clearSnapshotTimer();
    if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: "Disconnected" });
  };

  public static open(wsUrl: string, bearerToken?: string): void {
    if (BoardPanel.current) {
      BoardPanel.current.panel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    BoardPanel.current = new BoardPanel(wsUrl, bearerToken);
  }

  private constructor(wsUrl: string, bearerToken?: string) {
    this.initialOrigin = originOf(wsUrl);
    this.bearerToken = bearerToken;
    this.rpcUrl = wsUrl;
    this.rpc = sharedRpcPool.acquire(wsUrl);
    this.panel = vscode.window.createWebviewPanel(
      "ra8Board",
      "RA8 Live Board",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.webview.html = this.buildHtml(wsUrl);

    this.panel.webview.onDidReceiveMessage((msg: Record<string, unknown>) => {
      void this.handleWebviewMessage(msg);
    });
    this.panel.onDidDispose(() => this.dispose());

    this.attachRpcListeners(this.rpc);
    void this.connect(wsUrl, bearerToken, false);
  }

  private attachRpcListeners(client: Ra8RpcClient): void {
    client.on("lcd", this.onLcd);
    client.on("session", this.onSession);
    client.on("error", this.onRpcError);
    client.on("close", this.onRpcClose);
  }

  private detachRpcListeners(client: Ra8RpcClient): void {
    client.off("lcd", this.onLcd);
    client.off("session", this.onSession);
    client.off("error", this.onRpcError);
    client.off("close", this.onRpcClose);
  }

  private clearSnapshotTimer(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
  }

  private postDirtyRect(rect: DirtyRect): void {
    const rgba = dirtyRectToRgba(rect);
    void this.panel.webview.postMessage({
      type: "lcd",
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      rgba: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
    });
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
      if (snap.format === DisplayFormat.Rgba8888) {
        await this.panel.webview.postMessage({
          type: "snapshot",
          format: "rgba8888",
          seq,
          width: snap.width,
          height: snap.height,
          rgba: new Uint8ClampedArray(snap.bytes),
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
        // AppCode.Refused / AppCode.NoSession simply mean no display frame is ready yet.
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

  private async connect(wsUrl: string, bearerToken?: string, force = false): Promise<void> {
    this.lastRpcError = null;
    this.connectGen++;
    this.clearSnapshotTimer();
    this.displaySnapshotSupported = null;
    this.forcePngSnapshot = false;
    this.snapshotInFlight = false;
    this.snapshotDirty = false;
    this.panelWidth = 0;
    this.panelHeight = 0;
    this.pendingGrayRects.length = 0;
    try {
      if (this.disposed) return;
      if (wsUrl !== this.rpcUrl) {
        this.detachRpcListeners(this.rpc);
        sharedRpcPool.release(this.rpcUrl);
        this.rpcUrl = wsUrl;
        this.rpc = sharedRpcPool.acquire(wsUrl);
        this.attachRpcListeners(this.rpc);
      }
      await this.panel.webview.postMessage({ type: "status", text: `Connecting to ${wsUrl}...` });
      if (this.disposed) return;
      await sharedRpcPool.ensureConnected(wsUrl, { bearerToken, force });
      if (this.disposed) return;
      await this.rpc.subscribe(Core.Cpu0, Topic.LcdDirty, 60);
      if (this.disposed) return;
      await this.rpc.subscribe(Core.Cpu0, Topic.Session);
      if (this.disposed) return;
      const parts = await this.rpc.getBoardParts().catch(() => null);
      if (this.disposed || !this.rpc.connected) return;
      if (parts) {
        this.panelWidth = parts.panelWidth;
        this.panelHeight = parts.panelHeight;
        await this.panel.webview.postMessage({ type: "parts", parts });
      }
      if (this.disposed || !this.rpc.connected) return;
      await this.panel.webview.postMessage({ type: "status", text: `Connected (${wsUrl})` });
      this.scheduleColorSnapshot(true);
    } catch (err) {
      if (this.disposed || err === this.lastRpcError) return;
      const detail = err instanceof Error ? err.message : String(err);
      await this.panel.webview.postMessage({ type: "status", text: `Error: ${detail}` });
    }
  }

  private async handleWebviewMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      switch (msg["type"]) {
        case "connect":
          if (typeof msg["url"] === "string") {
            const targetOrigin = originOf(msg["url"]);
            const token =
              this.bearerToken && this.initialOrigin && targetOrigin === this.initialOrigin
                ? this.bearerToken
                : undefined;
            await this.connect(msg["url"], token, true);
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
          const nowNs = await this.rpc.now(Core.Cpu0).catch(() => 0n);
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
          const nowNs = await this.rpc.now(Core.Cpu0).catch(() => 0n);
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
    this.disposed = true;
    this.connectGen++;
    this.clearSnapshotTimer();
    this.pendingGrayRects.length = 0;
    this.detachRpcListeners(this.rpc);
    sharedRpcPool.release(this.rpcUrl);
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 12px; }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 10px; }
  input { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 4px 6px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; cursor: pointer; }
  canvas { border: 1px solid var(--vscode-panel-border); max-width: 100%; image-rendering: pixelated; background: #000; display: block; cursor: crosshair; }
  .leds, .buttons { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .led { padding: 2px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--vscode-panel-border); opacity: 0.45; }
  .led.on { opacity: 1; background: #2ea043; color: #fff; }
  #status { font-size: 12px; opacity: 0.8; margin-bottom: 8px; }
</style>
</head>
<body>
  <div class="bar">
    <input id="url" value="${safeUrl}" size="26" />
    <button id="connectBtn">Connect</button>
    <button id="runBtn">Run</button>
    <button id="pauseBtn">Pause</button>
    <button id="resetBtn">Reset</button>
    <button id="refreshBtn">Snapshot</button>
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
    const ledNodes = [];
    let lastSnapshotSeq = 0;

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

    document.getElementById('connectBtn').onclick = () => vscode.postMessage({ type: 'connect', url: document.getElementById('url').value });
    document.getElementById('runBtn').onclick = () => vscode.postMessage({ type: 'run' });
    document.getElementById('pauseBtn').onclick = () => vscode.postMessage({ type: 'pause' });
    document.getElementById('resetBtn').onclick = () => vscode.postMessage({ type: 'reset' });
    document.getElementById('refreshBtn').onclick = () => vscode.postMessage({ type: 'refresh' });
    document.getElementById('seekBtn').onclick = () => vscode.postMessage({ type: 'seek', target: document.getElementById('seekInput').value });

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
      if (m.type === 'status') {
        statusEl.textContent = m.text;
      } else if (m.type === 'parts') {
        if (m.parts.panelWidth > 0 && m.parts.panelHeight > 0) {
          resizeCanvasPreserving(m.parts.panelWidth, m.parts.panelHeight);
        }
        ledsEl.innerHTML = '';
        ledNodes.length = 0;
        (m.parts.ledNames || []).forEach((name) => {
          const el = document.createElement('span');
          el.className = 'led';
          el.textContent = name;
          ledsEl.appendChild(el);
          ledNodes.push(el);
        });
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
