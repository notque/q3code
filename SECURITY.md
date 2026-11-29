# Security Model

`q3code` is built around a strict local-only threat model. It runs entirely on the developer's machine and never opens outbound telemetry, analytics, or remote control channels.

## Core Guarantees

1. **Zero remote access**: The CLI server binds strictly to `127.0.0.1` loopback with per-session bearer tokens. There are no cloud relays, tunnels, SSH bridges, or remote auth services.
2. **Zero telemetry**: `q3code` emits no analytics, crash reports, usage pings, or OTLP spans. Local usage snapshots stay in the local SQLite database.
3. **Strict Content Security Policy (CSP)**: Both the local browser UI and the Electron desktop shell enforce a strict CSP that blocks remote script loads, inline script execution, and unexpected network origins.
4. **Workspace filesystem confinement**: File reads, writes, and diff operations resolve canonical paths with `realpath` and `O_NOFOLLOW` checks so symlinks and traversal sequences cannot escape the active project or worktree root.
5. **SHA-256 Git-hook and setup-script approval gates**: Before executing repository hooks or workspace setup scripts, `q3code` computes the SHA-256 digest of the target script and requires explicit user approval. Any modification to the script invalidates the prior approval.
6. **Desktop process isolation**: The Electron shell runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and communicates with the renderer over a typed `MessagePort` bridge.

## Reporting a Vulnerability

If you find a security issue in `q3code`, open a private security advisory on the repository or contact the maintainers directly before publishing details. Include reproduction steps, affected package versions, and impact.
