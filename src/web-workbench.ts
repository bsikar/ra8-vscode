import crypto from "node:crypto";
import * as vscode from "vscode";
import { validateWebWorkbenchUrl } from "./wire";

export type WebOpenMode = "external" | "webview";

let currentWorkbenchPanel: vscode.WebviewPanel | null = null;
let currentWorkbenchTarget: string | null = null;

function buildWorkbenchHtml(target: string, origin: string): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  const safeSrc = target.replace(/[&"<>]/g, (ch) =>
    ch === "&" ? "&amp;" : ch === '"' ? "&quot;" : ch === "<" ? "&lt;" : "&gt;"
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'nonce-${nonce}';" />
<style nonce="${nonce}">
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: auto; background: var(--vscode-editor-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
  iframe { display: block; margin: 0; padding: 0; width: 100%; height: 100%; min-height: 100vh; border: 0; background: var(--vscode-editor-background); }
  .fallback { padding: 16px; }
  a { color: var(--vscode-textLink-foreground); }
  a:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
</style>
</head>
<body>
  <iframe sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" src="${safeSrc}" title="RA8 Web Workbench">
    <p class="fallback">Your environment could not render the embedded RA8 Web Workbench iframe. Open <a href="${safeSrc}" rel="noopener noreferrer">${safeSrc}</a> in an external browser.</p>
  </iframe>
</body>
</html>`;
}

/**
 * Open the `ra8_emulator` Web Workbench (`RA8EMU-1607`) either in the host
 * browser via `vscode.env.asExternalUri` + `openExternal`, or inside a
 * sandboxed VS Code Webview iframe with strict CSP and no tokens in URLs.
 * Reuses an existing panel when already open and restricts `localResourceRoots` to `[]`.
 */
export async function openWebWorkbench(rawUrl: string, mode: WebOpenMode): Promise<void> {
  const sanitized = validateWebWorkbenchUrl(rawUrl);
  const externalUri = await vscode.env.asExternalUri(vscode.Uri.parse(sanitized.toString()));
  if (mode !== "webview") {
    await vscode.env.openExternal(externalUri);
    return;
  }

  const target = externalUri.toString(true);
  const origin = new URL(target).origin;

  if (currentWorkbenchPanel) {
    currentWorkbenchPanel.reveal(vscode.ViewColumn.Beside);
    if (currentWorkbenchTarget !== target) {
      currentWorkbenchTarget = target;
      currentWorkbenchPanel.webview.html = buildWorkbenchHtml(target, origin);
    }
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "ra8WebWorkbench",
    "RA8 Web Workbench",
    vscode.ViewColumn.Beside,
    { enableScripts: false, retainContextWhenHidden: true, localResourceRoots: [] }
  );
  currentWorkbenchPanel = panel;
  currentWorkbenchTarget = target;
  panel.onDidDispose(() => {
    if (currentWorkbenchPanel === panel) {
      currentWorkbenchPanel = null;
      currentWorkbenchTarget = null;
    }
  });
  panel.webview.html = buildWorkbenchHtml(target, origin);
}

export function disposeWebWorkbench(): void {
  const panel = currentWorkbenchPanel;
  currentWorkbenchPanel = null;
  currentWorkbenchTarget = null;
  panel?.dispose();
}
