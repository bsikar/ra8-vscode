import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import { BoardPanel } from "./board-panel";
import {
  DapCapabilityStore,
  parseUnsupportedGranularityResponse,
} from "./dap-capabilities";
import {
  DapLaunchError,
  buildDapArgs,
  buildStepBackArgs,
  expandHomePath,
  findUnknownConfigKeys,
  isLoopbackHost,
  stripHistoryDapArg,
  terminateProcess,
  validateAttachConfig,
  waitForDapEndpoint,
} from "./dap-launch";
import { Ra8TestController } from "./hil-runner";
import {
  PROBE_DEBUG_TYPE,
  Ra8ProbeDebugAdapterFactory,
  Ra8ProbeDebugConfigurationProvider,
} from "./probe-debug";
import {
  type ProbeTreeNode,
  Ra8ProbeManager,
  Ra8ProbesTreeDataProvider,
} from "./probe-manager";
import { sharedRpcPool } from "./rpc-client";
import {
  disposeRttTerminal,
  disposeVcomTerminal,
  openRttTerminal,
  openVcomTerminal,
} from "./rtt-terminal";
import {
  type PeripheralTreeNode,
  Ra8PeripheralsTreeDataProvider,
} from "./svd-view";
import { disposeUartTerminal, openUartTerminal } from "./uart-terminal";
import { type WebOpenMode, disposeWebWorkbench, openWebWorkbench } from "./web-workbench";
import { isLoopbackUrl, validateServeWsUrl } from "./wire";

function discoverWorkspaceElf(folderPath: string): string | null {
  for (const relDir of [path.join("zig-out", "bin"), "build"]) {
    const dir = path.join(folderPath, relDir);
    try {
      const entries = fs.readdirSync(dir);
      const elf = entries.find((name) => name.toLowerCase().endsWith(".elf"));
      if (elf) return path.join(dir, elf);
    } catch {
      // Directory does not exist or is unreadable.
    }
  }
  return null;
}

class Ra8DebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  public resolveDebugConfiguration(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    if (!config.type && !config.request && !config.name) {
      if (!folder) return undefined;
      const discovered = discoverWorkspaceElf(folder.uri.fsPath);
      if (!discovered) return undefined;
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            "Launching ra8_emulator requires a trusted workspace. Trust this workspace or attach to a loopback DAP server."
          )
        );
        return undefined;
      }
      return {
        type: "ra8",
        request: "launch",
        name: "RA8 Emulator: Launch ELF",
        program: discovered,
        part: "ra8d2",
        port: 0,
        stopOnEntry: true,
        cwd: folder.uri.fsPath,
      };
    }

    const request = config.request === "attach" ? "attach" : "launch";
    const unknown = findUnknownConfigKeys(config as Record<string, unknown>, request);
    if (unknown.length > 0) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t("RA8 launch.json contains unrecognized option(s): {0}", unknown.join(", "))
      );
    }

    if (request === "attach") {
      if (config.port === undefined) config.port = 4711;
      if (config.host === undefined) config.host = "127.0.0.1";
      if (config.stopOnEntry === undefined) config.stopOnEntry = true;
      if (!vscode.workspace.isTrusted && (typeof config.host !== "string" || !isLoopbackHost(config.host))) {
        void vscode.window.showErrorMessage(
          vscode.l10n.t(
            'Attaching to non-loopback DAP host "{0}" requires a trusted workspace. Trust this workspace or use 127.0.0.1 / localhost / ::1.',
            String(config.host)
          )
        );
        return undefined;
      }
      return config;
    }

    if (!vscode.workspace.isTrusted) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t(
          "Launching ra8_emulator requires a trusted workspace. Trust this workspace or attach to an already-running loopback DAP server."
        )
      );
      return undefined;
    }

    if (config["history"] === undefined && config["historyFrames"] !== undefined) {
      config["history"] = config["historyFrames"];
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'RA8 launch.json uses deprecated "historyFrames"; rename it to "history" instead.'
        )
      );
    }
    if (config.part === undefined) config.part = "ra8d2";
    if (config.port === undefined) config.port = 0;
    if (config.stopOnEntry === undefined) config.stopOnEntry = true;
    if (config.cwd === undefined && folder) config.cwd = folder.uri.fsPath;
    return config;
  }
}

