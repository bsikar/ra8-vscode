import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "..", "dist");

function loadSvdModule(vscodeMock) {
  const origLoad = Module._load;
  for (const modName of ["svd-view.js", "probe-cli.js"]) {
    delete Module._cache[path.join(distDir, modName)];
  }
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.call(this, request, parent, isMain);
  };
  const mod = Module._load(path.join(distDir, "svd-view.js"), null, false);
  return {
    mod,
    restore: () => {
      Module._load = origLoad;
      for (const modName of ["svd-view.js", "probe-cli.js"]) {
        delete Module._cache[path.join(distDir, modName)];
      }
    },
  };
}

const SAMPLE_SVD = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>R7KA8D2</name>
  <description>Renesas RA8D2</description>
  <size>32</size>
  <peripherals>
    <!-- Comment to strip -->
    <peripheral>
      <name>SCI0</name>
      <description>Serial Communications Interface 0</description>
      <baseAddress>0x40358000</baseAddress>
      <registers>
        <register>
          <name>CCR0</name>
          <description>Common Control Register 0</description>
          <addressOffset>0x08</addressOffset>
          <size>32</size>
          <access>read-write</access>
          <fields>
            <field>
              <name>RE</name>
              <bitRange>[0:0]</bitRange>
              <enumeratedValues>
                <enumeratedValue><name>DISABLED</name><value>0</value></enumeratedValue>
                <enumeratedValue><name>ENABLED</name><value>1</value></enumeratedValue>
              </enumeratedValues>
            </field>
            <field>
              <name>TE</name>
              <bitOffset>4</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
            <field>
              <name>MODE</name>
              <lsb>8</lsb>
              <msb>10</msb>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral>
    <peripheral derivedFrom="SCI0">
      <name>SCI1</name>
      <baseAddress>0x40358100</baseAddress>
    </peripheral>
  </peripherals>
</device>`;

test("RA8EMU-1770: parseSvdXml parses peripherals, derivedFrom inheritance, and bitfield formats", () => {
  const { mod, restore } = loadSvdModule({});
  try {
    const dev = mod.parseSvdXml(SAMPLE_SVD);
    assert.equal(dev.name, "R7KA8D2");
    assert.equal(dev.peripherals.length, 2);
    const sci0 = dev.peripherals.find((p) => p.name === "SCI0");
    const sci1 = dev.peripherals.find((p) => p.name === "SCI1");
    assert.ok(sci0 && sci1);
    assert.equal(sci0.baseAddress, 0x40358000);
    assert.equal(sci1.baseAddress, 0x40358100);
    assert.equal(sci1.registers.length, 1);
    assert.equal(sci1.registers[0].name, "CCR0");
    assert.deepEqual(
      sci0.registers[0].fields.map((f) => [f.name, f.bitOffset, f.bitWidth]),
      [
        ["RE", 0, 1],
        ["TE", 4, 1],
        ["MODE", 8, 3],
      ]
    );
    assert.equal(sci0.registers[0].fields[0].enumeratedValues?.[1].name, "ENABLED");

    // Bitfield math & user input parsing
    assert.equal(mod.extractBitfield(0x0000_0511, 8, 3), 5);
    assert.equal(mod.insertBitfield(0x0000_0511, 8, 3, 2), 0x0000_0211);
    assert.equal(mod.formatRegisterValue(0x411fd231, 32), "0x411FD231");
    assert.equal(mod.parseUserRegisterInput("0x1A"), 0x1a);
    assert.equal(mod.parseUserRegisterInput("0b1010"), 10);
    assert.equal(mod.parseUserRegisterInput("42"), 42);
    assert.throws(() => mod.parseUserRegisterInput("not-a-num"), /Invalid register value/);

    // Built-in RA8 SVD contains SCB, SYSC, PORT0
    assert.ok(mod.BUILTIN_RA8_SVD.peripherals.some((p) => p.name === "SCB"));
    assert.ok(mod.BUILTIN_RA8_SVD.peripherals.some((p) => p.name === "SYSC"));
  } finally {
    restore();
  }
});

test("RA8EMU-1770: Ra8PeripheralsTreeDataProvider tracks changed registers and writes bitfields", async () => {
  const warnings = [];
  const vscodeMock = {
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_k, d) => d }) },
    window: {
      showWarningMessage: (m) => warnings.push(m),
      showErrorMessage: () => {},
      showInformationMessage: () => {},
    },
    l10n: { t: (msg, ...args) => msg.replace(/\{(\d+)\}/g, (_m, i) => args[Number(i)] ?? "") },
    TreeItem: class {
      constructor(label, state) {
        this.label = label;
        this.collapsibleState = state;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
  };

  const { mod, restore } = loadSvdModule(vscodeMock);
  try {
    const mem = new Map([[0x40358008, 0x0000_0011]]);
    const backend = {
      readU32: async (addr) => mem.get(addr) ?? 0,
      writeU32: async (addr, val) => {
        mem.set(addr, val >>> 0);
        return true;
      },
    };

    const provider = new mod.Ra8PeripheralsTreeDataProvider(backend);
    provider.loadSvdXml(SAMPLE_SVD);

    const periphs = await provider.getChildren();
    assert.equal(periphs.length, 2);
    const regs = await provider.getChildren(periphs[0]);
    assert.equal(regs.length, 1);
    assert.equal(provider.getCachedValue(0x40358008), 0x0000_0011);
    assert.equal(provider.isChanged(0x40358008), false);

    const fields = await provider.getChildren(regs[0]);
    const reItem = provider.getTreeItem(fields[0]);
    assert.match(reItem.description, /0x1 \(ENABLED\) \[0\]/);

    // Write bitfield MODE [10:8] = 3 -> 0x0000_0311, should mark register changed
    const wrote = await provider.writeNodeValue(fields[2], "3");
    assert.equal(wrote, true);
    assert.equal(mem.get(0x40358008), 0x0000_0311);
    assert.equal(provider.isChanged(0x40358008), true);
    assert.match(provider.getTreeItem(regs[0]).description, /\*/);

    // Read-only register rejects writes cleanly
    const roNode = {
      kind: "register",
      peripheral: periphs[0].peripheral,
      register: { ...regs[0].register, access: "read-only" },
      addr: regs[0].addr,
    };
    assert.equal(await provider.writeNodeValue(roNode, "0x0"), false);
    assert.ok(warnings.some((w) => w.includes("read-only")));

    provider.dispose();
  } finally {
    restore();
  }
});

test("RA8EMU-1770: createActiveMemoryBackend routes read/write through active DAP session", async () => {
  const requests = [];
  const vscodeMock = {
    debug: {
      activeDebugSession: {
        type: "ra8-probe",
        customRequest: async (cmd, args) => {
          requests.push({ cmd, args });
          if (cmd === "readMemory") {
            const buf = Buffer.alloc(4);
            buf.writeUInt32LE(0x411fd231, 0);
            return { data: buf.toString("base64") };
          }
          return {};
        },
      },
    },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_k, d) => d }) },
  };
  const { mod, restore } = loadSvdModule(vscodeMock);
  try {
    const backend = mod.createActiveMemoryBackend();
    assert.equal(await backend.readU32(0xe000ed00), 0x411fd231);
    assert.equal(await backend.writeU32(0x4001ea90, 0x12345678), true);
    assert.equal(requests[0].cmd, "readMemory");
    assert.equal(requests[1].cmd, "writeMemory");
    assert.equal(
      Buffer.from(requests[1].args.data, "base64").readUInt32LE(0),
      0x12345678
    );
  } finally {
    restore();
  }
});
