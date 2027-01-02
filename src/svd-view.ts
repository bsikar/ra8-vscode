import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { expandHomePath } from "./dap-launch";
import {
  DEFAULT_PROBE_BIN,
  buildProbeMemprobeArgs,
  parseProbeMem32Json,
  runProbeCommand,
} from "./probe-cli";

export interface SvdEnumeratedValue {
  name: string;
  value: number;
  description?: string;
}

export interface SvdField {
  name: string;
  description?: string;
  bitOffset: number;
  bitWidth: number;
  access?: string;
  enumeratedValues?: SvdEnumeratedValue[];
}

export interface SvdRegister {
  name: string;
  description?: string;
  addressOffset: number;
  size: number;
  access?: string;
  resetValue?: number;
  fields: SvdField[];
}

export interface SvdPeripheral {
  name: string;
  description?: string;
  baseAddress: number;
  registers: SvdRegister[];
}

export interface SvdDevice {
  name: string;
  description?: string;
  peripherals: SvdPeripheral[];
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function parseSvdNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim().replace(/_/g, "");
  if (!s) return undefined;
  if (/^0x[0-9a-fA-F]+$/.test(s)) return Number.parseInt(s.slice(2), 16) >>> 0;
  if (/^0b[01]+$/.test(s)) return Number.parseInt(s.slice(2), 2) >>> 0;
  if (/^#[01]+$/.test(s)) return Number.parseInt(s.slice(1), 2) >>> 0;
  if (/^\d+$/.test(s)) return Number.parseInt(s, 10) >>> 0;
  return undefined;
}

function extractTagText(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]!) : undefined;
}

function extractAllBlocks(xml: string, tag: string): Array<{ attrs: string; body: string }> {
  const out: Array<{ attrs: string; body: string }> = [];
  const re = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push({ attrs: m[1] ?? "", body: m[2] ?? "" });
  }
  return out;
}

function extractAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i");
  const m = re.exec(attrs);
  return m ? decodeXmlEntities(m[1]!) : undefined;
}

function parseFieldBlock(body: string): SvdField | null {
  const name = extractTagText(body, "name");
  if (!name) return null;
  let bitOffset = parseSvdNumber(extractTagText(body, "bitOffset"));
  let bitWidth = parseSvdNumber(extractTagText(body, "bitWidth"));

  const bitRange = extractTagText(body, "bitRange");
  if (bitRange) {
    const m = /^\[(\d+):(\d+)\]$/.exec(bitRange.trim());
    if (m) {
      const msb = Number.parseInt(m[1]!, 10);
      const lsb = Number.parseInt(m[2]!, 10);
      bitOffset = lsb;
      bitWidth = msb - lsb + 1;
    }
  } else if (bitOffset === undefined || bitWidth === undefined) {
    const lsb = parseSvdNumber(extractTagText(body, "lsb"));
    const msb = parseSvdNumber(extractTagText(body, "msb"));
    if (lsb !== undefined && msb !== undefined && msb >= lsb) {
      bitOffset = lsb;
      bitWidth = msb - lsb + 1;
    }
  }

  if (bitOffset === undefined || bitWidth === undefined || bitWidth <= 0) {
    return null;
  }

  const enumeratedValues: SvdEnumeratedValue[] = [];
  for (const ev of extractAllBlocks(body, "enumeratedValue")) {
    const evName = extractTagText(ev.body, "name");
    const evVal = parseSvdNumber(extractTagText(ev.body, "value"));
    if (evName && evVal !== undefined) {
      enumeratedValues.push({
        name: evName,
        value: evVal,
        description: extractTagText(ev.body, "description"),
      });
    }
  }

  return {
    name,
    description: extractTagText(body, "description"),
    bitOffset,
    bitWidth,
    access: extractTagText(body, "access"),
    enumeratedValues: enumeratedValues.length > 0 ? enumeratedValues : undefined,
  };
}

