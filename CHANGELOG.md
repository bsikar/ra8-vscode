# Changelog

All notable changes to `ra8-vscode` are documented in this file.

## [Unreleased]

### Hardware Probe Integration (`ra8_probe`)
- Added native [`bsikar/ra8-probe`](https://github.com/bsikar/ra8-probe) (`v0.1.0`) integration (`ra8.listProbes`, `ra8.flashHardware`, `ra8.startProbeGdb`, `ra8.stopProbeGdb`) with `ra8_probe list --json`, `ra8_probe flash --verify --reset --run --json`, and managed `ra8_probe gdb` (`127.0.0.1:2331`) lifecycle, deterministic exit-code diagnostics (`0`..`6`), workspace-trust gating, and `RA8 Probe` output channel logging (`RA8CI-547`).

### Security & Hardening
- Raised `engines.vscode` to `^1.101.0` (Node 22 `globalThis.WebSocket` baseline) and pinned `@types/vscode` to `1.101.0`.
- Restricted untrusted-workspace DAP `attach` sessions to loopback hosts (`127.0.0.1`, `localhost`, `::1`).
- Enforced `MAX_DISPLAY_DIM` bounds on `BoardParts`, `DirtyRect` (`x + width`, `y + height`), and webview canvas resizing.
- Hardened `validateWebWorkbenchUrl` (case-insensitive query parameter stripping and fragment removal), preferred `Sec-WebSocket-Protocol` for auth tickets, and added cleartext `ws://` non-loopback token warnings.
- Restricted both Webview panels to `localResourceRoots: []`, reused existing Web Workbench & UART panels, and disposed all panels/terminals on `deactivate()`.

### Reliability & UX
- Fixed mid-session RPC fault/decode error teardown to emit `"close"` and stop Board Panel snapshot/audio timers cleanly.
- Fixed authenticated loopback HTTP 401/403 detection so `AuthRequiredError` triggers the bearer-token prompt.
- Fixed `BoardPanel` WebAudio bandwidth (`8192` samples/tick), stale backlog priming, autoplay gesture resume, upper-bound latency drift clamping, and `audioGen` cancellation races.
- Added human-readable `RpcError` messages, `"RA8 Emulator"` `OutputChannel` diagnostics for DAP `stdout`/`stderr` and crashes, fixed-port restart synchronization, IPv6 `[::1]` DAP host support, `~` path expansion, ELF pre-flight validation, and Assembly/Rust breakpoint support.
- Fixed UART backfill to query `UART_CHANNEL_ALL`, preserve newest boot logs without subscribe gaps or ring-wrap UTF-8 corruption, serialize TX writes, and support Enter-to-reconnect.
- Improved Live Board Panel & Web Workbench accessibility (WCAG contrast-computed LED labels with `ON`/`OFF` text and shapes, ARIA landmarks/roles, keyboard canvas reticle, `:focus-visible`, `forced-colors`, and `overflow: auto`).
- Changed `ra8.webUrl` default to `http://127.0.0.1:8080` (`ra8_emulator --web`).
- Added `package.nls.json` localization strings, Marketplace metadata, clean builds without `.map` URLs on prepublish, and hardened CI with SHA-pinned actions and VSIX smoke checks.

## [0.1.0] - 2026-12-28

- Initial release with Cortex-M DAP debugger, Live Board Panel (`0x01D2` / `DirtyRect`), Target UART Console (`0x01D8`), and Web Workbench launcher.
