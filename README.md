# ra8-vscode

[![CI](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Lean VS Code companion extension for [bsikar/ra8-emulator](https://github.com/bsikar/ra8-emulator) and [bsikar/ra8-probe](https://github.com/bsikar/ra8-probe) (zero runtime dependencies; requires VS Code `>= 1.101.0` and Node.js `>= 22`). Adds Cortex-M85/M55/M33 DAP debugging (Zig, C/C++, Assembly, Rust), a live display/board panel, target UART console, Web Workbench launcher, and native SWD hardware probe discovery, flashing, and GDB RSP server control.

![RA8 Emulator VS Code demo](docs/demo.webp)

*GLCDC Peripheral Inspector, interrupt-driven SCI8 UART echo with time-travel `seek`, and Cortex-M85 DAP debugging. [Download 1080p MP4](docs/demo.mp4).*

## Quick Start

1. Install `ra8_emulator` from [bsikar/ra8-emulator](https://github.com/bsikar/ra8-emulator).
2. Press `F5` to auto-discover `zig-out/bin/*.elf` or `build/*.elf`, or add a `.vscode/launch.json` entry (`type: "ra8"`):

```json
{
  "type": "ra8", "request": "launch", "name": "RA8 Emulator: Launch ELF",
  "program": "${workspaceFolder}/zig-out/bin/app.elf", "part": "ra8d2", "stopOnEntry": true
}
```

   Launch also accepts `history`, `cpu1`, `boardProfile`, `cwd`, `port`, and `emulatorPath`; `attach` accepts `host`, `port` (default `4711`), and `stopOnEntry`.
3. For the Live Board Panel or Target UART Console, start `ra8_emulator serve --listen tcp:127.0.0.1:4567 app.elf` (add `--history off` or `--history DIR` for time-travel `seek`).
4. For the browser Web Workbench, start `ra8_emulator --web app.elf` and run **RA8: Open Web Workbench**.

Local launches and non-loopback hosts require a trusted workspace; non-loopback or authenticated RPC servers prompt for a bearer token (held in memory only).

### Hardware Flashing & Debugging (`ra8_probe`)

1. Install `ra8_probe` (`>= v0.1.0`) from [bsikar/ra8-probe](https://github.com/bsikar/ra8-probe) (native CMSIS-DAP v2/v1 and J-Link OB SWD support with Option-Setting/OTP safety fencing).
2. Run **RA8: List Hardware Probes** (`ra8_probe list --json`) to inspect connected probes and serial numbers.
3. Run **RA8: Flash Firmware to Hardware** to run `ra8_probe flash <elf> --target <target> --verify --reset --run --json` against a discovered `zig-out/bin/*.elf` or `build/*.elf` image.
4. Run **RA8: Start Hardware GDB Server** to spawn `ra8_probe gdb --host 127.0.0.1 --port 2331`, then attach `arm-none-eabi-gdb` (`target extended-remote 127.0.0.1:2331`) or a VS Code GDB extension such as `cortex-debug`:

```json
{
  "type": "cortex-debug", "request": "attach", "name": "RA8 Hardware (ra8_probe)",
  "servertype": "external", "gdbTarget": "127.0.0.1:2331",
  "executable": "${workspaceFolder}/zig-out/bin/app.elf"
}
```

Use **RA8: Stop Hardware GDB Server** to terminate the managed `ra8_probe gdb` process cleanly (also stopped automatically when VS Code closes).

## Commands & Settings

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `ra8.openBoard` | `RA8: Open Live Board Panel` | Full-color GLCDC/e-paper canvas, LEDs/buttons, touch/keyboard input, Save PNG, VCD export, WebAudio PCM, and time-travel `seek`. |
| `ra8.openUart` | `RA8: Open Target UART Console` | Interactive VS Code terminal attached to CPU0 target UART RX/TX with backfill and automatic reconnect. |
| `ra8.openWebWorkbench` | `RA8: Open Web Workbench` | Opens `ra8.webUrl` in an external browser or sandboxed webview panel. |
| `ra8.stepBack` | `RA8: Step Back (Time-Travel)` | Reverse-steps the active debug thread (`Ctrl+Shift+F10` / `Cmd+Shift+F10`). |
| `ra8.stepBackInstruction` | `RA8: Step Back Instruction (Time-Travel)` | Instruction-level reverse step (`Ctrl+Alt+F10` / `Cmd+Alt+F10`). |
| `ra8.reverseContinue` | `RA8: Reverse Continue (Time-Travel)` | Reverse-continues the active debug thread (`Alt+Shift+F5`). |
| `ra8.listProbes` | `RA8: List Hardware Probes` | Runs `ra8_probe list --json` to enumerate attached CMSIS-DAP / J-Link OB probes and optionally start a GDB server. |
| `ra8.flashHardware` | `RA8: Flash Firmware to Hardware` | Flashes and verifies a firmware `.elf`/`.hex`/`.bin` image via `ra8_probe flash --verify --reset --run --json`. |
| `ra8.startProbeGdb` | `RA8: Start Hardware GDB Server` | Starts a managed multi-core `ra8_probe gdb` RSP server (default `127.0.0.1:2331`). |
| `ra8.stopProbeGdb` | `RA8: Stop Hardware GDB Server` | Cleanly stops the managed `ra8_probe gdb` server. |

| Setting | Default | Description |
| :--- | :--- | :--- |
| `ra8.emulatorPath` | `"ra8_emulator"` | Path to the `ra8_emulator` executable (supports `~`). |
| `ra8.serveUrl` | `"ws://127.0.0.1:4567"` | WebSocket URL (`ws://` or `wss://`) of `ra8_emulator serve`. |
| `ra8.webUrl` | `"http://127.0.0.1:8080"` | URL of `ra8_emulator --web`. |
| `ra8.webOpenMode` | `"external"` | Open the Web Workbench in `"external"` browser or `"webview"` iframe. |
| `ra8.probePath` | `"ra8_probe"` | Path to the `ra8_probe` executable from `bsikar/ra8-probe` (supports `~`). |
| `ra8.probeTarget` | `""` | Default Renesas RA hardware target (`ra8d2`, `ra8p1`, `ra8e1`, `ra4t1`); empty prompts or auto-detects. |
| `ra8.probeGdbHost` | `"127.0.0.1"` | Bind host for `ra8_probe gdb` (restricted to loopback in untrusted workspaces). |
| `ra8.probeGdbPort` | `2331` | TCP port for `ra8_probe gdb` (`0` selects an ephemeral OS-assigned port). |
| `ra8.probeSpeedKhz` | `1000` | SWD clock frequency in kHz for `ra8_probe flash` and `ra8_probe gdb`. |

## Development

```sh
npm ci && npm run typecheck && npm test
npx @vscode/vsce package
```

## RA8 Ecosystem

| Repository | Description |
| :--- | :--- |
| [`bsikar/ra8-firmware`](https://github.com/bsikar/ra8-firmware) | Bare-metal Zig firmware for Renesas RA MCUs (`EK-RA8D2`, `FPB-RA8E1`, `FPB-RA4T1`, `RA8P1`): register-level HAL, RTOS, USB, TCP/IP, BLE, TLS, EIL, and HIL |
| [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator) | Cortex-M85/M55/M33 emulator and time-travel debugger in Zig (Ethos-U55 NPU, GDB/DAP, WebSocket RPC, MCP, Web UI) |
| [`bsikar/ra8-hardware`](https://github.com/bsikar/ra8-hardware) | Open-hardware KiCad schematics, PCB layouts, `ngspice` simulations, and enclosures for RA8 boards (`RA8P1` e-reader/DAP and `RA8D2` espresso controller) |
| [`bsikar/ra8-dap-ereader`](https://github.com/bsikar/ra8-dap-ereader) | Dual-core `RA8P1` e-reader, digital audio player (DAP), and 12 MP camera firmware, board BSP, `fw_os` apps, and `ra8-emulator` virtual twin |
| [`bsikar/ra8-espresso-controller`](https://github.com/bsikar/ra8-espresso-controller) | Dual-core `RA8D2` firmware, safety controller, and `ra8-emulator` SIL/Web UI simulator for the Gaggia Classic E24 espresso machine |
| [`bsikar/ra8-ci`](https://github.com/bsikar/ra8-ci) | Self-hosted multi-tier GitHub Actions control plane (Azure, GCP Spot, Proxmox, Hyper-V), shared Zig cache, telemetry dashboard, and leased HIL bench |
| [`bsikar/ra8-vscode`](https://github.com/bsikar/ra8-vscode) | VS Code companion extension for `ra8-emulator` and `ra8-probe` (DAP debugger, live GLCDC/e-paper board panel, target UART, Web Workbench launcher, SWD flashing & GDB server) |
| [`bsikar/ra8-probe`](https://github.com/bsikar/ra8-probe) | Native Zig SWD debugger, MRAM/flash programmer, multi-core GDB RSP server (`127.0.0.1:2331`), ROM bootloader client, and RTT tool for Renesas RA MCUs |
| [`bsikar/ra8-target-model`](https://github.com/bsikar/ra8-target-model) | Zero-dependency Zig Renesas RA (RA8/RA4) memory map, bus, device, and seam symbol model |
| [`bsikar/fw-rpc`](https://github.com/bsikar/fw-rpc) | Freestanding zero-heap Zig RPC core shared by `ra8-firmware`, `ra8-emulator`, and board repositories |
| [`bsikar/zig-mcp`](https://github.com/bsikar/zig-mcp) | Zero-dependency Zig Model Context Protocol (MCP 2025-11-25) server SDK (stdio and Streamable HTTP/SSE) |
| [`bsikar/fw-pdf`](https://github.com/bsikar/fw-pdf) | Freestanding zero-heap Zig PDF 1.7/2.0 and DjVu parser and rasterizer |
| [`bsikar/fw-translate`](https://github.com/bsikar/fw-translate) | Freestanding zero-heap Zig offline manga/comic translation runtime (Cortex-M85 / Ethos-U55) and evaluation tools |

Browse all repositories tagged [`topic:ra8`](https://github.com/search?q=user%3Absikar+topic%3Ara8&type=repositories).

## License

MIT. See [LICENSE](LICENSE).