function parseRegisterBlock(body: string, defaultSize: number): SvdRegister | null {
  const name = extractTagText(body, "name");
  const addressOffset = parseSvdNumber(extractTagText(body, "addressOffset"));
  if (!name || addressOffset === undefined) return null;

  const size = parseSvdNumber(extractTagText(body, "size")) ?? defaultSize;
  const resetValue = parseSvdNumber(extractTagText(body, "resetValue"));
  const fields: SvdField[] = [];
  for (const fb of extractAllBlocks(body, "field")) {
    const f = parseFieldBlock(fb.body);
    if (f) fields.push(f);
  }
  fields.sort((a, b) => a.bitOffset - b.bitOffset);

  return {
    name,
    description: extractTagText(body, "description"),
    addressOffset,
    size,
    access: extractTagText(body, "access"),
    resetValue,
    fields,
  };
}

/**
 * Zero-dependency CMSIS-SVD XML parser with `derivedFrom` peripheral inheritance.
 */
export function parseSvdXml(xml: string): SvdDevice {
  const stripped = xml.replace(/<!--[\s\S]*?-->/g, "");
  const deviceName = extractTagText(stripped, "name") ?? "RA8";
  const deviceDesc = extractTagText(stripped, "description");
  const defaultSize = parseSvdNumber(extractTagText(stripped, "size")) ?? 32;

  const peripheralsBlock = extractTagText(stripped, "peripherals") ?? stripped;
  const parsedMap = new Map<string, SvdPeripheral>();
  const pendingDerived: Array<{
    name: string;
    description?: string;
    baseAddress: number;
    derivedFrom: string;
    ownRegisters: SvdRegister[];
  }> = [];

  for (const pb of extractAllBlocks(peripheralsBlock, "peripheral")) {
    const derivedFrom = extractAttr(pb.attrs, "derivedFrom");
    const name = extractTagText(pb.body, "name");
    const baseAddress = parseSvdNumber(extractTagText(pb.body, "baseAddress"));
    if (!name || baseAddress === undefined) continue;

    const regsBlock = extractTagText(pb.body, "registers") ?? "";
    const registers: SvdRegister[] = [];
    for (const rb of extractAllBlocks(regsBlock, "register")) {
      const reg = parseRegisterBlock(rb.body, defaultSize);
      if (reg) registers.push(reg);
    }
    registers.sort((a, b) => a.addressOffset - b.addressOffset);

    if (derivedFrom) {
      pendingDerived.push({
        name,
        description: extractTagText(pb.body, "description"),
        baseAddress,
        derivedFrom,
        ownRegisters: registers,
      });
    } else {
      parsedMap.set(name, {
        name,
        description: extractTagText(pb.body, "description"),
        baseAddress,
        registers,
      });
    }
  }

  for (const item of pendingDerived) {
    const parent = parsedMap.get(item.derivedFrom);
    const mergedRegs =
      item.ownRegisters.length > 0
        ? item.ownRegisters
        : parent
          ? parent.registers.map((r) => ({ ...r, fields: r.fields.map((f) => ({ ...f })) }))
          : [];
    parsedMap.set(item.name, {
      name: item.name,
      description: item.description ?? parent?.description,
      baseAddress: item.baseAddress,
      registers: mergedRegs,
    });
  }

  const peripherals = Array.from(parsedMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  return { name: deviceName, description: deviceDesc, peripherals };
}

export function extractBitfield(regValue: number, bitOffset: number, bitWidth: number): number {
  if (bitWidth <= 0 || bitOffset < 0 || bitOffset >= 32) return 0;
  if (bitWidth >= 32) return regValue >>> 0;
  const mask = ((1 << bitWidth) - 1) >>> 0;
  return ((regValue >>> bitOffset) & mask) >>> 0;
}

export function insertBitfield(
  regValue: number,
  bitOffset: number,
  bitWidth: number,
  fieldValue: number
): number {
  if (bitWidth <= 0 || bitOffset < 0 || bitOffset >= 32) return regValue >>> 0;
  if (bitWidth >= 32) return fieldValue >>> 0;
  const mask = (((1 << bitWidth) - 1) << bitOffset) >>> 0;
  return (((regValue >>> 0) & ~mask) | (((fieldValue >>> 0) << bitOffset) & mask)) >>> 0;
}

export function formatRegisterValue(value: number, sizeBits = 32): string {
  const digits = Math.max(2, Math.ceil(sizeBits / 4));
  return `0x${(value >>> 0).toString(16).toUpperCase().padStart(digits, "0")}`;
}

export function parseUserRegisterInput(raw: string): number {
  const trimmed = raw.trim().replace(/_/g, "");
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 16) >>> 0;
  }
  if (/^0b[01]+$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 2) >>> 0;
  }
  if (/^\d+$/.test(trimmed)) {
    const val = Number.parseInt(trimmed, 10);
    if (val >= 0 && val <= 0xffff_ffff) return val >>> 0;
  }
  throw new Error(`Invalid register value "${raw}" (expected hex 0x..., binary 0b..., or u32 decimal)`);
}

