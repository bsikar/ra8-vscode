# ra8-vscode

[![CI](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml/badge.svg)](https://github.com/bsikar/ra8-vscode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Lean VS Code companion extension for [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator).

![RA8 Emulator VS Code demo](docs/demo.webp)

*Interactive `1024×600` GLCDC Peripheral Inspector (touch keyboard, filter buttons, live UART search, `SW1`/`SW2`, LEDs), interrupt-driven SCI8 UART echo with time-travel `seek`, and source-level Cortex-M85 DAP debugging. [Download full 1080p MP4](docs/demo.mp4) (excluded from VSIX packages via `.vscodeignore`).*

VS Code already gives you the code editor, `zls` LSP, Vim, terminal, Git, search, and native debugger UI. This extension (compact TypeScript, zero runtime dependencies, VS Code `>= 1.101.0` / Node 22) adds only the MCU-specific pieces:

- **DAP Debugger (`type: "ra8"`):** Launches (`ra8_emulator dap [--part NAME] [--history N] [--cpu1 IMAGE] [--board-profile PATH] PORT`) or attaches to an existing `ra8_emulator dap` server for Cortex-M85/M55/M33 debugging:
  - **Diagnostics & First-Run UX:** Streams `ra8_emulator dap` `stdout`/`stderr` to the `"RA8 Emulator"` Output Channel with unexpected-exit alerts, expands `~` in paths, validates the target ELF before spawn, supports IPv6 `[::1]` DAP listeners, and auto-discovers `zig-out/bin/*.elf` / `build/*.elf` on F5 when no `launch.json` exists.
  - **Breakpoints:** Supports source breakpoints in Zig, C, C++, Assembly (`arm`, `asm`, `assembly`, `gas`), and Rust (`rust`), plus instruction breakpoints and data watchpoints when supported by the connected `ra8_emulator` DAP build.
  - **Capabilities & Reverse Debugging:** Dynamically tracks `initialize` responses and post-launch `capabilities` events (including `supportsDisassembleRequest`, `supportsEvaluateForHovers`, `supportsReadMemoryRequest`, `supportsWriteMemoryRequest`, `supportsDataBreakpoints`, `supportsSetVariable`, `supportsStepBack`, and `supportsRestartRequest`). Optional `--history N`, `--cpu1`, `--board-profile`, statement-level stepping, and reverse debugging require an `ra8_emulator` build that implements those DAP CLI/protocol extensions.
  - **Workspace Trust:** Local `ra8_emulator` launches, workspace-configured `ra8.emulatorPath`, `ra8.serveUrl`, and `ra8.webUrl` settings, and non-loopback DAP `attach` hosts all require a trusted workspace (`capabilities.untrustedWorkspaces`). In Restricted Mode, DAP `attach` is strictly limited to loopback (`127.0.0.1`, `localhost`, `::1`).
- **Live Board Panel (`RA8: Open Live Board Panel`):** Full-color RGB GLCDC/e-paper `<canvas>` powered by `0x01D2` (`display_snapshot` PNG and RGBA8888 served by `ra8_emulator serve`, plus client RGB565 decoding and automatic `DirtyRect` fallback), accessible WCAG-contrasting RGB565 hardware LED badges (`● ON` / `○ OFF`), Save PNG, touch tap/swipe/long-press and keyboard reticle navigation, hardware buttons, virtual-time readout, `Fit`/`1x` zoom, run/pause/reset/snapshot, backend time-travel `seek` (when `serve` is started with `--history`), opt-in Virtual Lab VCD export (`0x01AD`), opt-in WebAudio PCM streaming (`0x01AE`), and automatic reconnect with backoff over the binary `fw_rpc` WebSocket protocol.
- **Target UART Console (`RA8: Open Target UART Console`):** Native VS Code pseudoterminal bound to CPU0 target UART RX/TX with `0x01D8` (`uart_tail`) backfill across all channels (`UART_CHANNEL_ALL`), ring-wrap UTF-8 handling, per-`(core, channel)` streaming, FIFO-ordered chunked TX, tab reuse, and Enter-to-reconnect.
- **Web Workbench (`RA8: Open Web Workbench`):** Opens the `ra8_emulator --web` workbench (default `http://127.0.0.1:8080`) in an external browser (`vscode.env.asExternalUri`) or a reused sandboxed webview iframe (`localResourceRoots: []`) with strict CSP and stripped URL credentials/tokens/fragments.
- **Ticket & Subprotocol Auth:** Prompts for a bearer token on non-loopback `ra8.serveUrl` connections (with a warning before sending tokens over unencrypted `ws://`) or HTTP 401/403 challenges (including authenticated loopback servers), preserves reverse-proxy base paths for `POST /auth/ws-ticket`, delivers tickets via `Sec-WebSocket-Protocol: ra8-rpc, ra8-ticket.<ticket>`, and supports `Sec-WebSocket-Protocol: ra8-rpc, ra8-bearer.<token>` fallback (token kept in memory only).

For AI-agent / Model Context Protocol (MCP) workflows, connect your MCP client directly to `ra8_emulator mcp` (stdio) or `ra8_emulator serve --mcp-http` from [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator) (powered by [`bsikar/zig-mcp`](https://github.com/bsikar/zig-mcp)) rather than routing through this extension.

## Usage

1. Build and install `ra8_emulator` from [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator).
2. Add a `.vscode/launch.json` entry with `"type": "ra8"` and press `F5`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "ra8",
      "request": "launch",
      "name": "RA8 Emulator: Launch ELF",
      "program": "${workspaceFolder}/zig-out/bin/app.elf",
      "part": "ra8d2",
      "stopOnEntry": true
    }
  ]
}
```

   Launch supports `program`, optional `part`, `history` (for `ra8_emulator` builds supporting `--history N` time-travel), `cpu1` (`--cpu1`), `boardProfile` (`--board-profile`), `cwd`, `port` (default `0` for ephemeral port), `stopOnEntry`, and `emulatorPath`; `request: "attach"` supports `host`, `port` (default `4711`), and `stopOnEntry`.
3. For live full-color LCD/LEDs/UART, start the binary RPC server:
   ```sh
   ra8_emulator serve --listen tcp:127.0.0.1:4567 app.elf
   ```
   (Pass `--history off` for in-RAM time-travel or `--history DIR` for persistent time-travel when using `Seek`.) Then run **RA8: Open Live Board Panel** or **RA8: Open Target UART Console**.
4. For the browser **Web Workbench**, start the HTTP workbench server (default port `8080`):
   ```sh
   ra8_emulator --web app.elf
   ```
   Then run **RA8: Open Web Workbench**.

## Commands & Settings

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `ra8.openBoard` | `RA8: Open Live Board Panel` | Opens the live full-color RGB GLCDC/e-paper `<canvas>` (`0x01D2` PNG/RGBA8888 + `DirtyRect` fallback), RGB565 LEDs, Save PNG, Export VCD, Audio, buttons, and `seek` panel connected to `ra8.serveUrl`. |
| `ra8.openUart` | `RA8: Open Target UART Console` | Opens (or reuses) a VS Code pseudoterminal attached to CPU0 UART RX/TX on `ra8.serveUrl` with `0x01D8` backfill. |
| `ra8.openWebWorkbench` | `RA8: Open Web Workbench` | Opens `ra8.webUrl` in an external browser or reused sandboxed webview iframe. |
| `ra8.stepBack` | `RA8: Step Back (Time-Travel)` | Sends a DAP `stepBack` request to the active `ra8` debug thread (`Ctrl+Shift+F10` / `Cmd+Shift+F10` when stopped with `supportsStepBack`). |
| `ra8.stepBackInstruction` | `RA8: Step Back Instruction (Time-Travel)` | Sends a DAP `stepBack` request with `granularity: "instruction"` (`Ctrl+Alt+F10` / `Cmd+Alt+F10`). |
| `ra8.reverseContinue` | `RA8: Reverse Continue (Time-Travel)` | Sends a DAP `reverseContinue` request to the active `ra8` debug thread (`Alt+Shift+F5`). |

| Setting | Default | Description |
| :--- | :--- | :--- |
| `ra8.emulatorPath` | `"ra8_emulator"` | Machine-scoped path to the `ra8_emulator` executable used by `launch` configurations (supports `~`). |
| `ra8.serveUrl` | `"ws://127.0.0.1:4567"` | WebSocket URL (`ws://` or `wss://`) of `ra8_emulator serve --listen tcp:127.0.0.1:4567` (requires Workspace Trust when set per-workspace). |
| `ra8.webUrl` | `"http://127.0.0.1:8080"` | HTTP/HTTPS URL of `ra8_emulator --web` (requires Workspace Trust when set per-workspace). |
| `ra8.webOpenMode` | `"external"` | Open the Web Workbench in `"external"` browser (recommended) or `"webview"` sandboxed iframe. |

