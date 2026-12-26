# ra8-vscode

Lean VS Code companion extension for [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator).

VS Code already gives you the code editor, `zls` LSP, Vim, terminal, Git, search, and native debugger UI. This extension (~750 lines of TypeScript, zero runtime dependencies) adds only the MCU-specific pieces:

- **DAP Debugger (`type: "ra8"`):** Launches or attaches `ra8_emulator dap` for Cortex-M85/M55/M33 debugging (breakpoints, registers, DWARF locals, dual-core threads, `stepBack`, `reverseContinue`).
- **Live Board Panel (`RA8: Open Live Board Panel`):** Single-pass GLCDC/e-paper `<canvas>` with touch taps, hardware buttons, LEDs, run/pause/reset, and backend time-travel `seek`.
- **Target UART Console (`RA8: Open Target UART Console`):** Native VS Code pseudoterminal bound to target UART RX/TX.
- **Ticket Auth:** Supports `ra8_emulator serve --auth-token` via `POST /auth/ws-ticket` (bearer token kept in memory only).

## Usage

1. Build and install `ra8_emulator` from [`bsikar/ra8-emulator`](https://github.com/bsikar/ra8-emulator).
2. Add a `.vscode/launch.json` entry with `"type": "ra8"` and press `F5`.
3. For live LCD/LEDs/UART, start `ra8_emulator serve --listen tcp:127.0.0.1:4567 app.elf` and run **RA8: Open Live Board Panel** or **RA8: Open Target UART Console**.

## Development

```sh
npm ci
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).
