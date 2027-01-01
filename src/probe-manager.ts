import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import { expandHomePath, terminateProcess } from "./dap-launch";
import {
  DEFAULT_PROBE_BIN,
  DEFAULT_PROBE_GDB_HOST,
  DEFAULT_PROBE_GDB_PORT,
  DEFAULT_PROBE_SPEED_KHZ,
  type ProbeEntry,
  type ProbeFlashReceipt,
  type ProbeGdbEndpoint,
  SUPPORTED_PROBE_TARGETS,
  buildProbeFlashArgs,
  buildProbeGdbArgs,
  buildProbeListArgs,
  formatProbeLabel,
  parseProbeFlashJson,
  parseProbeListJson,
  runProbeCommand,
  waitForProbeGdbEndpoint,
} from "./probe-cli";

function discoverWorkspaceElfs(folderPath: string): string[] {
  const found: string[] = [];
  for (const relDir of [path.join("zig-out", "bin"), "build"]) {
    const dir = path.join(folderPath, relDir);
    try {
      const entries = fs.readdirSync(dir);
      for (const name of entries) {
        if (name.toLowerCase().endsWith(".elf")) {
          found.push(path.join(dir, name));
        }
      }
    } catch {
      // Directory does not exist or is unreadable.
    }
  }
  return found;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

export class Ra8ProbeManager implements vscode.Disposable {
  private gdbProc: ChildProcess | null = null;
  private gdbEndpoint: ProbeGdbEndpoint | null = null;
  private readonly intentionalExits = new WeakSet<ChildProcess>();

  public constructor(private readonly outputChannel: vscode.OutputChannel) {}

  public get activeGdbEndpoint(): ProbeGdbEndpoint | null {
    return this.gdbEndpoint;
  }

  private getConfig() {
    return vscode.workspace.getConfiguration("ra8");
  }

  private getProbeBin(): string {
    const raw = this.getConfig().get<string>("probePath", DEFAULT_PROBE_BIN);
    return expandHomePath(raw || DEFAULT_PROBE_BIN);
  }

  private ensureTrusted(actionLabel: string): boolean {
    if (vscode.workspace.isTrusted) return true;
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        "Running ra8_probe ({0}) requires a trusted workspace. Trust this workspace to access local hardware probes.",
        actionLabel
      )
    );
    return false;
  }

  private notifyMissingBinary(probeBin: string): void {
    const winHint = process.platform === "win32" ? " (include .exe on Windows)" : "";
    void vscode.window
      .showErrorMessage(
        vscode.l10n.t(
          'Could not find ra8_probe at "{0}"{1}. Install bsikar/ra8-probe or configure ra8.probePath.',
          probeBin,
          winHint
        ),
        vscode.l10n.t("Open Settings")
      )
      .then((choice) => {
        if (choice) {
          void vscode.commands.executeCommand("workbench.action.openSettings", "ra8.probePath");
        }
      });
  }

  public async queryProbes(cwd?: string): Promise<ProbeEntry[]> {
    const probeBin = this.getProbeBin();
    const args = buildProbeListArgs();
    this.outputChannel.appendLine(`[probe] running: ${probeBin} ${args.join(" ")}`);
    const result = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 15_000 });
    if (result.stderr.trim()) {
      this.outputChannel.appendLine(result.stderr.trim());
    }
    const parsed = parseProbeListJson(result.stdout);
    this.outputChannel.appendLine(`[probe] found ${parsed.probes.length} probe(s)`);
    return parsed.probes;
  }

  private async pickSerialIfAmbiguous(
    cwd: string | undefined,
    explicitSerial?: string
  ): Promise<{ cancelled: boolean; serial?: string }> {
    if (explicitSerial) return { cancelled: false, serial: explicitSerial };
    let probes: ProbeEntry[];
    try {
      probes = await this.queryProbes(cwd);
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(this.getProbeBin());
        return { cancelled: true };
      }
      // Let the main flash/gdb command report its exact probe error.
      return { cancelled: false };
    }
    if (probes.length <= 1) {
      return { cancelled: false, serial: probes[0]?.serial };
    }
    if (typeof vscode.window.showQuickPick !== "function") {
      return { cancelled: false, serial: probes[0]?.serial };
    }
    const picked = await vscode.window.showQuickPick(
      probes.map((p) => ({
        label: formatProbeLabel(p),
        description: `${p.transport} ${p.vid}:${p.pid}`,
        detail: p.vcom_path ? `VCOM: ${p.vcom_path}` : undefined,
        serial: p.serial,
      })),
      { placeHolder: vscode.l10n.t("Select a hardware probe") }
    );
    if (!picked) return { cancelled: true };
    return { cancelled: false, serial: picked.serial };
  }

  public async listProbesInteractive(): Promise<ProbeEntry[] | undefined> {
    if (!this.ensureTrusted("list")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const probeBin = this.getProbeBin();
    let probes: ProbeEntry[];
    try {
      probes = await this.queryProbes(cwd);
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] list failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Probe: ${msg}`);
      return undefined;
    }

    if (probes.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t("No RA8 hardware probes detected (CMSIS-DAP or J-Link OB).")
      );
      return probes;
    }

    for (const p of probes) {
      this.outputChannel.appendLine(
        `  - ${p.vid}:${p.pid} serial=${p.serial} transport=${p.transport} product="${p.product}" vcom=${p.vcom_path ?? "none"}`
      );
    }

    if (typeof vscode.window.showQuickPick === "function") {
      const picked = await vscode.window.showQuickPick(
        probes.map((p) => ({
          label: formatProbeLabel(p),
          description: `${p.transport} ${p.vid}:${p.pid}`,
          detail: p.vcom_path ? `VCOM: ${p.vcom_path}` : undefined,
          probe: p,
        })),
        {
          placeHolder: vscode.l10n.t(
            "{0} hardware probe(s) detected — select one to start ra8_probe gdb",
            String(probes.length)
          ),
        }
      );
      if (picked) {
        await this.startGdbServer({ serial: picked.probe.serial });
      }
    } else {
      const summary = probes.map(formatProbeLabel).join(", ");
      void vscode.window.showInformationMessage(
        vscode.l10n.t("Detected {0} RA8 probe(s): {1}", String(probes.length), summary)
      );
    }
    return probes;
  }

  private async pickElfImage(cwd?: string): Promise<string | undefined> {
    const discovered = cwd ? discoverWorkspaceElfs(cwd) : [];
    if (discovered.length === 1) {
      return discovered[0];
    }
    if (discovered.length > 1 && typeof vscode.window.showQuickPick === "function") {
      const browseLabel = vscode.l10n.t("Browse for firmware image...");
      const picked = await vscode.window.showQuickPick(
        [
          ...discovered.map((filePath) => ({
            label: path.basename(filePath),
            description: cwd ? path.relative(cwd, filePath) : filePath,
            filePath,
          })),
          { label: browseLabel, description: "", filePath: "" },
        ],
        { placeHolder: vscode.l10n.t("Select firmware ELF image to flash") }
      );
      if (!picked) return undefined;
      if (picked.filePath) return picked.filePath;
    }
    if (typeof vscode.window.showOpenDialog === "function") {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { Firmware: ["elf", "hex", "bin"] },
        openLabel: vscode.l10n.t("Flash Image"),
      });
      return uris?.[0]?.fsPath;
    }
    return discovered[0];
  }

  private async pickTarget(explicitTarget?: string): Promise<string | undefined> {
    const configured = (explicitTarget ?? this.getConfig().get<string>("probeTarget", "")).trim();
    if (configured) return configured;
    if (typeof vscode.window.showQuickPick === "function") {
      return vscode.window.showQuickPick([...SUPPORTED_PROBE_TARGETS], {
        placeHolder: vscode.l10n.t("Select target Renesas RA MCU"),
      });
    }
    return "ra8d2";
  }

  public async flashFirmware(opts?: {
    image?: string;
    target?: string;
    serial?: string;
  }): Promise<ProbeFlashReceipt | undefined> {
    if (!this.ensureTrusted("flash")) return undefined;

    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const image = opts?.image ?? (await this.pickElfImage(cwd));
    if (!image) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t("No firmware image selected. Build your firmware (zig-out/bin/*.elf) first.")
      );
      return undefined;
    }
    const resolvedImage = path.isAbsolute(expandHomePath(image))
      ? expandHomePath(image)
      : cwd
        ? path.resolve(cwd, expandHomePath(image))
        : path.resolve(expandHomePath(image));
    if (!fs.existsSync(resolvedImage)) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t("Firmware image not found at {0} — build your firmware first.", resolvedImage)
      );
      return undefined;
    }

    const target = await this.pickTarget(opts?.target);
    if (!target) return undefined;

    const serialChoice = await this.pickSerialIfAmbiguous(cwd, opts?.serial);
    if (serialChoice.cancelled) return undefined;

    const speedKhz = this.getConfig().get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ);
    const probeBin = this.getProbeBin();
    const args = buildProbeFlashArgs({
      image: resolvedImage,
      target,
      serial: serialChoice.serial,
      speedKhz,
      verify: true,
      reset: true,
      run: true,
      json: true,
    });

    const execute = async (): Promise<ProbeFlashReceipt> => {
      this.outputChannel.appendLine(`[probe] flashing: ${probeBin} ${args.join(" ")}`);
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 120_000 });
      if (res.stderr.trim()) {
        this.outputChannel.appendLine(res.stderr.trim());
      }
      const receipt = parseProbeFlashJson(res.stdout);
      this.outputChannel.appendLine(
        `[probe] flash ${receipt.status}: target=${receipt.target} bytes=${receipt.bytes} segments=${receipt.segments} verified=${receipt.verified} sha256=${receipt.sha256.slice(0, 12)}`
      );
      return receipt;
    };

    try {
      const receipt =
        typeof vscode.window.withProgress === "function"
          ? await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t(
                  "Flashing {0} to {1} via ra8_probe...",
                  path.basename(resolvedImage),
                  target
                ),
                cancellable: false,
              },
              execute
            )
          : await execute();

      const strippedNote =
        receipt.stripped_segments > 0
          ? ` (${receipt.stripped_segments} option-memory segment(s) fenced)`
          : "";
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "RA8 Probe flashed {0} bytes to {1} (verified={2}, sha256={3}){4}.",
          String(receipt.bytes),
          receipt.target,
          String(receipt.verified),
          receipt.sha256.slice(0, 12),
          strippedNote
        )
      );
      return receipt;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] flash failed: ${msg}`);
      this.outputChannel.show(true);
      void vscode.window.showErrorMessage(`RA8 Probe Flash: ${msg}`);
      return undefined;
    }
  }

  public async startGdbServer(opts?: {
    host?: string;
    port?: number;
    target?: string;
    serial?: string;
  }): Promise<ProbeGdbEndpoint | undefined> {
    if (!this.ensureTrusted("gdb")) return undefined;

    if (this.gdbProc && this.gdbEndpoint) {
      const active = this.gdbEndpoint;
      const stopLabel = vscode.l10n.t("Stop Server");
      const outLabel = vscode.l10n.t("Show Output");
      const choice = await vscode.window.showInformationMessage(
        vscode.l10n.t(
          "RA8 Probe GDB server is already listening on {0}:{1}.",
          active.host,
          String(active.port)
        ),
        outLabel,
        stopLabel
      );
      if (choice === stopLabel) {
        await this.stopGdbServer();
      } else if (choice === outLabel) {
        this.outputChannel.show(false);
      }
      return active;
    }

    const cfg = this.getConfig();
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const host = opts?.host ?? cfg.get<string>("probeGdbHost", DEFAULT_PROBE_GDB_HOST);
    const port = opts?.port ?? cfg.get<number>("probeGdbPort", DEFAULT_PROBE_GDB_PORT);
    const target = (opts?.target ?? cfg.get<string>("probeTarget", "")).trim() || undefined;
    const speedKhz = cfg.get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ);

    const serialChoice = await this.pickSerialIfAmbiguous(cwd, opts?.serial);
    if (serialChoice.cancelled) return undefined;

    let args: string[];
    try {
      args = buildProbeGdbArgs(
        {
          host,
          port,
          target,
          serial: serialChoice.serial,
          speedKhz,
        },
        { trusted: vscode.workspace.isTrusted }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`RA8 Probe GDB: ${msg}`);
      return undefined;
    }

    const probeBin = this.getProbeBin();
    this.outputChannel.appendLine(`[probe] spawning: ${probeBin} ${args.join(" ")}`);
    const proc = spawn(probeBin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    this.gdbProc = proc;
    this.gdbEndpoint = null;

    let startupComplete = false;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    proc.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      if (text) this.outputChannel.append(text);
    });
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      if (text) this.outputChannel.append(text);
    });

    proc.once("error", (err: NodeJS.ErrnoException) => {
      if (this.gdbProc === proc) {
        this.gdbProc = null;
        this.gdbEndpoint = null;
      }
      this.outputChannel.appendLine(`[probe] gdb spawn error: ${err.message}`);
      if (err.code === "ENOENT") {
        this.notifyMissingBinary(probeBin);
      }
    });

    proc.once("exit", (code, signal) => {
      const tailOut = stdoutDecoder.end();
      const tailErr = stderrDecoder.end();
      if (tailOut) this.outputChannel.append(tailOut);
      if (tailErr) this.outputChannel.append(tailErr);
      if (this.gdbProc === proc) {
        this.gdbProc = null;
        this.gdbEndpoint = null;
      }
      this.outputChannel.appendLine(
        `[probe] gdb process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
      if (startupComplete && !this.intentionalExits.has(proc) && (code !== 0 || signal !== null)) {
        this.outputChannel.show(true);
        void vscode.window
          .showWarningMessage(
            vscode.l10n.t(
              "ra8_probe gdb exited unexpectedly (code={0}, signal={1}). See RA8 Probe output for details.",
              String(code ?? "null"),
              String(signal ?? "null")
            ),
            vscode.l10n.t("Show Output")
          )
          .then((choice) => {
            if (choice) this.outputChannel.show(false);
          });
      }
    });

    try {
      const endpoint = await waitForProbeGdbEndpoint(proc, port, 10_000, {
        keepStreamsOpen: true,
      });
      startupComplete = true;
      this.gdbEndpoint = endpoint;
      const targetSuffix = endpoint.target ? ` (target=${endpoint.target})` : "";
      const stopLabel = vscode.l10n.t("Stop Server");
      const outLabel = vscode.l10n.t("Show Output");
      void vscode.window
        .showInformationMessage(
          vscode.l10n.t(
            "RA8 Probe GDB server listening on {0}:{1}{2}. Connect GDB with: target extended-remote {0}:{1}",
            endpoint.host,
            String(endpoint.port),
            targetSuffix
          ),
          outLabel,
          stopLabel
        )
        .then((choice) => {
          if (choice === stopLabel) {
            void this.stopGdbServer();
          } else if (choice === outLabel) {
            this.outputChannel.show(false);
          }
        });
      return endpoint;
    } catch (err) {
      if (this.gdbProc === proc) {
        this.gdbProc = null;
        this.gdbEndpoint = null;
      }
      this.intentionalExits.add(proc);
      void terminateProcess(proc, 1500);
      if (!isEnoent(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        this.outputChannel.appendLine(`[probe] gdb startup failed: ${msg}`);
        this.outputChannel.show(true);
        void vscode.window.showErrorMessage(`RA8 Probe GDB: ${msg}`);
      }
      return undefined;
    }
  }

  public async stopGdbServer(): Promise<void> {
    const proc = this.gdbProc;
    this.gdbProc = null;
    this.gdbEndpoint = null;
    if (!proc) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t("RA8 Probe GDB server is not running.")
      );
      return;
    }
    this.intentionalExits.add(proc);
    await terminateProcess(proc, 1500);
    this.outputChannel.appendLine("[probe] gdb server stopped.");
  }

  public dispose(): void {
    const proc = this.gdbProc;
    this.gdbProc = null;
    this.gdbEndpoint = null;
    if (proc) {
      this.intentionalExits.add(proc);
      void terminateProcess(proc, 1500);
    }
  }
}
