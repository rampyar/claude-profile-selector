# Changelog

## [5.3.0]
- Maintainability refactor (no behavior change): split the monolithic `extension.js` into focused modules under `lib/` (`config`, `auth`, `http`, `catalog`, `settings`, `ui/popup`, `ui/status`) while keeping the same commands, proxy, and `_internal` test exports.

## [5.2.1]
- Filtered out GitHub Copilot's internal utility/search agents (`copilot-search-*`, `exec-agent-*`, `trajectory-compaction`) from the model picker so they aren't selected as coding models.

## [5.2.0]
- Added live mid-request controls:
  - `Ctrl+Alt+X` (`Cmd+Alt+X`) / `Claude: Cancel Active Request` immediately aborts hung or unwanted in-flight proxy requests (HTTP `499`, no replay).
  - Shows a pending-switch indicator in the status bar (`<in-flight> → next: <selected>`) and hover card whenever you switch models during an active request.
  - Added **Cancel** link in the hover card and **Cancel active request** action in the Connection view when a request is in flight.

## [5.1.0]
- Upgraded the native popup home window and all subviews with a cohesive colored OmniRoute SVG tile system (`auto`, `free`, `thinking`, `model`, `online`, `offline`, `cost`, `context`, `connection`).
- Added color-coded pricing/capability/context pills, crisp section headings, active route highlights, colorful popup titles, and OmniRoute peach/error/warning status bar accents (still zero heavy webviews).
- Shortened proxy addresses in the Connection view to match the clean hover card.

## [5.0.4]
- Upgraded the status bar hover card to a rich `MarkdownString` layout with aligned metrics, shortened proxy URL (no 64-character workspace hash wrap), theme icons, and clickable command links for Models, Connection, Health, Usage, History, and Refresh.

## [5.0.3]
- Deduplicate OmniRoute short-prefix alias entries (e.g. `cua/*`, `ds/*`, `gh/*`, `cinf/*`, `ds-web/*`) in the model picker when their canonical entry exists (`parent` field), while keeping aliases in cache for cost/context lookup and keeping active or favorited aliases visible.

## [5.0.2]
- Persist sanitized workspace usage history and latest request stats across editor reloads (up to 30 requests, no prompts or secrets).
- Fall back to the latest recorded entry for the selected route in Usage Overview when switching back to a previously used route.
- Ignore local `.claude/` and `.codex/` directories in `.gitignore`.

## [5.0.1]
- Add dedicated commands and keyboard shortcuts for every popup view: `Ctrl+Alt+O` (Connection), `Ctrl+Alt+H` (Provider Health), `Ctrl+Alt+U` (Token Usage Overview), and `Ctrl+Alt+Y` (Usage History), alongside `Ctrl+Alt+M` (Select Model).
- Add a Connection status view showing OmniRoute gateway, workspace proxy, and API key status with quick actions (Start OmniRoute, Retry, Set API Key, switch views).
- Fix switching views via shortcuts or toolbar buttons while the popup is already open, keep navigation buttons available inside subviews, and keep Connection/Overview/History open when offline.
- Run a lightweight non-blocking `/api/health` check on activation so gateway state updates automatically.

## [5.0.0]
- Add Ctrl+Alt+M, favorites, recent selections, task suggestions, and provider health to the popup.
- Show response models, timing, catalog costs, context usage, and local session history.
- Offer Windows gateway startup after refused connections and bound idle requests without automatic replay.

## [4.4.0]
- Replace the dashboard tab with a native popup that searches the full catalog and displays up to 40 models per page.
- View token estimates, response details, and quota in the same popup. Chat activity no longer updates a webview.

## [4.3.1]
- Explain gateway combo failures even on HTTP 200 streams and pin the selected route.
- Include dashboard and proxy modules in fallback installations.

## [4.3.0]
- Added a searchable dashboard with Auto routes, response model, usage, context estimates and quota.
- Start the workspace proxy inside the extension and apply the saved gateway key to chat requests.
- Normalize Windows drive letters for consistent workspace routing.

