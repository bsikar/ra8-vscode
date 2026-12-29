import type { ChildProcess } from "node:child_process";

const DAP_LISTENING_RE = /listening on tcp:(?:\[[^\]]+\]|[^\s:]+):(\d+)/i;

export function parseDapListeningPort(line: string): number | null {
  const match = DAP_LISTENING_RE.exec(line);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/**
 * Wait for `ra8_emulator dap` to print its readiness line on stderr instead of
 * opening a TCP probe socket (which would consume its single `accept()` call).
 */
export function waitForDapReady(
  proc: ChildProcess,
  requestedPort: number,
  timeoutMs: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    let done = false;
    let buf = "";
    let stderrTail = "";
    const stderr = proc.stderr;

    const cleanup = () => {
      clearTimeout(timer);
      proc.off("error", onError);
      proc.off("exit", onExit);
      if (stderr) stderr.off("data", onData);
    };

    const finishOk = (port: number) => {
      if (done) return;
      done = true;
      cleanup();
      stderr?.resume();
      resolve(port);
    };

    const finishErr = (err: Error) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };

    const onError = (err: Error) =>
      finishErr(new Error(`Failed to launch ra8_emulator dap: ${err.message}`));

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      const detail = stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(
        new Error(`ra8_emulator dap exited early (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`)
      );
    };

    const checkLine = (line: string): boolean => {
      const parsed = parseDapListeningPort(line);
      if (parsed !== null) {
        finishOk(parsed);
        return true;
      }
      if (/listening on tcp:/i.test(line)) {
        finishOk(requestedPort);
        return true;
      }
      return false;
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-512);
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (checkLine(line)) return;
      }
      if (buf) checkLine(buf);
    };

    const timer = setTimeout(() => {
      const detail = stderrTail.trim();
      const suffix = detail ? `: ${detail}` : "";
      finishErr(new Error(`Timed out waiting for ra8_emulator dap on port ${requestedPort}${suffix}`));
    }, timeoutMs);

    proc.once("error", onError);
    proc.once("exit", onExit);
    if (stderr) stderr.on("data", onData);
    else finishErr(new Error("ra8_emulator dap must be spawned with piped stderr"));
  });
}