class Ra8DebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory, vscode.Disposable {
  private readonly procs = new Map<string, ChildProcess>();
  private readonly procPorts = new Map<string, number>();
  private readonly exitingByPort = new Map<number, Promise<void>>();
  private readonly intentionalExits = new WeakSet<ChildProcess>();

  public constructor(private readonly outputChannel: vscode.OutputChannel) {}

  public async createDebugAdapterDescriptor(
    session: vscode.DebugSession
  ): Promise<vscode.DebugAdapterDescriptor> {
    const cfg = session.configuration;

    if (cfg["request"] === "attach") {
      const { host, port } = validateAttachConfig(
        { host: cfg["host"], port: cfg["port"] },
        { trusted: vscode.workspace.isTrusted }
      );
      return new vscode.DebugAdapterServer(port, host);
    }

    if (!vscode.workspace.isTrusted) {
      throw new Error(
        "Launching ra8_emulator requires a trusted workspace. Trust this workspace or use request: 'attach' on loopback."
      );
    }

    const rawEmuBin =
      String(cfg["emulatorPath"] ?? "").trim() ||
      vscode.workspace.getConfiguration("ra8").get<string>("emulatorPath", "ra8_emulator");
    const emuBin = expandHomePath(rawEmuBin);

    const cwdRaw =
      typeof cfg["cwd"] === "string" && cfg["cwd"].trim().length > 0
        ? expandHomePath(cfg["cwd"])
        : session.workspaceFolder?.uri.fsPath;

    if (typeof cfg["program"] === "string" && cfg["program"].trim().length > 0) {
      const expandedProgram = expandHomePath(cfg["program"]);
      const resolvedProgram = path.isAbsolute(expandedProgram)
        ? expandedProgram
        : cwdRaw
          ? path.resolve(cwdRaw, expandedProgram)
          : path.resolve(expandedProgram);
      if (!fs.existsSync(resolvedProgram)) {
        throw new Error(
          vscode.l10n.t(
            "Firmware ELF not found at {0} — build your firmware first.",
            resolvedProgram
          )
        );
      }
    }

    const args = buildDapArgs({
      part: cfg["part"],
      port: cfg["port"],
      history: cfg["history"],
      historyFrames: cfg["historyFrames"],
      cpu1: cfg["cpu1"],
      boardProfile: cfg["boardProfile"],
    });
    const requestedPort = Number(args[args.length - 1]);

    if (requestedPort > 0) {
      const priorExit = this.exitingByPort.get(requestedPort);
      if (priorExit) {
        await priorExit;
      }
    }

    let endpoint: { host: string; port: number };
    try {
      endpoint = await this.spawnAndWait(session.id, emuBin, args, cwdRaw, requestedPort);
    } catch (err) {
      if (err instanceof DapLaunchError && err.canRetryWithoutHistory) {
        const fallbackArgs = stripHistoryDapArg(args);
        this.outputChannel.appendLine(
          `[dap] legacy ra8_emulator rejected --history; retrying without --history: ${emuBin} ${fallbackArgs.join(" ")}`
        );
        void vscode.window.showWarningMessage(
          vscode.l10n.t(
            "Installed ra8_emulator does not support --history (time-travel). Starting without reverse debugging — update ra8_emulator to enable time-travel."
          )
        );
        endpoint = await this.spawnAndWait(session.id, emuBin, fallbackArgs, cwdRaw, requestedPort);
      } else {
        throw err;
      }
    }
    return new vscode.DebugAdapterServer(endpoint.port, endpoint.host);
  }

