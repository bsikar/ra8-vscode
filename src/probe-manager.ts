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
  PROBE_TARGET_PRESETS,
  type ProbeEntry,
  type ProbeEraseReceipt,
  type ProbeFaultDumpReceipt,
  type ProbeFlashReceipt,
  type ProbeGdbEndpoint,
  type ProbeInfoReceipt,
  type ProbeResetReceipt,
  type ProbeTargetEntry,
  type ProbeTargetPreset,
  type ProbeVerifyReceipt,
  type ProbeWakeReceipt,
  SUPPORTED_PROBE_TARGETS_AND_BOARDS,
  buildProbeEraseArgs,
  buildProbeFaultDumpArgs,
  buildProbeFlashArgs,
  buildProbeGdbArgs,
  buildProbeInfoArgs,
  buildProbeListArgs,
  buildProbeResetArgs,
  buildProbeTargetsArgs,
  buildProbeVerifyArgs,
  buildProbeWakeArgs,
  decodeCfsrFlags,
  formatProbeLabel,
  parseProbeEraseJson,
  parseProbeFaultDumpJson,
  parseProbeFlashJson,
  parseProbeInfoJson,
  parseProbeListJson,
  parseProbeResetJson,
  parseProbeTargetsJson,
  parseProbeVerifyJson,
  parseProbeWakeJson,
  runProbeCommand,
  waitForProbeGdbEndpoint,
} from "./probe-cli";
import { PROBE_DEBUG_TYPE } from "./probe-debug";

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

interface SimpleEmitter<T> {
  readonly event: vscode.Event<T>;
  fire(data: T): void;
  dispose(): void;
}

