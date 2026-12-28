# Claude Code Model Selector (OmniRoute) 🔀

An unofficial, powerful VS Code extension that integrates directly with **OmniRoute** to bring 300+ AI models straight into Claude Code via your VS Code status bar. 

No more manually editing `.claude/settings.json` — switch models with a single click and let OmniRoute handle the complex routing, API keys, and failovers.

![OmniRoute Model Selector](https://github.com/rampyar/claude-profile-selector/raw/HEAD/icon.png)

## Quick navigation in 5.0

Press **Ctrl+Alt+M** (Cmd+Alt+M on macOS) or click the status bar. Star a model to pin it. Favorites and six recent selections are saved per workspace. Smart routing lists available Auto routes for coding, debugging, edits, and chat. These are fixed task hints, so no prompts are sent to a recommendation service.

The popup takes visual cues from [OmniRoute’s Usage screen](https://github.com/cheaper-inference/OmniRoute/blob/main/docs/screenshots/MainOmniRoute-dark.png). Its background and type follow the editor theme. The chart opens the latest request, the clock shows up to 30 requests for this editor session, and the pulse icon groups reported model health by provider. Health refreshes when you open or refresh the picker. The status bar shows the returned model, estimated context left and completion time when available.

The proxy stops a request after 90 seconds of network inactivity. Change `claudeProfileSelector.idleTimeoutSeconds` and reload to adjust this. A timeout does not replay your message. If the local gateway refuses a connection, choose **Start OmniRoute** to launch OmniRoute Desktop on Windows at port 20128. You can also run **Claude: Start OmniRoute**. The readiness check stops after startup.

Costs use reported usage and catalog rates. Missing prices remain unknown. The extension never edits pricing records, budget limits or accounting history in OmniRoute. If OmniRoute blocks a request over missing pricing, review the provider and model in the gateway.

## Features 🌟

- **Live Model Fetching**: Dynamically reads all available models from your local OmniRoute instance (`http://localhost:20128`).
- **Smart OmniRoute Combos (`auto/*`)**: First-class support for OmniRoute's `auto/*` routing models. Just pick `auto/best-coding` or `auto/pro-coding`, and let the gateway pick the best, cheapest, or fastest provider automatically.
- **Background Health Status**: Reads live model health/cooldown states from OmniRoute 3.8+'s zero-cost `/v1/models/health` endpoint (`✅` OK, `⏳ cooling`) when you open the picker.
- **Pricing** displays input and output rates per million tokens when the gateway supplies them.
- **Provider Categorization**: Models are grouped by provider (Auto, AGY/Antigravity, Auggie, AgentRouter, Kiro, ChatGPT, Codex, Cursor, DeepSeek, OpenAI, OpenRouter, GitHub, NVIDIA, DuckDuckGo, etc.).
- **API Key Auth Support**: Compatible with OmniRoute 3.8+ (`REQUIRE_API_KEY=true`). Store your key securely via **Claude: Set OmniRoute API Key** (VS Code `SecretStorage`), or let the extension read `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` / `OMNIROUTE_API_KEY` from `.claude/settings.local.json`, `~/.claude/settings.json`, or your environment.
- **Live routing** starts a workspace proxy in trusted folders by default.
- **Non-Destructive**: Safely merges your selections into `.claude/settings.local.json`, preserving your auth tokens and other environment variables, while setting `CLAUDE_CODE_AUTO_COMPACT_WINDOW` / `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to match OmniRoute 3.8+'s window rules.

## Requirements 📋

1. You must be running [OmniRoute](https://github.com/omniroute/omniroute) locally (default port `20128`) or remotely.
2. When `REQUIRE_API_KEY=true` (OmniRoute 3.8+ default), provide an active API key from your OmniRoute Dashboard via **Claude: Set OmniRoute API Key** or `ANTHROPIC_AUTH_TOKEN`.

## Quick Start 🚀

1. **Install OmniRoute**: `npm install -g omniroute`
2. **Start OmniRoute**: Run `omniroute` in your terminal.
3. **Configure Auth (OmniRoute 3.8+)**: Run `Claude: Set OmniRoute API Key` in VS Code (or set `ANTHROPIC_AUTH_TOKEN` in `.claude/settings.local.json` or `OMNIROUTE_API_KEY` in your shell).
   ```json
   {
     "env": {
       "ANTHROPIC_BASE_URL": "http://localhost:20128",
       "ANTHROPIC_AUTH_TOKEN": "<your-omniroute-dashboard-key>",
       "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"
     }
   }
   ```
4. **Use the Picker**: Click the model name in your VS Code status bar, or run **Claude: Select Model (OmniRoute)**.

## Live chat routing

Open a trusted folder and click the status bar route or run **Claude: Select Model (OmniRoute)**. The native popup shows 40 models per page. Type to search the full catalog by ID, name, provider, or tags such as `reasoning` and `free`. Use the arrows to browse pages, the chart for usage, the key to set credentials, and refresh to reload the catalog. Press Enter to select or Escape to close.

Select an Auto entry to delegate the individual model choice to OmniRoute. A named model requests that specific ID. The gateway sees the selection when the next request arrives. An in-flight reply continues on its original route. Claude Code's own model label may still show its initial choice.

The extension starts a local proxy in the editor for each trusted workspace. Stop older standalone proxies before upgrading. If the preferred port is busy, the extension remembers another local port. Select a route and restart Claude Code once after the address changes. Keep the editor open while using that address. For direct connections set `useProxy` to `never` and select again. The standalone `node proxy.js` remains available for independent clients without popup usage statistics.

The editor proxy applies the saved OmniRoute key to supported workspace requests, overriding client credentials. It listens on loopback. Use only on trusted machines. The first workspace folder determines the route for all its open chats, including background requests. Set `writeGlobalSettings` to false to avoid changing the global model.

The chart button displays the latest observed workspace request. Remaining context is an estimate based on the reported context window less input, cache reads, cache writes and output. Rate-limit tokens are separate from context and account balance. Missing metadata is displayed as unavailable. Response model names are shown only when reported. The proxy keeps usage in memory and does not save prompts or responses.

## Smart Routing Models (`auto/*`)

OmniRoute features an advanced "Combo Engine". We highly recommend using these in the **Auto** section of the picker:

- `auto/best-coding` - OmniRoute routes to the absolute best coding model currently available.
- `auto/pro-coding` - Professional grade coding with automatic fallback.
- `auto/coding:free` - Connects you to the best **free tier** coding model available.
- `auto/claude-opus` - Routes you to the best provider for Claude Opus.

Fallback behavior depends on your OmniRoute configuration and which providers are available.

## Commands & Shortcuts ⌨️

| Shortcut (Win/Linux · macOS) | Command | Action |
|---|---|---|
| `Ctrl+Alt+M` · `Cmd+Alt+M` | `Claude: Select Model (OmniRoute)` | Open the model picker (or return from a subview) |
| `Ctrl+Alt+O` · `Cmd+Alt+O` | `Claude: OmniRoute Connection Status` | Show gateway, proxy, and API key status + actions |
| `Ctrl+Alt+H` · `Cmd+Alt+H` | `Claude: Provider Health` | Show provider health counts |
| `Ctrl+Alt+U` · `Cmd+Alt+U` | `Claude: Token Usage Overview` | Show latest request tokens, cost, and context left |
| `Ctrl+Alt+Y` · `Cmd+Alt+Y` | `Claude: Usage History` | Show the last 30 workspace requests (persisted across reloads) |
| `Ctrl+Alt+X` · `Cmd+Alt+X` | `Claude: Cancel Active Request` | Immediately abort hung/in-flight proxy requests (`499`, no replay) |
| — | `Claude: Start OmniRoute` | Launch local OmniRoute Desktop on port `20128` |
| — | `Claude: Refresh Model List` | Force a fresh catalog fetch from OmniRoute |
| — | `Claude: Show Current Model` | Display the active model and routing mode |
| — | `Claude: Set OmniRoute API Key` | Store (or clear) your key in VS Code SecretStorage |

## Extension Settings ⚙️

- `claudeProfileSelector.baseUrl` (default: `http://localhost:20128`) - Root OmniRoute URL (no `/v1`).
- `claudeProfileSelector.proxyPort` (default: `20130`) - Hot-swap proxy port.
- `claudeProfileSelector.useProxy` (default: `auto`) - `auto` | `always` | `never`.
- `claudeProfileSelector.writeGlobalSettings` (default: `true`) - Also update `model` in `~/.claude/settings.json`.
- `claudeProfileSelector.idleTimeoutSeconds` (default: `90`) - Seconds without network activity before the proxy stops a stalled request.
- `claudeProfileSelector.healthCheck` (default: `true`) - Fetch live health/cooldown states from `/v1/models/health`.

---

*Note: This extension is for use with OmniRoute and Claude Code. It is not affiliated with Anthropic.*
