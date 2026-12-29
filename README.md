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
  - **Time-Travel & Dual-Core:** Set `"history": 64` (passes `--history 64`) to enable post-launch `supportsStepBack` and `supportsRestartRequest` capabilities (`stepBack`, `reverseContinue`, and clean `restart`), `"cpu1"` (`--cpu1`) for dual-core threads (CPU0 + CPU1), and `"boardProfile"` (`--board-profile`) for board-specific peripherals.
- **Live Board Panel (`RA8: Open Live Board Panel`):** Full-color RGB GLCDC/e-paper `<canvas>` powered by `0x01D2` (`display_snapshot` PNG and RGBA8888, with automatic `DirtyRect` fallback on older servers), touch taps, hardware buttons, LEDs, run/pause/reset/snapshot, and backend time-travel `seek` over the binary `fw_rpc` WebSocket protocol.
- **Target UART Console (`RA8: Open Target UART Console`):** Native VS Code pseudoterminal bound to CPU0 target UART RX/TX.
- **Ticket Auth:** Prompts for a bearer token on non-loopback `ra8.serveUrl` connections and exchanges it via `POST /auth/ws-ticket` (token kept in memory only, matching `ra8_emulator serve --auth-token`).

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

   Launch supports `program`, optional `part`, `history`, `cpu1`, `boardProfile`, `port`, `stopOnEntry`, and `emulatorPath`; `request: "attach"` supports `host`, `port`, and `stopOnEntry`.
3. For live full-color LCD/LEDs/UART, start `ra8_emulator serve --listen tcp:127.0.0.1:4567 app.elf` and run **RA8: Open Live Board Panel** or **RA8: Open Target UART Console**.

## Commands & Settings

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `ra8.openBoard` | `RA8: Open Live Board Panel` | Opens the live full-color RGB GLCDC/e-paper `<canvas>` (`0x01D2` PNG/RGBA8888 + `DirtyRect` fallback), LEDs, buttons, and `seek` panel connected to `ra8.serveUrl`. |
| `ra8.openUart` | `RA8: Open Target UART Console` | Opens a VS Code pseudoterminal attached to CPU0 UART RX/TX on `ra8.serveUrl`. |
| `ra8.stepBack` | `RA8: Step Back (Time-Travel)` | Sends a DAP `stepBack` request (default statement granularity) to the active `ra8` debug thread. |
| `ra8.stepBackInstruction` | `RA8: Step Back Instruction (Time-Travel)` | Sends a DAP `stepBack` request with `granularity: "instruction"` to the active `ra8` debug thread. |
| `ra8.reverseContinue` | `RA8: Reverse Continue (Time-Travel)` | Sends a DAP `reverseContinue` request to the active `ra8` debug thread. |

| Setting | Default | Description |
| :--- | :--- | :--- |
| `ra8.emulatorPath` | `"ra8_emulator"` | Path to the `ra8_emulator` executable used by `launch` configurations. |
| `ra8.serveUrl` | `"ws://127.0.0.1:4567"` | WebSocket URL of `ra8_emulator serve --listen tcp:127.0.0.1:4567`. |

## Development

```sh
npm ci
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
