# Claude Profile Selector (OmniRoute)

VS Code / Antigravity IDE extension (`v5.2.1`) for live Claude Code model switching via OmniRoute (`http://localhost:20128`).

## Key Files
- `extension.js` — QuickPick popup, commands/shortcuts (`Ctrl+Alt+M/O/H/U/Y/X`), SecretStorage auth, settings persistence, status bar + MarkdownString hover card, alias dedup, utility-model filter.
- `proxy.js` — Workspace-isolated hot-swap proxy (`127.0.0.1:20130/workspace/<id>`), `cancelActive()`, idle timeout (`90s`, HTTP `504`, no replay).
- `usage.js` — Streaming/JSON response observer (tokens, response model, safe error diagnoses, `499` cancellation).
- `insights.js` — Pricing/cost estimates, context bar, task suggestions, history formatting.
- `media/*.svg` — 14 colored 24×24 icon tiles.
- `test/popup.test.js`, `test/selector.test.js` — Node test suite.
- `install.js` — Packages `.vsix` and installs into VS Code / Antigravity IDE.

## Commands
- Syntax check: `node --check extension.js` (and `proxy.js`, `usage.js`)
- Tests: `npm test` (must pass before packaging)
- Package: `npx vsce package --no-dependencies --out claude-profile-selector-<ver>.vsix`
- Install (Antigravity IDE): `antigravity-ide --install-extension <vsix> --force`

## Conventions
- Zero external runtime npm dependencies (`devDependencies: {}`).
- Native VS Code QuickPick popup only — no heavy webviews.
- Never overwrite malformed JSON settings files; validate before atomic rename.
- Never log, commit, or write API keys to workspace files; use `SecretStorage`.
- Run `Grep` before `Read`; read targeted line ranges only.