function createEmitter<T>(): SimpleEmitter<T> {
  if (typeof vscode.EventEmitter === "function") {
    return new vscode.EventEmitter<T>();
  }
  const listeners = new Set<(e: T) => void>();
  return {
    event: (listener: (e: T) => unknown) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire: (data: T) => {
      for (const l of listeners) l(data);
    },
    dispose: () => {
      listeners.clear();
    },
  };
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Coordinates native `ra8_probe` hardware workflows (discovery, health info,
 * flashing, verification, erase, reset, wake, fault-dump, and GDB RSP server
 * lifecycle) with strict workspace-trust gating and clean child-process teardown.
 */
export class Ra8ProbeManager implements vscode.Disposable {
  private gdbProc: ChildProcess | null = null;
  private gdbEndpoint: ProbeGdbEndpoint | null = null;
  private readonly intentionalExits = new WeakSet<ChildProcess>();
  private readonly healthCache = new Map<string, ProbeInfoReceipt>();
  private readonly changeEmitter = createEmitter<void>();
  public readonly onDidChangeState = this.changeEmitter.event;

  public constructor(private readonly outputChannel: vscode.OutputChannel) {}

  private getConfig(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("ra8");
  }

  public getProbeBin(): string {
    return expandHomePath(this.getConfig().get<string>("probePath", DEFAULT_PROBE_BIN));
  }

  private getSpeedKhz(): number {
    return this.getConfig().get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ);
  }

  public getActiveGdbEndpoint(): ProbeGdbEndpoint | null {
    return this.gdbEndpoint;
  }

  public getCachedHealth(serial: string): ProbeInfoReceipt | undefined {
    return this.healthCache.get(serial);
  }

  private ensureTrusted(action: string): boolean {
    if (vscode.workspace.isTrusted) return true;
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        "Running ra8_probe {0} requires a trusted workspace. Trust this workspace to access local hardware probes.",
        action
      )
    );
    return false;
  }

  private notifyMissingBinary(probeBin: string): void {
    const openSettings = vscode.l10n.t("Open Settings");
    void vscode.window
      .showErrorMessage(
        vscode.l10n.t(
          'Could not find ra8_probe at "{0}". Install bsikar/ra8-probe or set ra8.probePath in settings.',
          probeBin
        ),
        openSettings
      )
      .then((choice) => {
        if (choice === openSettings) {
          void vscode.commands.executeCommand("workbench.action.openSettings", "ra8.probePath");
        }
      });
  }

  public async queryProbes(cwd?: string): Promise<ProbeEntry[]> {
    const probeBin = this.getProbeBin();
    const args = buildProbeListArgs();
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 10_000 });
    return parseProbeListJson(res.stdout).probes;
  }

  public async queryTargets(cwd?: string): Promise<ProbeTargetEntry[]> {
    const probeBin = this.getProbeBin();
    const args = buildProbeTargetsArgs();
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 10_000 });
    return parseProbeTargetsJson(res.stdout).targets;
  }

  private async resolveProbeSerial(
    explicitSerial: string | undefined,
    cwd?: string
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
        { placeHolder: vscode.l10n.t("Select firmware ELF image") }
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
        openLabel: vscode.l10n.t("Select Firmware Image"),
      });
      return uris?.[0]?.fsPath;
    }
    return discovered[0];
  }

  private async pickTarget(explicitTarget?: string): Promise<string | undefined> {
    const configured = (explicitTarget ?? this.getConfig().get<string>("probeTarget", "")).trim();
    if (configured) return configured;
    if (typeof vscode.window.showQuickPick === "function") {
      const picked = await vscode.window.showQuickPick(
        [
          ...PROBE_TARGET_PRESETS.map((p) => ({
            label: p.board,
            description: p.label,
            target: p.board,
          })),
          ...SUPPORTED_PROBE_TARGETS_AND_BOARDS.filter(
            (t) => !PROBE_TARGET_PRESETS.some((p) => p.board === t)
          ).map((t) => ({ label: t, description: `MCU ${t.toUpperCase()}`, target: t })),
        ],
        { placeHolder: vscode.l10n.t("Select target Renesas RA board or MCU") }
      );
      return picked?.target;
    }
    return "ra8d2";
  }

  public async probeInfo(opts?: {
    target?: string;
    serial?: string;
  }): Promise<ProbeInfoReceipt | undefined> {
    if (!this.ensureTrusted("info")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const target = (opts?.target ?? this.getConfig().get<string>("probeTarget", "")).trim() || undefined;
    const probeBin = this.getProbeBin();
    const args = buildProbeInfoArgs({
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 15_000 });
      const info = parseProbeInfoJson(res.stdout);
      if (probeSelection.serial) {
        this.healthCache.set(probeSelection.serial, info);
      }
      this.changeEmitter.fire();
      const vtref = info.vtref_mv !== null ? `${info.vtref_mv}mV` : "n/a";
      const msg = `RA8 Probe Info [${info.status}]: target=${info.target ?? "unknown"} VTref=${vtref} CPUID=0x${info.cpuid.toString(16)} lockup=${info.lockup} halted=${info.halted}${info.pnr ? ` PNR=${info.pnr}` : ""}`;
      this.outputChannel.appendLine(`[probe] ${msg}`);
      void vscode.window.showInformationMessage(msg);
      return info;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] info failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Probe Info: ${msg}`);
      return undefined;
    }
  }

  public async flashFirmware(opts?: {
    image?: string;
    target?: string;
    serial?: string;
  }): Promise<ProbeFlashReceipt | undefined> {
    if (!this.ensureTrusted("flash")) return undefined;

    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const image = opts?.image ?? (await this.pickElfImage(cwd));
    if (!image) return undefined;

    const target = await this.pickTarget(opts?.target);
    if (!target) return undefined;

    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const probeBin = this.getProbeBin();
    const args = buildProbeFlashArgs({
      image,
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      verify: true,
      reset: true,
      run: true,
      json: true,
    });

    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    const execFlash = async (): Promise<ProbeFlashReceipt> => {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 120_000 });
      return parseProbeFlashJson(res.stdout);
    };

    try {
      const receipt =
        typeof vscode.window.withProgress === "function"
          ? await vscode.window.withProgress(
              {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t("Flashing {0} to {1}...", path.basename(image), target),
                cancellable: false,
              },
              execFlash
            )
          : await execFlash();

      const strippedNote =
        receipt.stripped_segments > 0
          ? ` (${receipt.stripped_segments} option segment(s) safety-stripped)`
          : "";
      this.outputChannel.appendLine(
        `[probe] flash OK: target=${receipt.target} bytes=${receipt.bytes} verified=${receipt.verified} running=${receipt.running}${strippedNote}`
      );
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Flashed {0} bytes to {1} (verified={2}){3}.",
          String(receipt.bytes),
          receipt.target,
          String(receipt.verified),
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
      void vscode.window.showErrorMessage(`RA8 Flash: ${msg}`);
      return undefined;
    }
  }

  public async verifyFirmware(opts?: {
    image?: string;
    target?: string;
    serial?: string;
  }): Promise<ProbeVerifyReceipt | undefined> {
    if (!this.ensureTrusted("verify")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const image = opts?.image ?? (await this.pickElfImage(cwd));
    if (!image) return undefined;
    const target = await this.pickTarget(opts?.target);
    if (!target) return undefined;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const probeBin = this.getProbeBin();
    const args = buildProbeVerifyArgs({
      image,
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 60_000 });
      const receipt = parseProbeVerifyJson(res.stdout);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Verified {0} bytes on {1} ({2}).",
          String(receipt.bytes),
          receipt.target,
          receipt.status
        )
      );
      return receipt;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] verify failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Verify: ${msg}`);
      return undefined;
    }
  }

  public async eraseTarget(opts?: {
    target?: string;
    serial?: string;
    addr?: number;
    len?: number;
    chip?: boolean;
  }): Promise<ProbeEraseReceipt | undefined> {
    if (!this.ensureTrusted("erase")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const target = await this.pickTarget(opts?.target);
    if (!target) return undefined;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const probeBin = this.getProbeBin();
    const args = buildProbeEraseArgs({
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      addr: opts?.addr,
      len: opts?.len,
      chip: opts?.chip ?? (opts?.addr === undefined),
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 60_000 });
      const receipt = parseProbeEraseJson(res.stdout);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Erased {0} bytes on {1} (kind={2}).",
          String(receipt.bytes),
          receipt.target,
          receipt.kind
        )
      );
      return receipt;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] erase failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Erase: ${msg}`);
      return undefined;
    }
  }

  public async resetTarget(opts?: {
    target?: string;
    serial?: string;
    halt?: boolean;
  }): Promise<ProbeResetReceipt | undefined> {
    if (!this.ensureTrusted("reset")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;
    const target = (opts?.target ?? this.getConfig().get<string>("probeTarget", "")).trim() || undefined;
    const probeBin = this.getProbeBin();
    const args = buildProbeResetArgs({
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      halt: opts?.halt ?? false,
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 15_000 });
      const receipt = parseProbeResetJson(res.stdout);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Target reset complete ({0}).",
          receipt.halted ? "halted" : "running"
        )
      );
      return receipt;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] reset failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Reset: ${msg}`);
      return undefined;
    }
  }

  public async wakeTarget(opts?: {
    target?: string;
    serial?: string;
    attempts?: number;
  }): Promise<ProbeWakeReceipt | undefined> {
    if (!this.ensureTrusted("wake")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const target = await this.pickTarget(opts?.target);
    if (!target) return undefined;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const probeBin = this.getProbeBin();
    const args = buildProbeWakeArgs({
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      attempts: opts?.attempts ?? 30,
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 30_000 });
      const receipt = parseProbeWakeJson(res.stdout);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Woke {0} after {1} attempt(s) (LPSCR cleared={2}).",
          receipt.target,
          String(receipt.attempts),
          String(receipt.lpscr_cleared)
        )
      );
      return receipt;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] wake failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Wake: ${msg}`);
      return undefined;
    }
  }

  public async faultDump(opts?: {
    target?: string;
    serial?: string;
    core?: number | string;
  }): Promise<ProbeFaultDumpReceipt | undefined> {
    if (!this.ensureTrusted("fault-dump")) return undefined;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;
    const target = (opts?.target ?? this.getConfig().get<string>("probeTarget", "")).trim() || undefined;
    const probeBin = this.getProbeBin();
    const args = buildProbeFaultDumpArgs({
      target,
      serial: probeSelection.serial,
      speedKhz: this.getSpeedKhz(),
      core: opts?.core,
      json: true,
    });
    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    try {
      const res = await runProbeCommand(probeBin, args, { cwd, timeoutMs: 15_000 });
      const dump = parseProbeFaultDumpJson(res.stdout);
      this.outputChannel.show(true);
      for (const c of dump.cores) {
        const flags = decodeCfsrFlags(c.cfsr);
        this.outputChannel.appendLine(
          `[fault-dump] ${c.name ?? `cpu${c.core}`}: PC=0x${c.pc.toString(16)} LR=0x${c.lr.toString(16)} SP=0x${c.sp.toString(16)} xPSR=0x${c.xpsr.toString(16)} CFSR=0x${c.cfsr.toString(16)}${flags.length ? ` (${flags.join("|")})` : ""} HFSR=0x${c.hfsr.toString(16)} MMFAR=0x${c.mmfar.toString(16)} BFAR=0x${c.bfar.toString(16)}`
        );
      }
      const primary = dump.cores[0];
      const summary = primary
        ? `Fault dump (${dump.target ?? "target"}): PC=0x${primary.pc.toString(16)} CFSR=0x${primary.cfsr.toString(16)} (${decodeCfsrFlags(primary.cfsr).join("|") || "none"})`
        : "Fault dump complete (see RA8 Probe output).";
      void vscode.window.showInformationMessage(summary);
      return dump;
    } catch (err) {
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
        return undefined;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.outputChannel.appendLine(`[probe] fault-dump failed: ${msg}`);
      void vscode.window.showErrorMessage(`RA8 Fault Dump: ${msg}`);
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
      const stopLabel = vscode.l10n.t("Stop Server");
      const ep = this.gdbEndpoint;
      void vscode.window
        .showInformationMessage(
          vscode.l10n.t(
            "RA8 Probe GDB server is already listening on {0}:{1}. Connect GDB with: target extended-remote {0}:{1}",
            ep.host,
            String(ep.port)
          ),
          stopLabel
        )
        .then((choice) => {
          if (choice === stopLabel) {
            void this.stopGdbServer();
          }
        });
      return ep;
    }

    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const cfg = this.getConfig();
    const host = opts?.host ?? cfg.get<string>("probeGdbHost", DEFAULT_PROBE_GDB_HOST);
    const port = opts?.port ?? cfg.get<number>("probeGdbPort", DEFAULT_PROBE_GDB_PORT);
    const target = (opts?.target ?? cfg.get<string>("probeTarget", "")).trim() || undefined;

    const probeSelection = await this.resolveProbeSerial(opts?.serial, cwd);
    if (probeSelection.cancelled) return undefined;

    const probeBin = this.getProbeBin();
    const args = buildProbeGdbArgs(
      {
        host,
        port,
        target,
        serial: probeSelection.serial,
        speedKhz: this.getSpeedKhz(),
      },
      { trusted: vscode.workspace.isTrusted }
    );

    this.outputChannel.appendLine(`[probe] ${probeBin} ${args.join(" ")}`);
    const proc = spawn(probeBin, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.gdbProc = proc;
    let startupComplete = false;

    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    proc.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : outDecoder.write(chunk);
      if (text) this.outputChannel.append(text);
    });
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : errDecoder.write(chunk);
      if (text) this.outputChannel.append(text);
    });

    proc.once("error", (err) => {
      if (this.gdbProc === proc) {
        this.gdbProc = null;
        this.gdbEndpoint = null;
        this.changeEmitter.fire();
      }
      if (isEnoent(err)) {
        this.notifyMissingBinary(probeBin);
      } else {
        this.outputChannel.appendLine(`[probe] gdb spawn error: ${err.message}`);
        void vscode.window.showErrorMessage(`RA8 Probe GDB: ${err.message}`);
      }
    });

    proc.once("exit", (code, signal) => {
      const tail = outDecoder.end() + errDecoder.end();
      if (tail) this.outputChannel.append(tail);
      if (this.gdbProc === proc) {
        this.gdbProc = null;
        this.gdbEndpoint = null;
        this.changeEmitter.fire();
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
      this.changeEmitter.fire();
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
        this.changeEmitter.fire();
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
    this.changeEmitter.fire();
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

  public async launchDebugForTarget(opts: {
    target: string;
    serial?: string;
    image?: string;
  }): Promise<boolean> {
    if (!this.ensureTrusted("debug")) return false;
    const folder = vscode.workspace.workspaceFolders?.[0];
    const image = opts.image ?? (await this.pickElfImage(folder?.uri.fsPath));
    if (!image) return false;
    return vscode.debug.startDebugging(folder, {
      type: PROBE_DEBUG_TYPE,
      request: "launch",
      name: `RA8 Hardware (${opts.target})`,
      program: image,
      target: opts.target,
      serial: opts.serial,
      flashOnLaunch: true,
      stopOnEntry: true,
    });
  }

  public dispose(): void {
    const proc = this.gdbProc;
    this.gdbProc = null;
    this.gdbEndpoint = null;
    if (proc) {
      this.intentionalExits.add(proc);
      void terminateProcess(proc, 1500);
    }
    this.changeEmitter.dispose();
  }
}

export type ProbeTreeNode =
  | { kind: "section"; id: "probes" | "targets" | "services"; label: string }
  | { kind: "probe"; probe: ProbeEntry; health?: ProbeInfoReceipt }
  | { kind: "target"; preset: ProbeTargetPreset }
  | { kind: "gdbService"; endpoint: ProbeGdbEndpoint }
  | { kind: "empty"; message: string };

/**
 * Activity Bar TreeView provider for **Probes & Targets** (`ra8.probesView`).
 */
export class Ra8ProbesTreeDataProvider implements vscode.TreeDataProvider<ProbeTreeNode>, vscode.Disposable {
  private readonly changeEmitter = createEmitter<ProbeTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly sub: vscode.Disposable;
  private cachedProbes: ProbeEntry[] | null = null;

  public constructor(private readonly manager: Ra8ProbeManager) {
    this.sub = this.manager.onDidChangeState(() => this.changeEmitter.fire(undefined));
  }

  public refresh(): void {
    this.cachedProbes = null;
    this.changeEmitter.fire(undefined);
  }

  public getTreeItem(node: ProbeTreeNode): vscode.TreeItem {
    if (node.kind === "section") {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
      item.contextValue = `ra8Section_${node.id}`;
      return item;
    }

    if (node.kind === "probe") {
      const item = new vscode.TreeItem(
        formatProbeLabel(node.probe),
        vscode.TreeItemCollapsibleState.None
      );
      const parts = [`${node.probe.transport} ${node.probe.vid}:${node.probe.pid}`];
      if (node.probe.vcom_path) parts.push(`VCOM ${node.probe.vcom_path}`);
      if (node.health) {
        const vt = node.health.vtref_mv !== null ? `${node.health.vtref_mv}mV` : "n/a";
        parts.push(`${node.health.status} ${vt}`);
      }
      item.description = parts.join(" · ");
      item.tooltip = `Serial: ${node.probe.serial}\nTransport: ${node.probe.transport}\nUSB: ${node.probe.vid}:${node.probe.pid}\nVCOM: ${node.probe.vcom_path ?? "none"}`;
      item.contextValue = node.probe.vcom_path ? "ra8ProbeWithVcom" : "ra8Probe";
      item.iconPath = new vscode.ThemeIcon(
        node.health?.lockup ? "warning" : "plug"
      );
      return item;
    }

    if (node.kind === "target") {
      const item = new vscode.TreeItem(
        node.preset.board,
        vscode.TreeItemCollapsibleState.None
      );
      item.description = `${node.preset.id.toUpperCase()} · ${node.preset.coreNames.join(" + ")} · ${node.preset.nvKind}`;
      item.tooltip = node.preset.label;
      item.contextValue = "ra8TargetPreset";
      item.iconPath = new vscode.ThemeIcon("circuit-board");
      return item;
    }

    if (node.kind === "gdbService") {
      const item = new vscode.TreeItem(
        `GDB Server ${node.endpoint.host}:${node.endpoint.port}`,
        vscode.TreeItemCollapsibleState.None
      );
      item.description = node.endpoint.target ? `target=${node.endpoint.target}` : "running";
      item.contextValue = "ra8GdbService";
      item.iconPath = new vscode.ThemeIcon("radio-tower");
      return item;
    }

    const item = new vscode.TreeItem(node.message, vscode.TreeItemCollapsibleState.None);
    item.contextValue = "ra8Empty";
    return item;
  }

  public async getChildren(node?: ProbeTreeNode): Promise<ProbeTreeNode[]> {
    if (!node) {
      const sections: ProbeTreeNode[] = [
        { kind: "section", id: "probes", label: "Connected Probes" },
        { kind: "section", id: "targets", label: "Board Presets & Targets" },
      ];
      if (this.manager.getActiveGdbEndpoint()) {
        sections.push({ kind: "section", id: "services", label: "Active Services" });
      }
      return sections;
    }

    if (node.kind === "section" && node.id === "probes") {
      if (!vscode.workspace.isTrusted) {
        return [{ kind: "empty", message: "Trust workspace to discover hardware probes" }];
      }
      if (this.cachedProbes === null) {
        try {
          const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          this.cachedProbes = await this.manager.queryProbes(cwd);
        } catch {
          return [{ kind: "empty", message: "ra8_probe unavailable (check ra8.probePath)" }];
        }
      }
      if (this.cachedProbes.length === 0) {
        return [{ kind: "empty", message: "No probes connected (CMSIS-DAP / J-Link OB)" }];
      }
      return this.cachedProbes.map((probe) => ({
        kind: "probe",
        probe,
        health: this.manager.getCachedHealth(probe.serial),
      }));
    }

    if (node.kind === "section" && node.id === "targets") {
      return PROBE_TARGET_PRESETS.map((preset) => ({ kind: "target", preset }));
    }

    if (node.kind === "section" && node.id === "services") {
      const ep = this.manager.getActiveGdbEndpoint();
      return ep ? [{ kind: "gdbService", endpoint: ep }] : [];
    }

    return [];
  }

  public dispose(): void {
    this.sub.dispose();
    this.changeEmitter.dispose();
  }
}
