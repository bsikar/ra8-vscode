import crypto from "node:crypto";
import * as vscode from "vscode";
import { Ra8RpcClient } from "./rpc-client";
import {
  Core,
  type DirtyRect,
  EventKind,
  InputKind,
  type SessionEvent,
  Topic,
  decodeLedEvent,
  dirtyRectToRgba,
} from "./wire";

/**
 * Single-pass live GLCDC/e-paper board panel for VS Code.
 * Zero frameworks, zero client-side RGBA frame scrubber bloat, clean dispose.
 */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export class BoardPanel {
  private static current: BoardPanel | null = null;
  private readonly panel: vscode.WebviewPanel;
  private readonly rpc = new Ra8RpcClient();
  private readonly initialOrigin: string | null;
  private readonly bearerToken?: string;
  private disposed = false;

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
    this.panel = vscode.window.createWebviewPanel(
      "ra8Board",
      "RA8 Live Board",
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: false }
    );
    this.panel.webview.html = this.buildHtml(wsUrl);

    this.panel.webview.onDidReceiveMessage((msg: Record<string, unknown>) => {
      void this.handleWebviewMessage(msg);
    });
    this.panel.onDidDispose(() => this.dispose());

    this.rpc.on("lcd", (rect: DirtyRect) => {
      if (this.disposed || rect.width === 0 || rect.height === 0) return;
      const rgba = dirtyRectToRgba(rect);
      void this.panel.webview.postMessage({
        type: "lcd",
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        rgba: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
      });
    });
    this.rpc.on("session", (ev: SessionEvent) => {
      if (this.disposed || ev.kind !== EventKind.LedChanged) return;
      const led = decodeLedEvent(ev.address);
      void this.panel.webview.postMessage({ type: "led", ...led });
    });
    this.rpc.on("error", (err: Error) => {
      if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: `Error: ${err.message}` });
    });
    this.rpc.on("close", () => {
      if (!this.disposed) void this.panel.webview.postMessage({ type: "status", text: "Disconnected" });
    });

    void this.connect(wsUrl, bearerToken);
  }

  private async connect(wsUrl: string, bearerToken?: string): Promise<void> {
    try {
      if (this.disposed) return;
      await this.panel.webview.postMessage({ type: "status", text: `Connecting to ${wsUrl}...` });
      if (this.disposed) return;
      await this.rpc.connect(wsUrl, { bearerToken });
      if (this.disposed) {
        this.rpc.disconnect();
        return;
      }
      await this.rpc.subscribe(Core.Cpu0, Topic.LcdDirty, 60);
      if (this.disposed) {
        this.rpc.disconnect();
        return;
      }
      await this.rpc.subscribe(Core.Cpu0, Topic.Session);
      if (this.disposed) {
        this.rpc.disconnect();
        return;
      }
      const parts = await this.rpc.getBoardParts().catch(() => null);
      if (this.disposed) return;
      if (parts) {
        await this.panel.webview.postMessage({ type: "parts", parts });
      }
      if (this.disposed) return;
      await this.panel.webview.postMessage({ type: "status", text: `Connected (${wsUrl})` });
    } catch (err) {
      if (this.disposed) return;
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
            await this.connect(msg["url"], token);
          }
          break;
        case "run":
          await this.rpc.run();
          break;
        case "pause":
          await this.rpc.pause();
          break;
        case "reset":
          await this.rpc.reset();
          break;
        case "seek":
          if (typeof msg["target"] === "string" && msg["target"].trim()) {
            await this.rpc.seek(msg["target"].trim());
          }
          break;
        case "tap":
          await this.rpc.sendInput({
            core: Core.Cpu0,
            kind: InputKind.Tap,
            x: Number(msg["x"] ?? 0),
            y: Number(msg["y"] ?? 0),
          });
          break;
        case "button":
          await this.rpc.sendInput({
            core: Core.Cpu0,
            kind: InputKind.Button,
            button: Number(msg["index"] ?? 0),
          });
          break;
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`RA8 Board: ${detail}`);
    }
  }

  private dispose(): void {
    this.disposed = true;
    this.rpc.disconnect();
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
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

    document.getElementById('connectBtn').onclick = () => vscode.postMessage({ type: 'connect', url: document.getElementById('url').value });
    document.getElementById('runBtn').onclick = () => vscode.postMessage({ type: 'run' });
    document.getElementById('pauseBtn').onclick = () => vscode.postMessage({ type: 'pause' });
    document.getElementById('resetBtn').onclick = () => vscode.postMessage({ type: 'reset' });
    document.getElementById('seekBtn').onclick = () => vscode.postMessage({ type: 'seek', target: document.getElementById('seekInput').value });

    canvas.addEventListener('click', (ev) => {
      const r = canvas.getBoundingClientRect();
      const x = Math.round(((ev.clientX - r.left) / r.width) * canvas.width);
      const y = Math.round(((ev.clientY - r.top) / r.height) * canvas.height);
      vscode.postMessage({ type: 'tap', x, y });
    });

    window.addEventListener('message', (ev) => {
      const m = ev.data;
      if (m.type === 'status') {
        statusEl.textContent = m.text;
      } else if (m.type === 'parts') {
        if (m.parts.panelWidth > 0 && m.parts.panelHeight > 0) {
          canvas.width = m.parts.panelWidth;
          canvas.height = m.parts.panelHeight;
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
      } else if (m.type === 'lcd') {
        if (m.width <= 0 || m.height <= 0) return;
        if (m.x + m.width > canvas.width) canvas.width = m.x + m.width;
        if (m.y + m.height > canvas.height) canvas.height = m.y + m.height;
        const pixels = m.rgba instanceof Uint8ClampedArray
          ? m.rgba
          : ArrayBuffer.isView(m.rgba)
            ? new Uint8ClampedArray(m.rgba.buffer, m.rgba.byteOffset, m.rgba.byteLength)
            : new Uint8ClampedArray(m.rgba);
        const img = new ImageData(pixels, m.width, m.height);
        ctx.putImageData(img, m.x, m.y);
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
