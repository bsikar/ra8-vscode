import crypto from "node:crypto";
import * as vscode from "vscode";
import { validateWebWorkbenchUrl } from "./wire";

export type WebOpenMode = "external" | "webview";

/**
 * Open the `ra8_emulator` Web Workbench (`RA8EMU-1607`) either in the host
 * browser via `vscode.env.asExternalUri` + `openExternal`, or inside a
 * sandboxed VS Code Webview iframe with strict CSP and no tokens in URLs.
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
  const nonce = crypto.randomBytes(16).toString("hex");
  const safeSrc = target.replace(/[&"<>]/g, (ch) =>
    ch === "&" ? "&amp;" : ch === '"' ? "&quot;" : ch === "<" ? "&lt;" : "&gt;"
  );
  const panel = vscode.window.createWebviewPanel(
    "ra8WebWorkbench",
    "RA8 Web Workbench",
    vscode.ViewColumn.Beside,
    { enableScripts: false, retainContextWhenHidden: true }
  );
  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'nonce-${nonce}';" />
<style nonce="${nonce}">
  html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; overflow: hidden; background: var(--vscode-editor-background); }
</style>
</head>
<body>
  <iframe sandbox="allow-scripts allow-same-origin allow-forms allow-downloads" src="${safeSrc}" title="RA8 Web Workbench"></iframe>
</body>
</html>`;
}
