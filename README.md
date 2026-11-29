# q3code

`q3code` is a local-only, zero-telemetry workbench for running coding agents against your Git repositories. It pairs a durable SQLite event store and Git worktree orchestrator with a fast React UI that runs in either your local browser or an Electron desktop shell.

## Guarantees

- **Local-only**: Binds to `127.0.0.1` loopback only. No cloud accounts, no remote relays, no tunnels.
- **Zero telemetry**: No analytics, no crash reporters, no OTLP exporters, no outbound phone-home calls.
- **Provider-agnostic**: Switch between Claude Code, Codex, local ACP servers, or the built-in mock driver with structured handoff bundles.
- **Git-native**: Isolated worktrees per thread, turn-level checkpoints, inline diff review comments, and SHA-256 approval gates for repository hooks.

## Architecture

| Package | Purpose |
| :--- | :--- |
| `packages/contracts` | Shared TypeScript interfaces for domain state, provider adapters, Git diffs, and IPC envelopes |
| `packages/core` | SQLite persistence (`node:sqlite`), run/turn state machine, Git worktree and diff engine, security confinement |
| `packages/providers` | Adapter registry and drivers for `claude-code`, `codex`, `local-acp`, and `mock` |
| `packages/ui` | React 19 + Tailwind CSS + xterm.js workbench interface |
| `apps/cli` | Local HTTP + WebSocket server (`127.0.0.1`) serving the API and bundled UI |
| `apps/desktop` | Electron desktop wrapper communicating over a sandboxed `MessagePort` IPC bridge |

## Quick Start

Requires Node.js >= 22.5 and pnpm.

```bash
pnpm install
pnpm build
pnpm start
```

## Providers

`q3code` talks to local agent runtimes through a uniform `ProviderAdapter` contract:

- `claude-code`: Local Claude Code CLI process adapter
- `codex`: Local Codex CLI process adapter
- `local-acp`: Local Agent Client Protocol stdio server adapter
- `mock`: Deterministic in-process driver for offline testing and UI development

## VexJoy Agent Toolkit Integration

`q3code` includes opt-in integration for the `vexjoy-agent` toolkit with zero unsolicited network calls.

- **Passive local status**: `q3code toolkit status [--dir PATH]` checks whether `~/vexjoy-agent` (with `scripts/vexinstall`) and local runtime directories (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.factory`, `~/.hermes`, `~/.reasonix`) exist on disk without touching the network.
- **Preview and confirmed install**: `q3code toolkit install [--dir PATH] [--target all] [--yes]` prints the exact command plan and SHA-256 digest in dry-run mode by default. Pass `--yes` to confirm and run `git clone` (when needed), `python3 -m vexinstall apply`, and `python3 -m vexinstall doctor`.
- **Local doctor**: `q3code toolkit doctor [--dir PATH] [--target all]` runs local verification only.
- **Workbench UI**: Open the **VexJoy Toolkit** modal from the sidebar footer or the Command Palette (`Cmd/Ctrl+K`) to inspect local status, preview exact commands, confirm sync/install, or run doctor.

## Security Model

See [SECURITY.md](./SECURITY.md) for the full local-only threat model, filesystem confinement rules (`realpath` and `O_NOFOLLOW`), strict CSP settings, and SHA-256 approval gates for Git hooks and setup scripts.

## Development

```bash
pnpm lint          # Biome lint and format check
pnpm typecheck     # TypeScript strict typecheck across all packages
pnpm test          # Vitest test suite
pnpm build         # Build all workspace packages
pnpm check:all     # Run lint, typecheck, test, and build in sequence
```

## License

MIT. See [LICENSE](./LICENSE).
