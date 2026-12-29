# ra8-vscode

Lean VS Code companion extension for [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator).

![RA8 Emulator VS Code demo](docs/demo.webp)

*Interactive `1024×600` GLCDC Peripheral Inspector (touch keyboard, filter buttons, live UART search, `SW1`/`SW2`, LEDs), interrupt-driven SCI8 UART echo with time-travel `seek`, and source-level Cortex-M85 DAP debugging. [Download full 1080p MP4](docs/demo.mp4).*

VS Code already gives you the code editor, `zls` LSP, Vim, terminal, Git, search, and native debugger UI. This extension (compact TypeScript, zero runtime dependencies) adds only the MCU-specific pieces:

- **DAP Debugger (`type: "ra8"`):** Launches (`ra8_emulator dap [--part NAME] [--history N] [--cpu1 IMAGE] [--board-profile PATH] PORT`) or attaches to an existing `ra8_emulator dap` server for Cortex-M85/M55/M33 debugging:
  - **Source & Statement Stepping:** Defaults to DWARF statement-level stepping (including `stepBack`), with instruction-level stepping in VS Code's Disassembly View and via `RA8: Step Back Instruction (Time-Travel)`.
  - **Full Inspection & Memory:** `disassemble` (Disassembly View), `evaluate` (Hover, Watch, and Debug Console for registers `$pc`/`r0`, `*0x...` memory deref, DWARF locals, and globals), `setVariable`, and `readMemory`/`writeMemory` (Memory View).
  - **Breakpoints & Watchpoints:** Source breakpoints (`zig`, `c`, `cpp`), instruction breakpoints, and hardware/watchpoint-backed data breakpoints (`dataBreakpointInfo` / `setDataBreakpoints` — Break on Value Read, Change, or Access).
  - **Live Target Output:** DAP `output` events stream ITM port 0 (`stdout`) and UART TX (`console`) directly into VS Code's Debug Console.
  - **Time-Travel & Dual-Core:** Set `"history": 64` (passes `--history 64`) to enable post-launch `supportsStepBack` and `supportsRestartRequest` capabilities (`stepBack`, `reverseContinue`, and clean `restart`), `"cpu1"` (`--cpu1`) for dual-core threads (CPU0 + CPU1), `"boardProfile"` (`--board-profile`) for board-specific peripherals, `"cwd"`, and ephemeral `"port": 0` by default.
  - **Workspace Trust:** Local `ra8_emulator` launches and `ra8.emulatorPath` require a trusted workspace (`capabilities.untrustedWorkspaces`).
- **Live Board Panel (`RA8: Open Live Board Panel`):** Full-color RGB GLCDC/e-paper `<canvas>` powered by `0x01D2` (`display_snapshot` PNG, RGBA8888, and RGB565 with automatic `DirtyRect` fallback), true RGB565 hardware LED colors, Save PNG, touch taps, hardware buttons, run/pause/reset/snapshot, backend time-travel `seek`, opt-in Virtual Lab VCD export (`0x01AD`), and opt-in WebAudio PCM streaming (`0x01AE`) over the binary `fw_rpc` WebSocket protocol.
- **Target UART Console (`RA8: Open Target UART Console`):** Native VS Code pseudoterminal bound to CPU0 target UART RX/TX with `0x01D8` (`uart_tail`) backfill, per-`(core, channel)` UTF-8 / CRLF streaming, and 4 KiB chunked TX.
- **Web Workbench (`RA8: Open Web Workbench`):** Opens the `ra8_emulator` web workbench in an external browser (`vscode.env.asExternalUri`) or a sandboxed webview iframe with strict CSP and no credentials in URLs.
- **Ticket & Subprotocol Auth:** Prompts for a bearer token on non-loopback `ra8.serveUrl` connections or HTTP 401/403 challenges (including authenticated loopback servers), preserves reverse-proxy base paths for `POST /auth/ws-ticket`, and supports `Sec-WebSocket-Protocol: ra8-rpc, ra8-bearer.<token>` fallback (token kept in memory only).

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
      "name": "RA8 Emulator: Launch ELF (Time-Travel)",
      "program": "${workspaceFolder}/zig-out/bin/app.elf",
      "part": "ra8d2",
      "history": 64,
      "stopOnEntry": true
    }
  ]
}
```

   Launch supports `program`, optional `part`, `history`, `cpu1`, `boardProfile`, `cwd`, `port` (default `0` for ephemeral port), `stopOnEntry`, and `emulatorPath`; `request: "attach"` supports `host`, `port` (default `4711`), and `stopOnEntry`.
3. For live full-color LCD/LEDs/UART, start `ra8_emulator serve --listen tcp:127.0.0.1:4567 app.elf` and run **RA8: Open Live Board Panel**, **RA8: Open Target UART Console**, or **RA8: Open Web Workbench**.

## Commands & Settings

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `ra8.openBoard` | `RA8: Open Live Board Panel` | Opens the live full-color RGB GLCDC/e-paper `<canvas>` (`0x01D2` PNG/RGBA8888/RGB565 + `DirtyRect` fallback), RGB565 LEDs, Save PNG, Export VCD, Audio, buttons, and `seek` panel connected to `ra8.serveUrl`. |
| `ra8.openUart` | `RA8: Open Target UART Console` | Opens a VS Code pseudoterminal attached to CPU0 UART RX/TX on `ra8.serveUrl` with `0x01D8` backfill. |
| `ra8.openWebWorkbench` | `RA8: Open Web Workbench` | Opens `ra8.webUrl` in an external browser or sandboxed webview iframe. |
| `ra8.stepBack` | `RA8: Step Back (Time-Travel)` | Sends a DAP `stepBack` request (default statement granularity) to the active `ra8` debug thread. |
| `ra8.stepBackInstruction` | `RA8: Step Back Instruction (Time-Travel)` | Sends a DAP `stepBack` request with `granularity: "instruction"` to the active `ra8` debug thread. |
| `ra8.reverseContinue` | `RA8: Reverse Continue (Time-Travel)` | Sends a DAP `reverseContinue` request to the active `ra8` debug thread. |

| Setting | Default | Description |
| :--- | :--- | :--- |
| `ra8.emulatorPath` | `"ra8_emulator"` | Machine-scoped path to the `ra8_emulator` executable used by `launch` configurations. |
| `ra8.serveUrl` | `"ws://127.0.0.1:4567"` | WebSocket URL (`ws://` or `wss://`) of `ra8_emulator serve --listen tcp:127.0.0.1:4567`. |
| `ra8.webUrl` | `"http://127.0.0.1:4567"` | HTTP/HTTPS URL of the `ra8_emulator` Web Workbench. |
| `ra8.webOpenMode` | `"external"` | Open the Web Workbench in `"external"` browser (recommended) or `"webview"` sandboxed iframe. |

## Development

```sh
npm ci
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
