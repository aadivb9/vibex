# Contributing to Relay

Thanks for your interest in improving Relay.

## Development setup

Prerequisites: Node.js 20+ and a C/C++ toolchain for the native `node-pty` module.

```bash
npm ci
npm run dev           # terminal 1: Vite renderer
npm run electron:dev  # terminal 2: Electron shell
```

`npm run build` type-checks (`tsc -b`) and produces the production renderer bundle. Run it before opening a pull request.

## Project layout

| Path | Purpose |
|------|---------|
| `electron/main.cjs` | Main process: window, PTY lifecycle, workspace persistence, IPC handlers |
| `electron/preload.cjs` | The only bridge between renderer and main; keep this surface minimal |
| `src/main.tsx` | Renderer: workspace UI, session rail, panes, terminals |
| `src/styles.css` | Design tokens and all styling |
| `scripts/` | Packaging, signing checks, and checksum tooling |
| `PRODUCTION.md` | Release and code-signing guide |

## Guidelines

- **IPC changes need scrutiny.** Anything crossing `preload.cjs` must validate its inputs in the main process, following the existing sanitizer patterns. Never expose `ipcRenderer` or Node APIs directly to the renderer.
- **Keep the renderer self-contained.** No network requests, external fonts, or CDN assets — the production Content Security Policy blocks them.
- **Match the existing style.** Warm dark palette, design tokens in `styles.css`, no new runtime dependencies without discussion.
- **Test on a real workflow.** Before submitting, open shells, run a long-lived process, split panes, and quit/relaunch to confirm workspace restore still works.

## Commit messages

Use conventional-commit style: `feat: …`, `fix: …`, `refactor: …`, `docs: …`, `chore: …`.

## Reporting bugs

Open an issue with your OS and version, Relay version, steps to reproduce, and what you expected instead. For anything security-sensitive, follow [SECURITY.md](./SECURITY.md) instead of filing a public issue.