/**
 * Built-in RA8/RA4 CoreSight & key system peripheral definitions derived from
 * `ra8-target-model` so the Peripherals view works out of the box without an external `.svd`.
 */
export const BUILTIN_RA8_SVD: SvdDevice = {
  name: "RA8 (Built-in Core & System)",
  description: "Built-in Arm Cortex-M85/M33 SCB, CoreSight Debug, SYSC, MRMS, and PORT registers",
  peripherals: [
    {
      name: "SCB",
      description: "System Control Block (Armv8.1-M / Cortex-M85 / Cortex-M33)",
      baseAddress: 0xe000_ed00,
      registers: [
        {
          name: "CPUID",
          description: "CPUID Base Register",
          addressOffset: 0x00,
          size: 32,
          access: "read-only",
          fields: [
            { name: "REVISION", bitOffset: 0, bitWidth: 4 },
            { name: "PARTNO", bitOffset: 4, bitWidth: 12 },
            { name: "ARCHITECTURE", bitOffset: 16, bitWidth: 4 },
            { name: "VARIANT", bitOffset: 20, bitWidth: 4 },
            { name: "IMPLEMENTER", bitOffset: 24, bitWidth: 8 },
          ],
        },
        {
          name: "ICSR",
          description: "Interrupt Control and State Register",
          addressOffset: 0x04,
          size: 32,
          access: "read-write",
          fields: [
            { name: "VECTACTIVE", bitOffset: 0, bitWidth: 9 },
            { name: "VECTPENDING", bitOffset: 12, bitWidth: 9 },
            { name: "PENDSTSET", bitOffset: 26, bitWidth: 1 },
            { name: "PENDSVSET", bitOffset: 28, bitWidth: 1 },
          ],
        },
        {
          name: "VTOR",
          description: "Vector Table Offset Register",
          addressOffset: 0x08,
          size: 32,
          access: "read-write",
          fields: [{ name: "TBLOFF", bitOffset: 7, bitWidth: 25 }],
        },
        {
          name: "AIRCR",
          description: "Application Interrupt and Reset Control Register",
          addressOffset: 0x0c,
          size: 32,
          access: "read-write",
          fields: [
            { name: "SYSRESETREQ", bitOffset: 2, bitWidth: 1 },
            { name: "PRIGROUP", bitOffset: 8, bitWidth: 3 },
            { name: "VECTKEY", bitOffset: 16, bitWidth: 16 },
          ],
        },
        {
          name: "SHCSR",
          description: "System Handler Control and State Register",
          addressOffset: 0x24,
          size: 32,
          access: "read-write",
          fields: [
            { name: "MEMFAULTENA", bitOffset: 16, bitWidth: 1 },
            { name: "BUSFAULTENA", bitOffset: 17, bitWidth: 1 },
            { name: "USGFAULTENA", bitOffset: 18, bitWidth: 1 },
            { name: "SECUREFAULTENA", bitOffset: 19, bitWidth: 1 },
          ],
        },
        {
          name: "CFSR",
          description: "Configurable Fault Status Register (MMFSR/BFSR/UFSR)",
          addressOffset: 0x28,
          size: 32,
          access: "read-write",
          fields: [
            { name: "IACCVIOL", bitOffset: 0, bitWidth: 1 },
            { name: "DACCVIOL", bitOffset: 1, bitWidth: 1 },
            { name: "MMARVALID", bitOffset: 7, bitWidth: 1 },
            { name: "IBUSERR", bitOffset: 8, bitWidth: 1 },
            { name: "PRECISERR", bitOffset: 9, bitWidth: 1 },
            { name: "IMPRECISERR", bitOffset: 10, bitWidth: 1 },
            { name: "BFARVALID", bitOffset: 15, bitWidth: 1 },
            { name: "UNDEFINSTR", bitOffset: 16, bitWidth: 1 },
            { name: "INVSTATE", bitOffset: 17, bitWidth: 1 },
            { name: "INVPC", bitOffset: 18, bitWidth: 1 },
            { name: "NOCP", bitOffset: 19, bitWidth: 1 },
            { name: "STKOF", bitOffset: 20, bitWidth: 1 },
            { name: "UNALIGNED", bitOffset: 24, bitWidth: 1 },
            { name: "DIVBYZERO", bitOffset: 25, bitWidth: 1 },
          ],
        },
        {
          name: "HFSR",
          description: "HardFault Status Register",
          addressOffset: 0x2c,
          size: 32,
          access: "read-write",
          fields: [
            { name: "VECTTBL", bitOffset: 1, bitWidth: 1 },
            { name: "FORCED", bitOffset: 30, bitWidth: 1 },
            { name: "DEBUGEVT", bitOffset: 31, bitWidth: 1 },
          ],
        },
        {
          name: "MMFAR",
          description: "MemManage Fault Address Register",
          addressOffset: 0x34,
          size: 32,
          access: "read-write",
          fields: [{ name: "ADDRESS", bitOffset: 0, bitWidth: 32 }],
        },
        {
          name: "BFAR",
          description: "BusFault Address Register",
          addressOffset: 0x38,
          size: 32,
          access: "read-write",
          fields: [{ name: "ADDRESS", bitOffset: 0, bitWidth: 32 }],
        },
      ],
    },
    {
      name: "SYSC",
      description: "RA8 System Control (Protect & Low Power)",
      baseAddress: 0x4001_e000,
      registers: [
        {
          name: "PRCR",
          description: "Protect Register",
          addressOffset: 0x03fe,
          size: 16,
          access: "read-write",
          fields: [
            { name: "PRC0", bitOffset: 0, bitWidth: 1 },
            { name: "PRC1", bitOffset: 1, bitWidth: 1 },
            { name: "PRC3", bitOffset: 3, bitWidth: 1 },
            { name: "PRKEY", bitOffset: 8, bitWidth: 8 },
          ],
        },
        {
          name: "LPSCR",
          description: "Low Power State Control Register",
          addressOffset: 0x0a90,
          size: 8,
          access: "read-write",
          fields: [{ name: "LPMD", bitOffset: 0, bitWidth: 3 }],
        },
      ],
    },
    {
      name: "PORT0",
      description: "RA8 I/O Port 0 Control",
      baseAddress: 0x4040_0000,
      registers: [
        {
          name: "PCNTR1",
          description: "Port Control Register 1 (PDR / PODR)",
          addressOffset: 0x00,
          size: 32,
          access: "read-write",
          fields: [
            { name: "PDR", bitOffset: 0, bitWidth: 16 },
            { name: "PODR", bitOffset: 16, bitWidth: 16 },
          ],
        },
        {
          name: "PCNTR2",
          description: "Port Control Register 2 (PIDR / EIDR)",
          addressOffset: 0x04,
          size: 32,
          access: "read-only",
          fields: [
            { name: "PIDR", bitOffset: 0, bitWidth: 16 },
            { name: "EIDR", bitOffset: 16, bitWidth: 16 },
          ],
        },
      ],
    },
  ],
};

