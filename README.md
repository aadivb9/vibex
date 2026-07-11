# Relay

Relay is a desktop workspace for running local coding agents and terminals side by side. It manages Codex, Claude Code, shell, git, and development-server sessions in resizable panes, tracks which sessions are running or waiting for input, and restores your workspace between launches.

Built with Electron, React, xterm.js, and `node-pty`. Everything runs locally — Relay has no backend, no telemetry, and makes no network requests of its own.

## Features

- **Agent-aware terminals** — dedicated session types for Codex and Claude Code with automatic CLI discovery, plus plain shell, git, and dev-server sessions
- **Split-pane workspaces** — horizontal/vertical splits, focus mode, and multiple named workspaces
- **Session state at a glance** — running, waiting-for-input, done, and failed states surfaced in the session rail and pane chrome
- **Prompt composer** — write multi-line prompts in a compact or expanded editor and submit them to an agent session as a single paste
- **Persistent workspaces** — sessions, layout, and working directories survive quit and relaunch

## Install

Download the latest release for your platform from the [Releases](../../releases) page:

| Platform | Artifact |
|----------|----------|
| macOS (Apple Silicon / Intel) | `Relay-<version>-mac-<arch>.dmg` |
| Windows | `Relay-<version>-windows-<arch>.exe` (NSIS installer) |
| Linux | `Relay-<version>-linux-<arch>.AppImage` or `.deb` |

Verify a download against `SHA256SUMS.txt` attached to the release:

```bash
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

### Agent CLIs

Relay launches agent CLIs that you install and authenticate separately:

- [Codex CLI](https://github.com/openai/codex) — `codex`
- [Claude Code](https://claude.com/claude-code) — `claude`

Both are optional; shell, git, and server sessions work without them. Relay looks for the CLIs on your login-shell `PATH` and in common Homebrew, npm, Volta, Bun, and `~/.local/bin` locations.

## Build from source

Prerequisites: Node.js 20+ and a working C/C++ toolchain (needed to compile the native `node-pty` module — Xcode Command Line Tools on macOS, `build-essential` on Debian/Ubuntu, Visual Studio Build Tools on Windows).

```bash
git clone https://github.com/OWNER/relay.git
cd relay
npm ci
```

Development (two terminals):

```bash
npm run dev           # Vite renderer with HMR
npm run electron:dev  # Electron shell pointed at the dev server
```

Build and run the production renderer locally:

```bash
npm run app
```

## Packaging and releases

An ad-hoc, unsigned macOS test build (not for distribution):

```bash
npm run dist:local
```

Signed and notarized releases for macOS, Windows, and Linux — including required credentials, verification steps, and the clean-machine acceptance checklist — are documented in [PRODUCTION.md](./PRODUCTION.md).

## Security

Relay spawns real shells on your machine with your user privileges, like any terminal emulator. The renderer runs with context isolation and no Node integration; all process access goes through a narrow, validated IPC surface. See [SECURITY.md](./SECURITY.md) for the security model and how to report vulnerabilities.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)