## [4.2.0]
- Isolate hot swaps by workspace and check gateway identity in automatic mode.
- Validate and stage settings before replacing files.
- Preserve upstream URL prefixes and handle picker cancellation during loading.
- Restart the updated proxy and reselect your model when upgrading.

## [4.1.0] - 2026-12-28
### Fixed
- **OmniRoute 3.8+ Auth Compatibility (`401 AUTH_002`)**: Added `Authorization: Bearer <key>` support when fetching `/v1/models` and `/v1/models/health`, reading from VS Code `SecretStorage`, workspace `.claude/settings.local.json` (`ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` / `OMNIROUTE_API_KEY`), `~/.claude/settings.json`, or environment variables.
- **Error Handling on Non-2xx Responses**: Proper HTTP status handling (including an interactive **Set API Key** prompt on `401`/`403`).
- **Safe `ANTHROPIC_BASE_URL` Routing**: Added `claudeProfileSelector.useProxy` (`auto` | `always` | `never`, default `auto`) so Claude Code points to `localhost:20130` only when `proxy.js` is running, otherwise directly to OmniRoute (`localhost:20128`). Stopped `activate()` from overwriting `.claude/settings.local.json`.
- **Context Window Sizing**: Applied OmniRoute 3.8+'s `claudeWindowEnv` rule for `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (preferring `max_input_tokens ?? context_length`).
- **Model Filtering & Pricing**: Matched OmniRoute 3.8+'s text-model filtering (`type` allow-list, media/embedding exclusions, `output_modalities`, `no-think/*`) and read `free`/`isFree`/`pricing` metadata directly when available.
- **Hot-Swap Proxy (`proxy.js`)**: Stripped `transfer-encoding` when rewriting buffered JSON bodies, switched watcher to parent directory so atomic renames on Windows always fire, and added `OMNIROUTE_BASE_URL` (HTTP/HTTPS), `PROXY_PORT`, and fallback `OMNIROUTE_API_KEY` support.

### Added
- **Live Health Badges**: Wired up OmniRoute 3.8+'s zero-cost `GET /v1/models/health` endpoint (`✅` OK, `⏳ cooling`) in the model picker.
- **VS Code Settings & Secret Key Command**: Added `Claude: Set OmniRoute API Key` and configuration options (`baseUrl`, `proxyPort`, `useProxy`, `writeGlobalSettings`, `healthCheck`).
- **Updated Provider Groups**: Added labels for current OmniRoute providers (`agy`, `chatgpt`, `codex`/`cx`, `cursor`/`cua`, `deepseek-web`, `kimi-web`, `openai`, `github`/`gh`, `cheaperinference`/`cinf`, `apinex`, `aihorde`, etc.).

## [4.0.0] - 2026-08-27
### Changed
- Converted icon to PNG for Marketplace compliance.
- Added MIT license and improved Marketplace metadata (keywords, categories).
- Prepared for VS Code Marketplace publication.

## [3.0.0] - 2026-08-26
### Added
- **Live Background Health Probing**: Extension now automatically tests models (working ✅, broken ❌, slow ⏳) when you open the picker!
- **Pricing Tags**: Smart model identification to display 🟢 FREE, 🟡 CHEAP, and 🔴 PAID models directly in the selection menu.
- **Provider Categories**: Intelligent section grouping (Antigravity, DuckDuckGo, AgentRouter, etc.).
- **New Icon**: Added a professional, OmniRoute-themed extension icon.
- **Improved Docs**: Added comprehensive README and documentation pages.

### Changed
- Refactored entire extension for speed and live OmniRoute compatibility.
- Re-mapped the `auto/*` routing logic.
- Cache TTL extended to 5 minutes to reduce unnecessary polling to `localhost:20128`.

## [2.0.0] - 2026-08-25
### Changed
- Total extension rewrite to fetch live from OmniRoute's `/v1/models` endpoint.
- Removed hardcoded models.
- Updated to securely read and preserve local workspace `.claude/settings.local.json`.

## [1.0.0] - Initial Release
### Added
- Initial VS Code profile selector for Claude Code.