export interface MemoryReaderWriter {
  readU32(addr: number): Promise<number | null>;
  writeU32(addr: number, value: number): Promise<boolean>;
}

/**
 * Create a memory backend that prefers the active DAP (`ra8` or `ra8-probe`) debug
 * session via standard DAP `readMemory`/`writeMemory`, falling back to `ra8_probe memprobe`.
 */
export function createActiveMemoryBackend(opts?: {
  getProbeTarget?: () => string | undefined;
}): MemoryReaderWriter {
  return {
    async readU32(addr: number): Promise<number | null> {
      const session = vscode.debug.activeDebugSession;
      if (session && (session.type === "ra8" || session.type === "ra8-probe")) {
        try {
          const resp = (await session.customRequest("readMemory", {
            memoryReference: formatRegisterValue(addr, 32),
            offset: 0,
            count: 4,
          })) as { data?: string } | undefined;
          if (resp && typeof resp.data === "string") {
            const buf = Buffer.from(resp.data, "base64");
            if (buf.length >= 4) return buf.readUInt32LE(0) >>> 0;
          }
        } catch {
          return null;
        }
      }

      if (!vscode.workspace.isTrusted) return null;
      const cfg = vscode.workspace.getConfiguration("ra8");
      const probeBin = expandHomePath(cfg.get<string>("probePath", DEFAULT_PROBE_BIN));
      const target = opts?.getProbeTarget?.() ?? (cfg.get<string>("probeTarget", "") || undefined);
      try {
        const args = buildProbeMemprobeArgs({
          mode: "read32",
          addr,
          words: 1,
          target,
          json: true,
        });
        const res = await runProbeCommand(probeBin, args, { timeoutMs: 5000 });
        const receipt = parseProbeMem32Json(res.stdout);
        return receipt.words[0] ?? null;
      } catch {
        return null;
      }
    },

    async writeU32(addr: number, value: number): Promise<boolean> {
      const session = vscode.debug.activeDebugSession;
      if (session && (session.type === "ra8" || session.type === "ra8-probe")) {
        try {
          const buf = Buffer.alloc(4);
          buf.writeUInt32LE(value >>> 0, 0);
          await session.customRequest("writeMemory", {
            memoryReference: formatRegisterValue(addr, 32),
            offset: 0,
            data: buf.toString("base64"),
          });
          return true;
        } catch {
          return false;
        }
      }

      if (!vscode.workspace.isTrusted) return false;
      const cfg = vscode.workspace.getConfiguration("ra8");
      const probeBin = expandHomePath(cfg.get<string>("probePath", DEFAULT_PROBE_BIN));
      const target = opts?.getProbeTarget?.() ?? (cfg.get<string>("probeTarget", "") || undefined);
      try {
        const args = buildProbeMemprobeArgs({
          mode: "write32",
          addr,
          value,
          target,
          json: true,
        });
        await runProbeCommand(probeBin, args, { timeoutMs: 5000 });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type PeripheralTreeNode =
  | { kind: "peripheral"; peripheral: SvdPeripheral }
  | { kind: "register"; peripheral: SvdPeripheral; register: SvdRegister; addr: number }
  | {
      kind: "field";
      peripheral: SvdPeripheral;
      register: SvdRegister;
      field: SvdField;
      addr: number;
    };

function createSimpleEmitter<T>(): {
  readonly event: vscode.Event<T>;
  fire(data: T): void;
  dispose(): void;
} {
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

export class Ra8PeripheralsTreeDataProvider
  implements vscode.TreeDataProvider<PeripheralTreeNode>
{
  private readonly changeEmitter = createSimpleEmitter<PeripheralTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  private device: SvdDevice = BUILTIN_RA8_SVD;
  private readonly currentValues = new Map<number, number>();
  private readonly previousValues = new Map<number, number>();
  private readonly changedAddresses = new Set<number>();
  private readonly memory: MemoryReaderWriter;

  public constructor(memory?: MemoryReaderWriter) {
    this.memory = memory ?? createActiveMemoryBackend();
  }

  public getDevice(): SvdDevice {
    return this.device;
  }

  public loadSvdXml(xml: string): SvdDevice {
    this.device = parseSvdXml(xml);
    this.currentValues.clear();
    this.previousValues.clear();
    this.changedAddresses.clear();
    this.changeEmitter.fire(undefined);
    return this.device;
  }

  public loadSvdFile(filePath: string): SvdDevice {
    const xml = fs.readFileSync(expandHomePath(filePath), "utf8");
    return this.loadSvdXml(xml);
  }

  public async promptAndLoadSvd(): Promise<SvdDevice | undefined> {
    if (typeof vscode.window.showOpenDialog !== "function") return undefined;
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { "CMSIS-SVD": ["svd", "xml"] },
      openLabel: vscode.l10n.t("Load SVD"),
    });
    const picked = uris?.[0]?.fsPath;
    if (!picked) return undefined;
    try {
      const dev = this.loadSvdFile(picked);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          "Loaded SVD {0} ({1} peripherals)",
          dev.name,
          String(dev.peripherals.length)
        )
      );
      return dev;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`RA8 SVD: ${msg}`);
      return undefined;
    }
  }

  public async refreshRegister(addr: number): Promise<number | null> {
    const val = await this.memory.readU32(addr);
    if (val === null) return null;
    const prev = this.currentValues.get(addr);
    if (prev !== undefined) {
      this.previousValues.set(addr, prev);
      if (prev !== val) {
        this.changedAddresses.add(addr);
      } else {
        this.changedAddresses.delete(addr);
      }
    }
    this.currentValues.set(addr, val);
    return val;
  }

  public async refreshAllLoaded(): Promise<void> {
    const addrs = Array.from(this.currentValues.keys());
    for (const addr of addrs) {
      await this.refreshRegister(addr);
    }
    this.changeEmitter.fire(undefined);
  }

  public async writeNodeValue(node: PeripheralTreeNode, rawInput?: string): Promise<boolean> {
    if (node.kind === "peripheral") return false;
    if (node.register.access === "read-only") {
      void vscode.window.showWarningMessage(
        vscode.l10n.t("Register {0} is read-only.", node.register.name)
      );
      return false;
    }

    const current = this.currentValues.get(node.addr) ?? 0;
    const prompt =
      node.kind === "field"
        ? vscode.l10n.t(
            "Enter new value for {0}.{1}.{2} (bits [{3}:{4}])",
            node.peripheral.name,
            node.register.name,
            node.field.name,
            String(node.field.bitOffset + node.field.bitWidth - 1),
            String(node.field.bitOffset)
          )
        : vscode.l10n.t(
            "Enter new 32-bit value for {0}.{1} ({2})",
            node.peripheral.name,
            node.register.name,
            formatRegisterValue(node.addr, 32)
          );

    const input =
      rawInput ??
      (await vscode.window.showInputBox({
        prompt,
        value:
          node.kind === "field"
            ? `0x${extractBitfield(current, node.field.bitOffset, node.field.bitWidth).toString(16)}`
            : formatRegisterValue(current, node.register.size),
      }));
    if (input === undefined) return false;

    const parsed = parseUserRegisterInput(input);
    const nextRegVal =
      node.kind === "field"
        ? insertBitfield(current, node.field.bitOffset, node.field.bitWidth, parsed)
        : parsed;

    const ok = await this.memory.writeU32(node.addr, nextRegVal);
    if (!ok) {
      void vscode.window.showErrorMessage(
        vscode.l10n.t(
          "Failed to write {0} to {1}.{2}. Ensure target is halted or probe is connected.",
          formatRegisterValue(nextRegVal, node.register.size),
          node.peripheral.name,
          node.register.name
        )
      );
      return false;
    }
    await this.refreshRegister(node.addr);
    this.changeEmitter.fire(undefined);
    return true;
  }

  public isChanged(addr: number): boolean {
    return this.changedAddresses.has(addr);
  }

  public getCachedValue(addr: number): number | undefined {
    return this.currentValues.get(addr);
  }

  public getTreeItem(node: PeripheralTreeNode): vscode.TreeItem {
    if (node.kind === "peripheral") {
      const item = new vscode.TreeItem(
        node.peripheral.name,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.description = formatRegisterValue(node.peripheral.baseAddress, 32);
      item.tooltip = node.peripheral.description ?? node.peripheral.name;
      item.contextValue = "ra8Peripheral";
      item.iconPath = new vscode.ThemeIcon("circuit-board");
      return item;
    }

    if (node.kind === "register") {
      const val = this.currentValues.get(node.addr);
      const changed = this.changedAddresses.has(node.addr);
      const hasFields = node.register.fields.length > 0;
      const item = new vscode.TreeItem(
        node.register.name,
        hasFields
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None
      );
      const valStr = val !== undefined ? formatRegisterValue(val, node.register.size) : "—";
      item.description = `${valStr}${changed ? " *" : ""}  (${formatRegisterValue(node.addr, 32)})`;
      item.tooltip = `${node.peripheral.name}.${node.register.name} @ ${formatRegisterValue(node.addr, 32)}${
        node.register.description ? `\n${node.register.description}` : ""
      }`;
      item.contextValue = node.register.access === "read-only" ? "ra8RegisterRo" : "ra8RegisterRw";
      item.iconPath = new vscode.ThemeIcon(changed ? "diff-modified" : "symbol-field");
      return item;
    }

    const val = this.currentValues.get(node.addr);
    const fieldVal =
      val !== undefined
        ? extractBitfield(val, node.field.bitOffset, node.field.bitWidth)
        : undefined;
    const msb = node.field.bitOffset + node.field.bitWidth - 1;
    const rangeStr = node.field.bitWidth === 1 ? `[${msb}]` : `[${msb}:${node.field.bitOffset}]`;
    const enumMatch =
      fieldVal !== undefined
        ? node.field.enumeratedValues?.find((e) => e.value === fieldVal)
        : undefined;

    const item = new vscode.TreeItem(node.field.name, vscode.TreeItemCollapsibleState.None);
    item.description =
      fieldVal !== undefined
        ? `0x${fieldVal.toString(16).toUpperCase()}${enumMatch ? ` (${enumMatch.name})` : ""} ${rangeStr}`
        : `— ${rangeStr}`;
    item.tooltip = `${node.field.name} ${rangeStr}${
      node.field.description ? `\n${node.field.description}` : ""
    }`;
    item.contextValue = node.register.access === "read-only" ? "ra8FieldRo" : "ra8FieldRw";
    item.iconPath = new vscode.ThemeIcon("symbol-enum-member");
    return item;
  }

  public async getChildren(node?: PeripheralTreeNode): Promise<PeripheralTreeNode[]> {
    if (!node) {
      return this.device.peripherals.map((peripheral) => ({ kind: "peripheral", peripheral }));
    }
    if (node.kind === "peripheral") {
      const nodes: PeripheralTreeNode[] = [];
      for (const register of node.peripheral.registers) {
        const addr = (node.peripheral.baseAddress + register.addressOffset) >>> 0;
        await this.refreshRegister(addr);
        nodes.push({ kind: "register", peripheral: node.peripheral, register, addr });
      }
      return nodes;
    }
    if (node.kind === "register") {
      if (!this.currentValues.has(node.addr)) {
        await this.refreshRegister(node.addr);
      }
      return node.register.fields.map((field) => ({
        kind: "field",
        peripheral: node.peripheral,
        register: node.register,
        field,
        addr: node.addr,
      }));
    }
    return [];
  }

  public tryAutoLoadWorkspaceSvd(): void {
    const cfg = vscode.workspace.getConfiguration("ra8");
    const configured = cfg.get<string>("svdPath", "").trim();
    if (configured && vscode.workspace.isTrusted) {
      try {
        this.loadSvdFile(configured);
        return;
      } catch {
        // Ignore unreadable configured SVD; keep builtin fallback.
      }
    }
    const folderPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folderPath) return;
    try {
      const entries = fs.readdirSync(folderPath);
      const svd = entries.find((name) => name.toLowerCase().endsWith(".svd"));
      if (svd) {
        this.loadSvdFile(path.join(folderPath, svd));
      }
    } catch {
      // Keep builtin fallback.
    }
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}