## Development

**Prerequisites:** Node.js `>= 22` and VS Code `>= 1.101.0`.

```sh
npm ci
npm run typecheck
npm test
```

To package and install a local `.vsix`:

```sh
npx @vscode/vsce package
code --install-extension ra8-vscode-0.1.0.vsix
```

## RA8 Ecosystem

| Repository | Role |
| :--- | :--- |
| [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator) | Pure-Zig Renesas RA8 / Cortex-M85/M55/M33 emulator, time-travel debugger, RPC/DAP/GDB/MCP/Web server |
| [`bsikar/ra8-firmware`](https://github.com/bsikar/ra8-firmware) | Pure-Zig RA8 HAL, board support, drivers, examples, and SIL-3/DO-178C qualification workspace |
| [`bsikar/ra8-vscode`](https://github.com/bsikar/ra8-vscode) | Lean VS Code companion extension (DAP debugger, Live Board Panel, Target UART, Web Workbench) |
| [`bsikar/ra8-target-model`](https://github.com/bsikar/ra8-target-model) | Shared Renesas RA8/RA4 silicon memory-map, peripheral, and IRQ data model |
| [`bsikar/ra8-ci`](https://github.com/bsikar/ra8-ci) | Ephemeral multi-tier CI engine, lab dashboard, and HIL bench orchestration |
| [`bsikar/ra8-hardware`](https://github.com/bsikar/ra8-hardware) | KiCad schematics, PCB layouts, BOMs, and mechanical CAD for RA8 hardware platforms |
| [`bsikar/ra8-dap-ereader`](https://github.com/bsikar/ra8-dap-ereader) | Dual-core RA8P1 DAP + e-paper reader firmware & emulator integration |
| [`bsikar/ra8-espresso`](https://github.com/bsikar/ra8-espresso) | Dual-board RA8D2 Gaggia Classic E24 smart espresso controller firmware & UI |
| [`bsikar/fw-rpc`](https://github.com/bsikar/fw-rpc) | Zero-allocation binary RPC wire framing and lock-free ring IPC library |
| [`bsikar/fw-pdf`](https://github.com/bsikar/fw-pdf) | Embedded PDF/DjVu document parser and rasterizer for microcontrollers |
| [`bsikar/fw-translate`](https://github.com/bsikar/fw-translate) | Offline Ethos-U55 NPU neural machine translation runtime and model compiler |
| [`bsikar/zig-mcp`](https://github.com/bsikar/zig-mcp) | Pure-Zig Model Context Protocol (MCP 2025-11-25) stdio & Streamable HTTP server SDK |

## License

MIT. See [LICENSE](LICENSE).
