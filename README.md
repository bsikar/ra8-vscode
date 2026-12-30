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

Part of the [RA8 ecosystem](https://github.com/search?q=user%3Absikar+topic%3Ara8&type=repositories).

## License

MIT. See [LICENSE](LICENSE).
