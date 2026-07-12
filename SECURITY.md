# Security Policy

## Security model

Relay is a terminal emulator and agent workspace. By design it spawns real shells and CLI processes with the privileges of the user running it — the same trust model as Terminal.app, iTerm2, or Windows Terminal. Anything you (or an agent CLI you run) type into a Relay terminal executes on your machine.

Within that model, Relay keeps its own attack surface small:

- The renderer is sandboxed with context isolation and no Node integration; it has no direct access to Node.js or Electron APIs.
- All privileged operations go through a narrow preload bridge. Terminal IDs, commands, working directories, dimensions, and input sizes are validated in the main process; workspace state is schema-checked before it is persisted or restored.
- Terminal input, resize, submit, detach, and kill operations require an active renderer subscription to that terminal.
- `shell.openExternal` only accepts `http:`/`https:` URLs. In-app navigation and renderer-created windows are denied.
- The production renderer ships with a strict Content Security Policy and makes no network requests. Relay has no telemetry, no auto-update, and no backend.
- Workspace state is stored locally in Electron's `userData` directory with `0600` permissions. Terminal scrollback (which may contain sensitive output) is kept in memory only and is not written to disk.

## Reporting a vulnerability

Please do not report security issues through public GitHub issues. Use GitHub's [private vulnerability reporting](../../security/advisories/new) for this repository, including steps to reproduce and the affected version. You should receive an acknowledgement within a week.

## Supported versions

Only the latest release receives security fixes.
