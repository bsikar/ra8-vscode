# ra8-vscode

[![CI](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Lean VS Code companion extension for [bsikar/ra8-emulator](https://github.com/bsikar/ra8-emulator) (zero runtime dependencies; requires VS Code `>= 1.101.0` and Node.js `>= 22`). Adds Cortex-M85/M55/M33 DAP debugging (Zig, C/C++, Assembly, Rust), a live display/board panel, target UART console, and Web Workbench launcher.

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

## Commands & Settings

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `ra8.openBoard` | `RA8: Open Live Board Panel` | Full-color GLCDC/e-paper canvas, LEDs/buttons, touch/keyboard input, Save PNG, VCD export, WebAudio PCM, and time-travel `seek`. |
| `ra8.openUart` | `RA8: Open Target UART Console` | Interactive VS Code terminal attached to CPU0 target UART RX/TX with backfill and automatic reconnect. |
| `ra8.openWebWorkbench` | `RA8: Open Web Workbench` | Opens `ra8.webUrl` in an external browser or sandboxed webview panel. |
| `ra8.stepBack` | `RA8: Step Back (Time-Travel)` | Reverse-steps the active debug thread (`Ctrl+Shift+F10` / `Cmd+Shift+F10`). |
| `ra8.stepBackInstruction` | `RA8: Step Back Instruction (Time-Travel)` | Instruction-level reverse step (`Ctrl+Alt+F10` / `Cmd+Alt+F10`). |
| `ra8.reverseContinue` | `RA8: Reverse Continue (Time-Travel)` | Reverse-continues the active debug thread (`Alt+Shift+F5`). |

| Setting | Default | Description |
| :--- | :--- | :--- |
| `ra8.emulatorPath` | `"ra8_emulator"` | Path to the `ra8_emulator` executable (supports `~`). |
| `ra8.serveUrl` | `"ws://127.0.0.1:4567"` | WebSocket URL (`ws://` or `wss://`) of `ra8_emulator serve`. |
| `ra8.webUrl` | `"http://127.0.0.1:8080"` | URL of `ra8_emulator --web`. |
| `ra8.webOpenMode` | `"external"` | Open the Web Workbench in `"external"` browser or `"webview"` iframe. |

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
| [`bsikar/ra8-dap-ereader`](https://github.com/bsikar/ra8-dap-ereader) | Dual-core `RA8P1` e-reader, audiophile DAP, and 12 MP camera firmware, board BSP, `fw_os` apps, and `ra8-emulator` virtual twin |
| [`bsikar/ra8-espresso-controller`](https://github.com/bsikar/ra8-espresso-controller) | Dual-core `RA8D2` firmware, safety controller, and `ra8-emulator` SIL/Web UI simulator for the Gaggia Classic E24 espresso machine |
| [`bsikar/ra8-ci`](https://github.com/bsikar/ra8-ci) | Self-hosted multi-tier GitHub Actions control plane (Azure, GCP Spot, Proxmox, Hyper-V), shared Zig cache, telemetry dashboard, and leased HIL bench |
| [`bsikar/ra8-vscode`](https://github.com/bsikar/ra8-vscode) | VS Code companion extension for `ra8-emulator` (DAP debugger, live GLCDC/e-paper board panel, target UART, Web Workbench launcher) |
| [`bsikar/ra8-target-model`](https://github.com/bsikar/ra8-target-model) | Zero-dependency Zig Renesas RA (RA8/RA4) memory map, bus, device, and seam symbol model |
| [`bsikar/fw-rpc`](https://github.com/bsikar/fw-rpc) | Freestanding zero-heap Zig RPC core shared by `ra8-firmware`, `ra8-emulator`, and board repositories |
| [`bsikar/zig-mcp`](https://github.com/bsikar/zig-mcp) | Zero-dependency Zig Model Context Protocol (MCP 2025-11-25) server SDK (stdio and Streamable HTTP/SSE) |
| [`bsikar/fw-pdf`](https://github.com/bsikar/fw-pdf) | Freestanding zero-heap Zig PDF 1.7/2.0 and DjVu parser and rasterizer |
| [`bsikar/fw-translate`](https://github.com/bsikar/fw-translate) | Freestanding zero-heap Zig offline manga/comic translation runtime (Cortex-M85 / Ethos-U55) and evaluation tools |

Browse all repositories tagged [`topic:ra8`](https://github.com/search?q=user%3Absikar+topic%3Ara8&type=repositories).

## License

MIT. See [LICENSE](LICENSE).
