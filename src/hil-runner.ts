import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { expandHomePath } from "./dap-launch";
import {
  DEFAULT_PROBE_BIN,
  DEFAULT_PROBE_SPEED_KHZ,
  buildProbeMemprobeArgs,
  buildProbeRttArgs,
  normalizeProbeTarget,
  parseProbeMemprobeJson,
  parseProbeRttJson,
  runProbeCommand,
} from "./probe-cli";

export type VerifyMode =
  | "uart_scrape"
  | "alive"
  | "jlink_memprobe"
  | "rtt_scrape"
  | "eth_tcp"
  | "c6_camera_livestream";

export interface VerifyMemprobeSpec {
  symbol: string;
  minAdvance: number;
  seconds?: number;
  failureSymbol?: string;
  maxFailureAdvance?: number;
}

export interface VerifyEilBudgets {
  maxVirtualMs?: number;
  maxInstructions?: number;
}

export interface VerifyZonContract {
  filePath: string;
  suiteName: string;
  schemaVersion: number;
  lanes: string[];
  mode: VerifyMode;
  expect?: string;
  expectLine?: number;
  expectNegative: string[];
  hilTimeoutS?: number;
  elfRel?: string;
  cpu1ElfRel?: string;
  memprobe?: VerifyMemprobeSpec;
  eilDeviceOverride?: string;
  eilBudgets?: VerifyEilBudgets;
}

function stripZonComments(src: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      if (i < src.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

function extractBraceBlock(src: string, key: string): string | null {
  const re = new RegExp(`\\.${key}\\s*=\\s*\\.\\{`, "m");
  const m = re.exec(src);
  if (!m) return null;
  let depth = 0;
  const start = m.index + m[0].length - 1;
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return src.slice(start + 1, i);
      }
    }
  }
  return null;
}