  private async spawnAndWait(
    sessionId: string,
    emuBin: string,
    args: string[],
    cwdRaw: string | undefined,
    requestedPort: number
  ): Promise<{ host: string; port: number }> {
    this.outputChannel.appendLine(`[dap] spawning: ${emuBin} ${args.join(" ")}`);
    const proc = spawn(emuBin, args, { cwd: cwdRaw, stdio: ["ignore", "pipe", "pipe"] });
    this.procs.set(sessionId, proc);
    if (requestedPort > 0) this.procPorts.set(sessionId, requestedPort);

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
      if (this.procs.get(sessionId) === proc) {
        this.procs.delete(sessionId);
        this.procPorts.delete(sessionId);
      }
      this.outputChannel.appendLine(`[dap] spawn error: ${err.message}`);
      if (err.code === "ENOENT") {
        const winHint = process.platform === "win32" ? " (include .exe on Windows)" : "";
        void vscode.window
          .showErrorMessage(
            vscode.l10n.t(
              'Could not find ra8_emulator at "{0}"{1}. Install it or configure ra8.emulatorPath.',
              emuBin,
              winHint
            ),
            vscode.l10n.t("Open Settings")
          )
          .then((choice) => {
            if (choice) {
              void vscode.commands.executeCommand("workbench.action.openSettings", "ra8.emulatorPath");
            }
          });
      }
    });

    proc.once("exit", (code, signal) => {
      const tailOut = stdoutDecoder.end();
      const tailErr = stderrDecoder.end();
      if (tailOut) this.outputChannel.append(tailOut);
      if (tailErr) this.outputChannel.append(tailErr);
      if (this.procs.get(sessionId) === proc) {
        this.procs.delete(sessionId);
        this.procPorts.delete(sessionId);
      }
      this.outputChannel.appendLine(
        `[dap] process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
      if (startupComplete && !this.intentionalExits.has(proc) && (code !== 0 || signal !== null)) {
        this.outputChannel.show(true);
        void vscode.window
          .showWarningMessage(
            vscode.l10n.t(
              "ra8_emulator dap exited unexpectedly (code={0}, signal={1}). See RA8 Emulator output for details.",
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
      const endpoint = await waitForDapEndpoint(proc, requestedPort, 5000, {
        keepStderrOpen: true,
        args,
      });
      startupComplete = true;
      return endpoint;
    } catch (err) {
      if (this.procs.get(sessionId) === proc) {
        this.cleanupSession(sessionId);
      } else {
        this.intentionalExits.add(proc);
        void terminateProcess(proc, 1500);
      }
      throw err;
    }
  }

  public cleanupSession(sessionId: string): void {
    const proc = this.procs.get(sessionId);
    const port = this.procPorts.get(sessionId);
    if (!proc) return;
    this.procs.delete(sessionId);
    this.procPorts.delete(sessionId);
    this.intentionalExits.add(proc);
    const exitPromise = terminateProcess(proc, 1500);
    if (port && port > 0) {
      const tracked = exitPromise.finally(() => {
        if (this.exitingByPort.get(port) === tracked) {
          this.exitingByPort.delete(port);
        }
      });
      this.exitingByPort.set(port, tracked);
    }
  }

  public dispose(): void {
    for (const proc of this.procs.values()) {
      this.intentionalExits.add(proc);
      void terminateProcess(proc, 1500);
    }
    this.procs.clear();
    this.procPorts.clear();
    this.exitingByPort.clear();
  }
}

async function confirmInsecureWsTokenIfNeeded(wsUrl: string): Promise<boolean> {
  const parsed = validateServeWsUrl(wsUrl);
  if (parsed.protocol === "ws:" && !isLoopbackUrl(parsed)) {
    const proceed = vscode.l10n.t("Continue over ws://");
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        "Connecting to non-loopback host {0} over unencrypted ws:// would transmit bearer tokens in cleartext. Use wss:// instead.",
        parsed.host
      ),
      { modal: true },
      proceed
    );
    return choice === proceed;
  }
  return true;
}

async function promptForBearerToken(wsUrl: string, reason?: string): Promise<string | undefined> {
  if (!(await confirmInsecureWsTokenIfNeeded(wsUrl))) {
    return undefined;
  }
  const prefix = reason ? `${reason} — ` : "";
  return vscode.window.showInputBox({
    prompt: `${prefix}Bearer token for ${wsUrl} (kept in memory only, leave blank if unauthenticated)`,
    password: true,
    ignoreFocusOut: true,
  });
}

async function resolveInitialToken(wsUrl: string): Promise<{ cancelled: boolean; token?: string }> {
  if (isLoopbackUrl(validateServeWsUrl(wsUrl))) {
    return { cancelled: false, token: undefined };
  }
  const entered = await promptForBearerToken(wsUrl);
  if (entered === undefined) return { cancelled: true };
  return { cancelled: false, token: entered || undefined };
}

function activeRa8Target(): { session: vscode.DebugSession; threadId: number } | null {
  const item = vscode.debug.activeStackItem;
  if (item && item.session.type === "ra8") {
    return { session: item.session, threadId: item.threadId };
  }
  const session = vscode.debug.activeDebugSession;
  if (!session || session.type !== "ra8") return null;
  return { session, threadId: 1 };
}

function syncStepBackContext(store: DapCapabilityStore, session?: vscode.DebugSession): void {
  const active = session ?? vscode.debug.activeDebugSession;
  const enabled = Boolean(active && active.type === "ra8" && store.supportsStepBack(active.id));
  void vscode.commands.executeCommand("setContext", "ra8.supportsStepBack", enabled);
}

async function runReverseRequest(
  store: DapCapabilityStore,
  warnedGranularitySessions: Set<string>,
  command: "stepBack" | "reverseContinue",
  args: Record<string, unknown>,
  session: vscode.DebugSession
): Promise<void> {
  const caps = store.get(session.id);
  if (caps && caps.supportsStepBack === false) {
    void vscode.window.showWarningMessage(
      vscode.l10n.t(
        'RA8 reverse debugging requires history frames: set "history": 64 in launch.json (or pass --history N to ra8_emulator dap).'
      )
    );
    return;
  }
  const sendRequest = async (
    reqArgs: Record<string, unknown>,
    allowGranularityFallback: boolean
  ): Promise<void> => {
    try {
      await session.customRequest(command, reqArgs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        allowGranularityFallback &&
        command === "stepBack" &&
        reqArgs["granularity"] !== "instruction" &&
        /UnsupportedGranularity/i.test(msg)
      ) {
        store.markInstructionOnlyStepping(session.id);
        if (!warnedGranularitySessions.has(session.id)) {
          warnedGranularitySessions.add(session.id);
          void vscode.window.showWarningMessage(
            vscode.l10n.t(
              "This ra8_emulator build only supports instruction-level stepping; falling back to instruction granularity. Update ra8_emulator for DWARF statement stepping."
            )
          );
        }
        await sendRequest({ threadId: reqArgs["threadId"], granularity: "instruction" }, false);
        return;
      }
      if (/UnsupportedRequest/i.test(msg)) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t(
            'RA8 reverse debugging is unavailable on this session: set "history": 64 in launch.json (or pass --history N to ra8_emulator dap).'
          )
        );
        return;
      }
      void vscode.window.showErrorMessage(`RA8 ${command}: ${msg}`);
    }
  };
  await sendRequest(args, true);
}

function extractProbeCmdOpts(
  arg?: unknown
): { serial?: string; target?: string; vcomPath?: string; image?: string } {
  if (!arg || typeof arg !== "object") return {};
  const node = arg as Partial<ProbeTreeNode> & {
    serial?: string;
    target?: string;
    vcomPath?: string;
    image?: string;
  };
  if (node.kind === "probe" && node.probe) {
    return {
      serial: node.probe.serial,
      vcomPath: node.probe.vcom_path ?? undefined,
    };
  }
  if (node.kind === "target" && node.preset) {
    return { target: node.preset.board };
  }
  return {
    serial: typeof node.serial === "string" ? node.serial : undefined,
    target: typeof node.target === "string" ? node.target : undefined,
    vcomPath: typeof node.vcomPath === "string" ? node.vcomPath : undefined,
    image: typeof node.image === "string" ? node.image : undefined,
  };
}

let activeProbeManager: Ra8ProbeManager | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel("RA8 Emulator");
  const probeOutputChannel = vscode.window.createOutputChannel("RA8 Probe");
  const probeManager = new Ra8ProbeManager(probeOutputChannel);
  activeProbeManager = probeManager;

  const factory = new Ra8DebugAdapterFactory(outputChannel);
  const configProvider = new Ra8DebugConfigurationProvider();
  const probeDebugFactory = new Ra8ProbeDebugAdapterFactory(probeOutputChannel);
  const probeDebugConfigProvider = new Ra8ProbeDebugConfigurationProvider(probeOutputChannel);
  const probesTreeProvider = new Ra8ProbesTreeDataProvider(probeManager);
  const peripheralsTreeProvider = new Ra8PeripheralsTreeDataProvider();
  peripheralsTreeProvider.tryAutoLoadWorkspaceSvd();

  const testController =
    typeof vscode.tests?.createTestController === "function" ? new Ra8TestController() : null;

  const capabilityStore = new DapCapabilityStore();
  const warnedGranularitySessions = new Set<string>();

  const trackerFactory: vscode.DebugAdapterTrackerFactory = {
    createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
      return {
        onDidSendMessage: (message: unknown) => {
          const updated = capabilityStore.observeAdapterMessage(session.id, message);
          const active = vscode.debug.activeDebugSession;
          if (updated && (!active || active.id === session.id)) {
            syncStepBackContext(capabilityStore, session);
          }
          if (
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string; event?: string }).type === "event" &&
            (message as { event?: string }).event === "stopped"
          ) {
            void peripheralsTreeProvider.refreshAllLoaded();
          }
          const granErr = parseUnsupportedGranularityResponse(message);
          if (
            granErr &&
            granErr.command !== "stepBack" &&
            !warnedGranularitySessions.has(session.id)
          ) {
            warnedGranularitySessions.add(session.id);
            void vscode.window.showWarningMessage(
              vscode.l10n.t(
                "This ra8_emulator build only supports instruction-level stepping (received UnsupportedGranularity on {0}). Update ra8_emulator for DWARF statement stepping.",
                granErr.command
              )
            );
          }
        },
        onWillStopSession: () => {
          capabilityStore.delete(session.id);
          warnedGranularitySessions.delete(session.id);
          syncStepBackContext(capabilityStore);
        },
      };
    },
  };

  syncStepBackContext(capabilityStore);

  const registrations: vscode.Disposable[] = [
    outputChannel,
    probeOutputChannel,
    probeManager,
    factory,
    probeDebugFactory,
    probesTreeProvider,
    peripheralsTreeProvider,
    {
      dispose: () => {
        if (activeProbeManager === probeManager) {
          activeProbeManager = null;
        }
        BoardPanel.disposeCurrent();
        disposeWebWorkbench();
        disposeUartTerminal();
        disposeRttTerminal();
        disposeVcomTerminal();
        capabilityStore.clear();
        warnedGranularitySessions.clear();
        sharedRpcPool.disposeAll();
      },
    },
    vscode.debug.registerDebugConfigurationProvider(PROBE_DEBUG_TYPE, probeDebugConfigProvider),
    vscode.debug.registerDebugAdapterDescriptorFactory(PROBE_DEBUG_TYPE, probeDebugFactory),
    vscode.debug.registerDebugAdapterTrackerFactory(PROBE_DEBUG_TYPE, trackerFactory),
    vscode.debug.registerDebugConfigurationProvider("ra8", configProvider),
    vscode.debug.registerDebugAdapterDescriptorFactory("ra8", factory),
    vscode.debug.registerDebugAdapterTrackerFactory("ra8", trackerFactory),
    vscode.debug.onDidChangeActiveDebugSession((s) => {
      syncStepBackContext(capabilityStore, s);
      if (s && (s.type === "ra8" || s.type === PROBE_DEBUG_TYPE)) {
        void peripheralsTreeProvider.refreshAllLoaded();
      }
    }),
    vscode.debug.onDidTerminateDebugSession((s) => {
      factory.cleanupSession(s.id);
      probeDebugFactory.cleanupSession(s.id);
      capabilityStore.delete(s.id);
      warnedGranularitySessions.delete(s.id);
      syncStepBackContext(capabilityStore);
    }),
  ];

  if (typeof vscode.window.registerTreeDataProvider === "function") {
    registrations.push(
      vscode.window.registerTreeDataProvider("ra8.probesView", probesTreeProvider),
      vscode.window.registerTreeDataProvider("ra8.peripheralsView", peripheralsTreeProvider)
    );
  }
  if (testController) {
    registrations.push(testController);
  }

  context.subscriptions.push(
    ...registrations,
    vscode.commands.registerCommand("ra8.openBoard", async () => {
      try {
        const wsUrl = vscode.workspace
          .getConfiguration("ra8")
          .get<string>("serveUrl", "ws://127.0.0.1:4567");
        const { cancelled, token } = await resolveInitialToken(wsUrl);
        if (cancelled) return;
        BoardPanel.open(wsUrl, token, promptForBearerToken);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 Board: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.openUart", async () => {
      try {
        const wsUrl = vscode.workspace
          .getConfiguration("ra8")
          .get<string>("serveUrl", "ws://127.0.0.1:4567");
        const { cancelled, token } = await resolveInitialToken(wsUrl);
        if (cancelled) return;
        openUartTerminal(wsUrl, token, (url) => promptForBearerToken(url, "Authentication required"));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 UART: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.openWebWorkbench", async () => {
      try {
        const cfg = vscode.workspace.getConfiguration("ra8");
        const webUrl = cfg.get<string>("webUrl", "http://127.0.0.1:8080");
        const mode = cfg.get<WebOpenMode>("webOpenMode", "external");
        await openWebWorkbench(webUrl, mode);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 Web Workbench: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("ra8.stepBack", async (granularityOrContext?: unknown) => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        warnedGranularitySessions,
        "stepBack",
        buildStepBackArgs(target.threadId, granularityOrContext, {
          instructionOnly: capabilityStore.isInstructionOnlyStepping(target.session.id),
        }),
        target.session
      );
    }),
    vscode.commands.registerCommand("ra8.stepBackInstruction", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        warnedGranularitySessions,
        "stepBack",
        buildStepBackArgs(target.threadId, "instruction"),
        target.session
      );
    }),
    vscode.commands.registerCommand("ra8.reverseContinue", async () => {
      const target = activeRa8Target();
      if (!target) return;
      await runReverseRequest(
        capabilityStore,
        warnedGranularitySessions,
        "reverseContinue",
        { threadId: target.threadId },
        target.session
      );
    }),
    vscode.commands.registerCommand("ra8.listProbes", () => probeManager.listProbesInteractive()),
    vscode.commands.registerCommand("ra8.refreshProbes", () => probesTreeProvider.refresh()),
    vscode.commands.registerCommand("ra8.probeInfo", (arg?: unknown) =>
      probeManager.probeInfo(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.flashHardware", (arg?: unknown) =>
      probeManager.flashFirmware(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.verifyHardware", (arg?: unknown) =>
      probeManager.verifyFirmware(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.eraseHardware", (arg?: unknown) =>
      probeManager.eraseTarget(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.resetHardwareHalt", (arg?: unknown) =>
      probeManager.resetTarget({ ...extractProbeCmdOpts(arg), halt: true })
    ),
    vscode.commands.registerCommand("ra8.resetHardwareRun", (arg?: unknown) =>
      probeManager.resetTarget({ ...extractProbeCmdOpts(arg), halt: false })
    ),
    vscode.commands.registerCommand("ra8.wakeHardware", (arg?: unknown) =>
      probeManager.wakeTarget(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.faultDump", (arg?: unknown) =>
      probeManager.faultDump(extractProbeCmdOpts(arg))
    ),
    vscode.commands.registerCommand("ra8.debugHardware", (arg?: unknown) => {
      const opts = extractProbeCmdOpts(arg);
      return probeManager.launchDebugForTarget({
        target: opts.target ?? "ek-ra8d2",
        serial: opts.serial,
        image: opts.image,
      });
    }),
    vscode.commands.registerCommand(
      "ra8.startProbeGdb",
      (opts?: { host?: string; port?: number; target?: string; serial?: string } | ProbeTreeNode) => {
        const extracted = extractProbeCmdOpts(opts);
        const raw = opts && typeof opts === "object" ? (opts as { host?: string; port?: number }) : {};
        return probeManager.startGdbServer({
          host: raw.host,
          port: raw.port,
          target: extracted.target,
          serial: extracted.serial,
        });
      }
    ),
    vscode.commands.registerCommand("ra8.stopProbeGdb", () => probeManager.stopGdbServer()),
    vscode.commands.registerCommand("ra8.openRtt", async (arg?: unknown) => {
      try {
        const opts = extractProbeCmdOpts(arg);
        const raw = arg && typeof arg === "object" ? (arg as { channel?: number; elf?: string }) : {};
        return openRttTerminal({
          target: opts.target,
          serial: opts.serial,
          elf: raw.elf ?? opts.image,
          channel: raw.channel,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 RTT: ${msg}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("ra8.openVcom", async (arg?: unknown) => {
      try {
        const opts = extractProbeCmdOpts(arg);
        let vcomPath = opts.vcomPath;
        if (!vcomPath) {
          const probes = await probeManager.queryProbes(
            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
          );
          const withVcom = probes.filter((p) => Boolean(p.vcom_path));
          if (withVcom.length === 0) {
            void vscode.window.showInformationMessage(
              vscode.l10n.t("No RA8 probe with a VCOM serial port detected.")
            );
            return undefined;
          }
          if (withVcom.length === 1 || typeof vscode.window.showQuickPick !== "function") {
            vcomPath = withVcom[0]!.vcom_path!;
          } else {
            const picked = await vscode.window.showQuickPick(
              withVcom.map((p) => ({
                label: p.vcom_path!,
                description: `${p.product} (${p.serial})`,
              })),
              { placeHolder: vscode.l10n.t("Select hardware VCOM serial port") }
            );
            vcomPath = picked?.label;
          }
        }
        if (!vcomPath) return undefined;
        return openVcomTerminal(vcomPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`RA8 VCOM: ${msg}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("ra8.refreshPeripherals", () =>
      peripheralsTreeProvider.refreshAllLoaded()
    ),
    vscode.commands.registerCommand("ra8.loadSvd", () => peripheralsTreeProvider.promptAndLoadSvd()),
    vscode.commands.registerCommand("ra8.writeRegister", (node?: PeripheralTreeNode) =>
      node ? peripheralsTreeProvider.writeNodeValue(node) : false
    ),
    vscode.commands.registerCommand("ra8.refreshTests", () => testController?.refreshTests())
  );
}

export function deactivate(): void {
  activeProbeManager?.dispose();
  activeProbeManager = null;
  BoardPanel.disposeCurrent();
  disposeWebWorkbench();
  disposeUartTerminal();
  disposeRttTerminal();
  disposeVcomTerminal();
  sharedRpcPool.disposeAll();
}