function unescapeZonString(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function extractZonStringField(block: string, key: string): string | undefined {
  const re = new RegExp(`\\.${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m");
  const m = re.exec(block);
  return m ? unescapeZonString(m[1]!) : undefined;
}

function extractZonEnumField(block: string, key: string): string | undefined {
  const re = new RegExp(`\\.${key}\\s*=\\s*\\.([A-Za-z_][A-Za-z0-9_]*)`, "m");
  const m = re.exec(block);
  return m ? m[1] : undefined;
}

function extractZonNumberField(block: string, key: string): number | undefined {
  const re = new RegExp(`\\.${key}\\s*=\\s*(0x[0-9a-fA-F_]+|\\d[\\d_]*)`, "m");
  const m = re.exec(block);
  if (!m) return undefined;
  const cleaned = m[1]!.replace(/_/g, "");
  return cleaned.startsWith("0x") ? Number.parseInt(cleaned.slice(2), 16) : Number.parseInt(cleaned, 10);
}

function extractZonStringList(block: string, key: string): string[] {
  const listBlock = extractBraceBlock(block, key);
  if (!listBlock) return [];
  const items: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(listBlock)) !== null) {
    items.push(unescapeZonString(m[1]!));
  }
  return items;
}

function findLineNumber(rawSrc: string, needle: string): number | undefined {
  const lines = rawSrc.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.includes(needle)) return i;
  }
  return undefined;
}

/**
 * Parse a declarative RA8 `verify.zon` file (`.shared` + `.eil` contract) without
 * requiring an external Zig binary at discovery time.
 */
export function parseVerifyZon(rawSource: string, filePath: string, rootDir?: string): VerifyZonContract {
  const cleaned = stripZonComments(rawSource);
  const schemaVersion = extractZonNumberField(cleaned, "schema_version") ?? 1;
  const shared = extractBraceBlock(cleaned, "shared");
  if (!shared) {
    throw new Error(`Invalid verify.zon (${filePath}): missing .shared block`);
  }

  const lanes = extractZonStringList(shared, "lanes");
  const rawMode = extractZonEnumField(shared, "mode") ?? "uart_scrape";
  const validModes: readonly VerifyMode[] = [
    "uart_scrape",
    "alive",
    "jlink_memprobe",
    "rtt_scrape",
    "eth_tcp",
    "c6_camera_livestream",
  ];
  const mode: VerifyMode = (validModes as readonly string[]).includes(rawMode)
    ? (rawMode as VerifyMode)
    : "uart_scrape";

  const expect = extractZonStringField(shared, "expect");
  const expectNegative = extractZonStringList(shared, "expect_negative");
  const hilTimeoutS = extractZonNumberField(shared, "hil_timeout_s");
  const elfRel = extractZonStringField(shared, "elf_rel");
  const cpu1ElfRel = extractZonStringField(shared, "cpu1_elf_rel");

  const mpBlock = extractBraceBlock(shared, "memprobe");
  let memprobe: VerifyMemprobeSpec | undefined;
  if (mpBlock) {
    const symbol = extractZonStringField(mpBlock, "symbol");
    if (symbol) {
      memprobe = {
        symbol,
        minAdvance: extractZonNumberField(mpBlock, "min_advance") ?? 1,
        seconds: extractZonNumberField(mpBlock, "seconds"),
        failureSymbol: extractZonStringField(mpBlock, "failure_symbol"),
        maxFailureAdvance: extractZonNumberField(mpBlock, "max_failure_advance"),
      };
    }
  }

  const eilBlock = extractBraceBlock(cleaned, "eil");
  let eilDeviceOverride: string | undefined;
  let eilBudgets: VerifyEilBudgets | undefined;
  if (eilBlock) {
    eilDeviceOverride = extractZonStringField(eilBlock, "device_override");
    const budgetsBlock = extractBraceBlock(eilBlock, "budgets");
    if (budgetsBlock) {
      eilBudgets = {
        maxVirtualMs: extractZonNumberField(budgetsBlock, "max_virtual_ms"),
        maxInstructions: extractZonNumberField(budgetsBlock, "max_instructions"),
      };
    }
  }

  const dir = path.dirname(filePath);
  const suiteName = rootDir
    ? path.relative(rootDir, dir).replace(/\\/g, "/") || path.basename(dir)
    : path.basename(dir);

  return {
    filePath,
    suiteName,
    schemaVersion,
    lanes: lanes.length > 0 ? lanes : ["ek-ra8d2"],
    mode,
    expect,
    expectLine: expect ? findLineNumber(rawSource, ".expect") : findLineNumber(rawSource, ".mode"),
    expectNegative,
    hilTimeoutS,
    elfRel,
    cpu1ElfRel,
    memprobe,
    eilDeviceOverride,
    eilBudgets,
  };
}

const SKIP_DIRS = new Set([".git", "node_modules", "zig-cache", ".zig-cache", "zig-out", "dist"]);

/**
 * Recursively discover `verify.zon` test contracts inside a workspace root.
 */
export function discoverVerifyZonSuites(rootDir: string, maxDepth = 6): VerifyZonContract[] {
  const results: VerifyZonContract[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name === "verify.zon") {
        const full = path.join(dir, entry.name);
        try {
          const text = fs.readFileSync(full, "utf8");
          results.push(parseVerifyZon(text, full, rootDir));
        } catch {
          // Skip unparseable verify.zon files during discovery.
        }
      }
    }
  };

  walk(rootDir, 0);
  results.sort((a, b) => a.suiteName.localeCompare(b.suiteName));
  return results;
}

export function resolveSuiteElfPath(
  contract: VerifyZonContract,
  workspaceRoot: string,
  lane: string
): string | null {
  const suiteDir = path.dirname(contract.filePath);
  if (contract.elfRel) {
    const candidate = path.resolve(suiteDir, contract.elfRel);
    if (fs.existsSync(candidate)) return candidate;
    const fromRoot = path.resolve(workspaceRoot, contract.elfRel);
    if (fs.existsSync(fromRoot)) return fromRoot;
  }

  const baseName = path.basename(suiteDir);
  const laneUnder = lane.replace(/-/g, "_");
  const candidates = [
    path.join(workspaceRoot, "zig-out", "bin", `${laneUnder}_${baseName}.elf`),
    path.join(workspaceRoot, "zig-out", "bin", `${baseName}.elf`),
    path.join(suiteDir, "zig-out", "bin", `${baseName}.elf`),
    path.join(suiteDir, "build", `${baseName}.elf`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function buildEilEmulatorArgs(
  contract: VerifyZonContract,
  lane: string,
  elfPath: string
): string[] {
  const part = contract.eilDeviceOverride ?? normalizeProbeTarget(lane);
  const args = [elfPath, "--part", part];
  if (contract.eilBudgets?.maxInstructions) {
    args.push("--instructions", String(contract.eilBudgets.maxInstructions));
  } else if (contract.eilBudgets?.maxVirtualMs) {
    args.push("--virtual-ms", String(contract.eilBudgets.maxVirtualMs));
  }
  return args;
}

export function evaluateOutputExpectations(
  output: string,
  contract: VerifyZonContract
): { passed: boolean; message: string } {
  for (const neg of contract.expectNegative) {
    try {
      const re = new RegExp(neg);
      if (re.test(output)) {
        return { passed: false, message: `Negative pattern matched: /${neg}/` };
      }
    } catch {
      if (output.includes(neg)) {
        return { passed: false, message: `Negative pattern matched: "${neg}"` };
      }
    }
  }
  if (contract.expect) {
    try {
      const re = new RegExp(contract.expect);
      if (!re.test(output)) {
        return { passed: false, message: `Expected pattern not found: /${contract.expect}/` };
      }
    } catch {
      if (!output.includes(contract.expect)) {
        return { passed: false, message: `Expected text not found: "${contract.expect}"` };
      }
    }
  }
  return { passed: true, message: "Output expectations matched" };
}

export interface RunCaseResult {
  passed: boolean;
  summary: string;
  output: string;
  durationMs: number;
}

function runProcessCapture(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; timeoutMs: number; spawnFn?: typeof spawn }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const spawnFn = opts.spawnFn ?? spawn;
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const proc: ChildProcess = spawnFn(bin, [...args], {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      reject(new Error(`Timed out after ${opts.timeoutMs}ms running ${bin}`));
    }, opts.timeoutMs);

    proc.stdout?.on("data", (d: Buffer | string) => {
      stdout += typeof d === "string" ? d : d.toString("utf8");
    });
    proc.stderr?.on("data", (d: Buffer | string) => {
      stderr += typeof d === "string" ? d : d.toString("utf8");
    });
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Execute a single `verify.zon` test contract in EIL (emulator) mode.
 */
export async function executeEilCase(
  contract: VerifyZonContract,
  lane: string,
  opts: {
    workspaceRoot: string;
    emulatorBin: string;
    verifyBin?: string;
    elfPath?: string | null;
    spawnFn?: typeof spawn;
  }
): Promise<RunCaseResult> {
  const started = Date.now();
  const elfPath = opts.elfPath ?? resolveSuiteElfPath(contract, opts.workspaceRoot, lane);
  if (!elfPath) {
    return {
      passed: false,
      summary: `Firmware ELF not found for ${contract.suiteName} (${lane}). Build firmware first.`,
      output: "",
      durationMs: Date.now() - started,
    };
  }

  const args = buildEilEmulatorArgs(contract, lane, elfPath);
  const timeoutMs = (contract.hilTimeoutS ?? 30) * 1000;
  try {
    const res = await runProcessCapture(opts.emulatorBin, args, {
      cwd: opts.workspaceRoot,
      timeoutMs,
      spawnFn: opts.spawnFn,
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (res.code !== 0) {
      return {
        passed: false,
        summary: `ra8_emulator exited with code ${res.code ?? "null"}`,
        output: combined,
        durationMs: Date.now() - started,
      };
    }
    const evalRes = evaluateOutputExpectations(combined, contract);
    return {
      passed: evalRes.passed,
      summary: evalRes.message,
      output: combined,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      passed: false,
      summary: err instanceof Error ? err.message : String(err),
      output: "",
      durationMs: Date.now() - started,
    };
  }
}

/**
 * Execute a single `verify.zon` test contract in local HIL (`ra8_probe`) mode.
 */
export async function executeHilCase(
  contract: VerifyZonContract,
  lane: string,
  opts: {
    workspaceRoot: string;
    probeBin: string;
    serial?: string;
    speedKhz?: number;
    elfPath?: string | null;
    spawnFn?: typeof spawn;
  }
): Promise<RunCaseResult> {
  const started = Date.now();
  const elfPath = opts.elfPath ?? resolveSuiteElfPath(contract, opts.workspaceRoot, lane);
  if (!elfPath) {
    return {
      passed: false,
      summary: `Firmware ELF not found for ${contract.suiteName} (${lane}). Build firmware first.`,
      output: "",
      durationMs: Date.now() - started,
    };
  }

  const timeoutMs = Math.max(15_000, (contract.hilTimeoutS ?? 30) * 1000 + 10_000);
  try {
    if (contract.mode === "jlink_memprobe" && contract.memprobe) {
      const args = buildProbeMemprobeArgs({
        mode: "poll",
        target: lane,
        serial: opts.serial,
        speedKhz: opts.speedKhz ?? DEFAULT_PROBE_SPEED_KHZ,
        elf: elfPath,
        symbol: contract.memprobe.symbol,
        minAdvance: contract.memprobe.minAdvance,
        seconds: contract.memprobe.seconds ?? 3,
        failureSymbol: contract.memprobe.failureSymbol,
        maxFailureAdvance: contract.memprobe.maxFailureAdvance,
        json: true,
      });
      const res = await runProbeCommand(opts.probeBin, args, {
        cwd: opts.workspaceRoot,
        timeoutMs,
        spawnFn: opts.spawnFn,
      });
      const receipt = parseProbeMemprobeJson(res.stdout);
      const passed = receipt.status.toUpperCase() === "PASS";
      return {
        passed,
        summary: `${receipt.symbol} delta=${receipt.delta} (min=${receipt.min_advance}) @ 0x${receipt.addr.toString(16)}`,
        output: res.stdout,
        durationMs: Date.now() - started,
      };
    }

    const args = buildProbeRttArgs({
      target: lane,
      serial: opts.serial,
      speedKhz: opts.speedKhz ?? DEFAULT_PROBE_SPEED_KHZ,
      elf: elfPath,
      untilPattern: contract.expect,
      negativePattern: contract.expectNegative[0],
      timeoutMs: (contract.hilTimeoutS ?? 15) * 1000,
      flashBefore: true,
      json: true,
    });
    const res = await runProbeCommand(opts.probeBin, args, {
      cwd: opts.workspaceRoot,
      timeoutMs,
      spawnFn: opts.spawnFn,
    });
    const receipt = parseProbeRttJson(res.stdout);
    const evalRes = evaluateOutputExpectations(receipt.text, contract);
    const passed = receipt.status.toUpperCase() === "PASS" && evalRes.passed;
    return {
      passed,
      summary: passed
        ? `RTT PASS (${receipt.bytes_read} bytes in ${receipt.elapsed_ms}ms)`
        : evalRes.message,
      output: receipt.text || res.stdout,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      passed: false,
      summary: err instanceof Error ? err.message : String(err),
      output: "",
      durationMs: Date.now() - started,
    };
  }
}

interface TestItemMeta {
  contract: VerifyZonContract;
  lane: string;
  workspaceRoot: string;
}

/**
 * VS Code Test Explorer controller for RA8 `verify.zon` EIL & HIL verification suites.
 */
export class Ra8TestController implements vscode.Disposable {
  private readonly controller: vscode.TestController;
  private readonly itemMeta = new Map<string, TestItemMeta>();
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(private readonly spawnFn: typeof spawn = spawn) {
    this.controller = vscode.tests.createTestController("ra8Verify", "RA8 EIL / HIL (verify.zon)");
    this.controller.resolveHandler = () => {
      this.refreshTests();
    };

    const eilProfile = this.controller.createRunProfile(
      "Run EIL (Emulator)",
      vscode.TestRunProfileKind.Run,
      (req, token) => this.runHandler(req, token, "eil"),
      true
    );
    const hilProfile = this.controller.createRunProfile(
      "Run HIL (Hardware Probe)",
      vscode.TestRunProfileKind.Run,
      (req, token) => this.runHandler(req, token, "hil"),
      false
    );

    this.disposables.push(this.controller, eilProfile, hilProfile);
  }

  public refreshTests(): VerifyZonContract[] {
    this.controller.items.replace([]);
    this.itemMeta.clear();
    const all: VerifyZonContract[] = [];

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = folder.uri.fsPath;
      const suites = discoverVerifyZonSuites(root);
      for (const suite of suites) {
        all.push(suite);
        const suiteUri = vscode.Uri.file(suite.filePath);
        const suiteItem = this.controller.createTestItem(
          `suite:${suite.filePath}`,
          `${suite.suiteName} [${suite.mode}]`,
          suiteUri
        );
        for (const lane of suite.lanes) {
          const id = `case:${suite.filePath}::${lane}`;
          const laneItem = this.controller.createTestItem(id, `${suite.suiteName} (${lane})`, suiteUri);
          if (suite.expectLine !== undefined) {
            laneItem.range = new vscode.Range(suite.expectLine, 0, suite.expectLine, 80);
          }
          suiteItem.children.add(laneItem);
          this.itemMeta.set(id, { contract: suite, lane, workspaceRoot: root });
        }
        this.controller.items.add(suiteItem);
      }
    }
    return all;
  }

  private collectItems(request: vscode.TestRunRequest): vscode.TestItem[] {
    const queue: vscode.TestItem[] = [];
    const roots: vscode.TestItem[] = [];
    if (request.include && request.include.length > 0) {
      roots.push(...request.include);
    } else {
      this.controller.items.forEach((item) => roots.push(item));
    }

    const excluded = new Set((request.exclude ?? []).map((e) => e.id));
    const visit = (item: vscode.TestItem) => {
      if (excluded.has(item.id)) return;
      if (this.itemMeta.has(item.id)) {
        queue.push(item);
      } else {
        item.children.forEach((child) => visit(child));
      }
    };
    for (const r of roots) visit(r);
    return queue;
  }

  private async runHandler(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    profile: "eil" | "hil"
  ): Promise<void> {
    const run = this.controller.createTestRun(request);
    const items = this.collectItems(request);

    if (!vscode.workspace.isTrusted) {
      const msg = new vscode.TestMessage(
        "Running local RA8 EIL/HIL verification binaries requires a trusted workspace."
      );
      for (const item of items) {
        run.errored(item, msg);
      }
      run.end();
      return;
    }

    const cfg = vscode.workspace.getConfiguration("ra8");
    const emulatorBin = expandHomePath(cfg.get<string>("emulatorPath", "ra8_emulator"));
    const probeBin = expandHomePath(cfg.get<string>("probePath", DEFAULT_PROBE_BIN));
    const speedKhz = cfg.get<number>("probeSpeedKhz", DEFAULT_PROBE_SPEED_KHZ);

    for (const item of items) {
      if (token.isCancellationRequested) {
        run.skipped(item);
        continue;
      }
      const meta = this.itemMeta.get(item.id);
      if (!meta) continue;
      run.started(item);

      const res =
        profile === "eil"
          ? await executeEilCase(meta.contract, meta.lane, {
              workspaceRoot: meta.workspaceRoot,
              emulatorBin,
              spawnFn: this.spawnFn,
            })
          : await executeHilCase(meta.contract, meta.lane, {
              workspaceRoot: meta.workspaceRoot,
              probeBin,
              speedKhz,
              spawnFn: this.spawnFn,
            });

      if (res.output) {
        run.appendOutput(res.output.replace(/\r?\n/g, "\r\n") + "\r\n", undefined, item);
      }
      if (res.passed) {
        run.passed(item, res.durationMs);
      } else {
        const msg = new vscode.TestMessage(res.summary);
        if (item.uri && item.range) {
          msg.location = new vscode.Location(item.uri, item.range);
        }
        run.failed(item, msg, res.durationMs);
      }
    }

    run.end();
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
