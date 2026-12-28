// Claude Code Model Selector – VS Code Extension (OmniRoute 3.8+ compatible)
// Fetches live model list & health status from OmniRoute (default localhost:20128).
// Supports OmniRoute API key auth (REQUIRE_API_KEY=true), pricing & capability
// metadata, claudeWindowEnv context sizing, and optional hot-swap proxy routing.

const vscode = require('vscode');
const insights = require('./insights');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

// ─── Defaults / Constants ─────────────────────────────────────────────────────

const DEFAULT_OMNIROUTE_BASE_URL = 'http://localhost:20128';
const DEFAULT_PROXY_PORT = 20130;
const LOCAL_SETTINGS_SCHEMA = 'https://json.schemastore.org/claude-code-settings.json';
const SECRET_API_KEY_NAME = 'claudeProfileSelector.apiKey';
const NO_AUTH_SENTINEL = 'omniroute-no-auth';

// Shared state file read by proxy.js on every request
const STATE_FILE = path.join(os.homedir(), '.claude', 'omniroute-active-model.json');

const MODEL_CACHE_TTL_MS = 5 * 60_000; // 5 minutes
const PROBE_CACHE_TTL_MS = 5 * 60_000; // 5 minutes

// ─── State ────────────────────────────────────────────────────────────────────

let statusBarItem;
let extensionContext = null;
let currentModelId = null;
let _modelCache = null;
let _modelCacheTime = 0;
let _modelCacheKey = '';

// Health probe cache — Map<modelId, { status, retryAfter?, at }>
const _probeCache = new Map();

// ─── Configuration helpers ────────────────────────────────────────────────────

function normalizeBaseUrl(raw) {
  let s = String(raw || DEFAULT_OMNIROUTE_BASE_URL).trim();
  if (!s) s = DEFAULT_OMNIROUTE_BASE_URL;
  s = s.replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s;
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('claudeProfileSelector');
  const baseUrl = normalizeBaseUrl(cfg.get('baseUrl', DEFAULT_OMNIROUTE_BASE_URL));
  const proxyPort = Number(cfg.get('proxyPort', DEFAULT_PROXY_PORT)) || DEFAULT_PROXY_PORT;
  const useProxy = cfg.get('useProxy', 'auto');
  const writeGlobalSettings = cfg.get('writeGlobalSettings', true);
  const healthCheck = cfg.get('healthCheck', true);
  return { baseUrl, proxyPort, useProxy, writeGlobalSettings, healthCheck };
}

function getProxyBaseUrl(proxyPort) {
  return `http://127.0.0.1:${proxyPort}`;
}

// ─── API key resolution ───────────────────────────────────────────────────────

function readJsonFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    }
  } catch {}
  return null;
}

function cleanKey(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed === NO_AUTH_SENTINEL) return '';
  return trimmed;
}

async function resolveApiKey(workspacePath, context = extensionContext) {
  // 1. VS Code SecretStorage (preferred — never written to git)
  if (context?.secrets) {
    try {
      const secret = cleanKey(await context.secrets.get(SECRET_API_KEY_NAME));
      if (secret) return secret;
    } catch {}
  }

  // 2. Workspace .claude/settings.local.json (and settings.json)
  if (workspacePath) {
    for (const rel of ['settings.local.json', 'settings.json']) {
      const j = readJsonFile(path.join(workspacePath, '.claude', rel));
      const k = cleanKey(
        j?.env?.ANTHROPIC_AUTH_TOKEN ||
        j?.env?.ANTHROPIC_API_KEY ||
        j?.env?.OMNIROUTE_API_KEY
      );
      if (k) return k;
    }
  }

  // 3. Global ~/.claude/settings.json
  const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
  const globalKey = cleanKey(
    globalCfg?.env?.ANTHROPIC_AUTH_TOKEN ||
    globalCfg?.env?.ANTHROPIC_API_KEY ||
    globalCfg?.env?.OMNIROUTE_API_KEY
  );
  if (globalKey) return globalKey;

  // 4. Environment variables
  return cleanKey(
    process.env.OMNIROUTE_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN ||
    process.env.ANTHROPIC_API_KEY
  );
}

// ─── HTTP helper (supports http & https) ──────────────────────────────────────

function httpRequestJson(urlStr, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(new Error(`Invalid OmniRoute URL "${urlStr}": ${e.message}`));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = { Accept: 'application/json', ...headers };
    if (body !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }

    const req = client.request(parsed, { method, headers: reqHeaders, timeout }, (res) => {
      res.setEncoding('utf8');
      res.on('error', reject);
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try {
          json = raw ? JSON.parse(raw) : null;
        } catch {}
        resolve({ statusCode: res.statusCode || 0, headers: res.headers, raw, json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('OmniRoute request timed out'));
    });

    if (body !== null) req.write(body);
    req.end();
  });
}

function buildAuthHeaders(apiKey) {
  if (!apiKey) return {};
  return { Authorization: `Bearer ${apiKey}` };
}

function extractErrorMessage(res) {
  const err = res?.json?.error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err?.message) return String(err.message);
  if (res?.json?.message) return String(res.json.message);
  if (res?.raw && res.raw.length < 200) return res.raw.trim();
  return `HTTP ${res?.statusCode || 'error'}`;
}

// ─── Proxy reachability check ─────────────────────────────────────────────────

function workspaceId(folder) {
  return folder ? crypto.createHash('sha256').update(path.resolve(folder).replace(/^[A-Z]:/, drive => drive.toLowerCase())).digest('hex') : '';
}

const { createProxy } = require('./proxy');
const { remaining } = require('./usage');
let managed, starting, last, gatewayKey, popup;
let contextLookup;
function folderPath() { return vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath; }
function configuredUrl(folder) {
  return folder && readJsonFile(path.join(folder, '.claude', 'settings.local.json'))?.env?.ANTHROPIC_BASE_URL;
}
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}
let online, recovery, lastOffer = 0;
const history = [];
const localGateway = url => /^http:\/\/(localhost|127\.0\.0\.1):20128$/i.test(url);
function preferences(name) {
  return extensionContext?.workspaceState?.get(name, []) || [];
}

async function startGateway() {
  const { baseUrl } = getConfig();
  if (!localGateway(baseUrl) || process.platform !== 'win32') {
    return vscode.window.showWarningMessage('Start OmniRoute on the configured gateway host.');
  }
  if (recovery) return recovery;
  recovery = (async () => {
    const ready = async () => {
      try { return (await httpRequestJson(baseUrl + '/api/health', { timeout: 1500 })).statusCode === 200; }
      catch { return false; }
    };
    if (!await ready()) {
      const exe = path.join(process.env.ProgramFiles, 'OmniRoute', 'OmniRoute.exe');
      if (!fs.existsSync(exe)) throw new Error('OmniRoute Desktop was not found in Program Files.');
      const child = require('child_process').spawn(exe, [], {
        cwd: path.dirname(exe), windowsHide: true, detached: true, stdio: 'ignore'
      });
      await require('events').once(child, 'spawn');
      child.unref();
      const deadline = Date.now() + 45000;
      while (!await ready()) {
        if (Date.now() >= deadline) throw new Error('OmniRoute did not become ready. Check port 20128.');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    online = true;
    repaint();
    return selectModel(true);
  })().catch(err => vscode.window.showErrorMessage(err.message)).finally(() => { recovery = null; });
  return recovery;
}

async function offerRecovery() {
  online = false;
  repaint();
  if (recovery || Date.now() - lastOffer < 15000) return;
  lastOffer = Date.now();
  const canStart = process.platform === 'win32' && localGateway(getConfig().baseUrl);
  const action = await vscode.window.showWarningMessage('OmniRoute is offline. Check the gateway before retrying.',
    canStart ? 'Start OmniRoute' : 'Retry');
  if (action === 'Start OmniRoute') return startGateway();
  if (action === 'Retry') return selectModel(true);
}

const HISTORY_STATE_KEY = 'usageHistory';
const MAX_HISTORY = 30;
function sanitizeStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const keep = ['route', 'status', 'at', 'ms', 'headersMs', 'input', 'output', 'read', 'write',
    'reported', 'resolved', 'quota', 'cost', 'failed', 'reason'];
  const out = {};
  for (const k of keep) {
    if (stats[k] !== undefined && stats[k] !== null) out[k] = stats[k];
  }
  return typeof out.route === 'string' && Number.isFinite(out.at) ? out : null;
}
function saveHistory() {
  return extensionContext?.workspaceState?.update(HISTORY_STATE_KEY, history.slice(0, MAX_HISTORY));
}
function restoreHistory(context) {
  history.length = 0;
  const saved = context?.workspaceState?.get(HISTORY_STATE_KEY, []);
  if (Array.isArray(saved)) {
    for (const item of saved.slice(0, MAX_HISTORY)) {
      const clean = sanitizeStats(item);
      if (clean) history.push(clean);
    }
  }
  last = history[0] || undefined;
}

async function startManaged(config, folder) {
  const id = workspaceId(folder);
  const previous = configuredUrl(folder);
  const saved = typeof previous === 'string' && previous.match(/^http:\/\/127\.0\.0\.1:(\d+)\/workspace\/([a-f0-9]{64})$/);
  const preferred = saved?.[2] === id && extensionContext.workspaceState.get('proxyPort') === Number(saved[1])
    ? Number(saved[1]) : config.proxyPort;
  const server = createProxy({
    baseUrl: config.baseUrl, workspace: id, getKey: () => gatewayKey,
    timeoutMs: vscode.workspace.getConfiguration('claudeProfileSelector').get('idleTimeoutSeconds', 90) * 1000,
    publish(stats) {
      if (!stats.pending) {
        stats.cost = insights.estimate(stats, _modelCache || []);
        const clean = sanitizeStats(stats);
        if (clean) {
          history.unshift(clean);
          if (history.length > MAX_HISTORY) history.pop();
          Promise.resolve(saveHistory()).catch(() => {});
        }
      }
      if (stats.at < (last?.at || 0)) return;
      if (stats.offline) offerRecovery();
      else if (stats.headersMs != null) online = true;
      last = stats;
      repaint();
      // After startup, fetch the context limit only once, without building any UI.
      if (!stats.pending && stats.status === 200 && !_modelCache && !popup && !contextLookup) {
        contextLookup = fetchOmniRouteModels(false, { baseUrl: config.baseUrl, workspacePath: folder })
          .then(() => repaint()).catch(() => {});
      }
    }
  });
  let port;
  try { port = await listen(server, preferred); }
  catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    port = await listen(server, 0);
  }
  const targetUrl = getProxyBaseUrl(port) + '/workspace/' + id;
  managed = { server, targetUrl, baseUrl: config.baseUrl, folder };
  extensionContext.subscriptions.push({ dispose: () => server.close() });
  await extensionContext.workspaceState.update('proxyPort', port);
  return { targetUrl, viaProxy: true };
}
function inFlightRoutes() {
  return managed?.server?.activeRoutes?.() || [];
}

function cancelActiveRequests() {
  const count = managed?.server?.cancelActive?.() || 0;
  repaint();
  if (count > 0) {
    vscode.window.showInformationMessage(`Cancelled ${count} active OmniRoute request${count === 1 ? '' : 's'}.`);
  } else {
    vscode.window.showInformationMessage('No active OmniRoute request to cancel.');
  }
  return count;
}

function activeStats(id) {
  const entry = last?.route === id ? last : history.find(s => s.route === id);
  if (!entry) return {};
  const actual = entry.resolved || entry.reported;
  const limit = getContextWindow(_modelCache?.find(m => m.id === actual)) || getContextWindow(_modelCache?.find(m => m.id === id));
  return { ...entry, limit, left: remaining(entry, limit) };
}
function repaint() {
  const folder = folderPath();
  const id = readCurrentModel(folder);
  const url = configuredUrl(folder);
  const live = getConfig().useProxy !== 'never' && !!managed && managed.targetUrl === url && managed.server.listening;
  updateStatusBar(id, null, url, live);
  popup?.updateUsage(id);
}

async function resolveTargetBaseUrl(config, folder) {
  const direct = { targetUrl: config.baseUrl, viaProxy: false };
  if (config.useProxy === 'never') return direct;
  if (extensionContext && folder && vscode.workspace.isTrusted) {
    if (managed) {
      if (managed.baseUrl !== config.baseUrl || managed.folder !== folder) throw new Error('Reload the editor to switch gateways.');
      return { targetUrl: managed.targetUrl, viaProxy: true };
    }
    if (!starting) starting = startManaged(config, folder).finally(() => { starting = null; });
    return starting;
  }
  const root = getProxyBaseUrl(config.proxyPort);
  const id = workspaceId(folder);
  const proxy = { targetUrl: id ? root + '/workspace/' + id : root, viaProxy: true };
  if (config.useProxy === 'always') return proxy;
  try {
    const res = await httpRequestJson(root + '/_selector/status', { timeout: 600 });
    const expected = crypto.createHash('sha256').update(new URL(config.baseUrl).href).digest('hex');
    if (res.statusCode === 200 && res.json?.selector === 1 && res.json.gateway === expected) return proxy;
  } catch {}
  return direct;
}

const ALLOWED_MODEL_TYPES = new Set(['chat', 'text', 'language', 'llm', 'model']);
const UNSUPPORTED_ID_PATTERNS = [
  /(^|[/_-])(image|img|video|veo|seedance|audio|speech|voice|tts|stt|whisper)([/_-]|$)/,
  /(^|[/_-])(embedding|embeddings|embed|rerank|moderation|transcription)([/_-]|$)/,
];
const NON_TEXT_MODALITY = /^(image|video|audio)$/;

/**
 * Filter OmniRoute /v1/models entries to Claude-Code-compatible text models.
 * Mirrors OmniRoute 3.8+'s own `isCodexCompatibleTextModel` rules while also
 * skipping `no-think/*` duplicates.
 */
function isCompatibleTextModel(model) {
  if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id.trim()) {
    return false;
  }
  const id = model.id.toLowerCase();
  if (id.startsWith('no-think/')) return false;

  const type = typeof model.type === 'string' ? model.type.toLowerCase() : '';
  if (type && !ALLOWED_MODEL_TYPES.has(type)) return false;

  if (UNSUPPORTED_ID_PATTERNS.some((re) => re.test(id) || (type && re.test(type)))) {
    return false;
  }

  if (Array.isArray(model.output_modalities) && model.output_modalities.length > 0) {
    const outs = model.output_modalities.map((v) => String(v).toLowerCase());
    if (outs.some((v) => NON_TEXT_MODALITY.test(v))) return false;
    if (!outs.includes('text')) return false;
  }

  return true;
}

class OmniRouteHttpError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'OmniRouteHttpError';
    this.statusCode = statusCode;
  }
}

async function fetchOmniRouteModels(forceRefresh = false, opts = {}) {
  const baseUrl = normalizeBaseUrl(opts.baseUrl || getConfig().baseUrl);
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : await resolveApiKey(opts.workspacePath);
  const cacheKey = `${baseUrl}|${crypto.createHash('sha256').update(apiKey || '').digest('hex')}`;
  const now = Date.now();

  if (!forceRefresh && _modelCache && _modelCacheKey === cacheKey && (now - _modelCacheTime) < MODEL_CACHE_TTL_MS) {
    return _modelCache;
  }

  const res = await httpRequestJson(`${baseUrl}/v1/models`, {
    headers: buildAuthHeaders(apiKey),
    timeout: 10000,
  });

  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new OmniRouteHttpError(extractErrorMessage(res), res.statusCode);
  }

  const payload = res.json;
  const all = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.models) ? payload.models : null));

  if (!Array.isArray(all)) {
    throw new Error('Unexpected /v1/models response format from OmniRoute');
  }

  const models = all.filter(isCompatibleTextModel);
  _modelCache = models;
  _modelCacheTime = Date.now();
  _modelCacheKey = cacheKey;
  return models;
}

/**
 * Fetch zero-cost live model health/cooldown states from OmniRoute 3.8+'s
 * `GET /v1/models/health` endpoint. Returns a Map<modelId, { state, retryAfter? }>.
 */
async function fetchModelHealth({ baseUrl, apiKey } = {}) {
  const root = normalizeBaseUrl(baseUrl || getConfig().baseUrl);
  const map = new Map();
  try {
    const res = await httpRequestJson(`${root}/v1/models/health`, {
      headers: buildAuthHeaders(apiKey),
      timeout: 5000,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) return map;
    const rows = Array.isArray(res.json?.data) ? res.json.data : [];
    for (const row of rows) {
      if (!row?.id) continue;
      map.set(row.id, {
        state: row.state || 'unknown',
        retryAfter: typeof row.retry_after === 'number' ? row.retry_after : null,
      });
    }
  } catch {}
  return map;
}

/**
 * Active probe fallback for a single model via POST /v1/messages.
 * Results are cached for PROBE_CACHE_TTL_MS.
 */
async function probeModel(modelId, apiKey, baseUrl) {
  const now = Date.now();
  const cached = _probeCache.get(modelId);
  if (cached && (now - cached.at) < PROBE_CACHE_TTL_MS) {
    return cached.status;
  }

  const root = normalizeBaseUrl(baseUrl || getConfig().baseUrl);
  const body = JSON.stringify({
    model: modelId,
    max_tokens: 1,
    messages: [{ role: 'user', content: 'hi' }],
  });

  try {
    const res = await httpRequestJson(`${root}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...buildAuthHeaders(apiKey),
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
      },
      body,
      timeout: 12000,
    });
    const status = res.statusCode >= 200 && res.statusCode < 400 ? 'ok' : 'error';
    _probeCache.set(modelId, { status, at: Date.now() });
    return status;
  } catch (err) {
    const status = /timed out/i.test(err?.message || '') ? 'slow' : 'error';
    _probeCache.set(modelId, { status, at: Date.now() });
    return status;
  }
}

function healthBadge(health) {
  if (!health) return '';
  const state = typeof health === 'string' ? health : health.state;
  if (state === 'ok' || state === 'healthy') return '✅';
  if (['cooling','rate_limited','cooldown'].includes(state)) {
    const secs = typeof health === 'object' && health.retryAfter ? ` ${health.retryAfter}s` : '';
    return `⏳ cooling${secs}`;
  }
  if (state === 'slow') return '$(watch) Slow';
  if (['error','unavailable','offline','down'].includes(state)) return '$(warning) Unavailable';
  return '';
}

// ─── Group / label logic ──────────────────────────────────────────────────────

// Logical section order — "Auto" always first (OmniRoute decides provider)
const SECTION_ORDER = [
  'auto',
  'agy',
  'antigravity',
  'auggie',
  'agentrouter',
  'kiro',
  'kr',
  'chatgpt',
  'codex',
  'cx',
  'cursor',
  'cursor-api',
  'cua',
  'deepseek',
  'ds',
  'deepseek-web',
  'kimi-web',
  'openai',
  'openrouter',
  'github',
  'gh',
  'nvidia',
  'cheaperinference',
  'cinf',
  'duckduckgo-web',
  'ddgw',
  'chipotle',
  'pepper',
  'opencode',
  'oc',
  'mimocode',
  'mmcode',
  'mcode',
  'theoldllm',
  'tllm',
  'apinex',
  'aihorde',
  'bilibili',
  'veoaifree-web',
];

const SECTION_LABELS = {
  'auto':             '🔀 Auto (OmniRoute decides provider)',
  'agy':              '⚡ Antigravity (AGY)',
  'antigravity':      '⚡ Antigravity',
  'auggie':           '🔮 Auggie',
  'agentrouter':      '🤖 AgentRouter',
  'kiro':             '🎯 Kiro',
  'kr':               '🎯 Kiro',
  'chatgpt':          '💬 ChatGPT',
  'codex':            '🧩 Codex',
  'cx':               '🧩 Codex',
  'cursor':           '🖱️ Cursor',
  'cursor-api':       '🖱️ Cursor API',
  'cua':              '🖱️ Cursor',
  'deepseek':         '🐋 DeepSeek',
  'ds':               '🐋 DeepSeek',
  'deepseek-web':     '🐋 DeepSeek Web',
  'kimi-web':         '🌙 Kimi Web',
  'openai':           '✨ OpenAI',
  'openrouter':       '🌐 OpenRouter',
  'github':           '🐙 GitHub',
  'gh':               '🐙 GitHub',
  'nvidia':           '🟢 NVIDIA',
  'cheaperinference': '💸 CheaperInference',
  'cinf':             '💸 CheaperInference',
  'duckduckgo-web':   '🦆 DuckDuckGo Web',
  'ddgw':             '🦆 DuckDuckGo Web',
  'chipotle':         '🌯 Chipotle / Pepper',
  'pepper':           '🌯 Chipotle / Pepper',
  'opencode':         '💻 OpenCode',
  'oc':               '💻 OpenCode',
  'mimocode':         '🦜 MimoCode',
  'mmcode':           '🦜 MimoCode',
  'mcode':            '🦜 MimoCode',
  'theoldllm':        '📜 TheOldLLM',
  'tllm':             '📜 TheOldLLM',
  'apinex':           '🔌 APINex',
  'aihorde':          '🤝 AI Horde',
  'bilibili':         '📺 Bilibili',
  'veoaifree-web':    '🎬 Veo (Free)',
};

function modelProvider(model) {
  return String(model.provider || model.owned_by || '').trim();
}

function sectionKey(model) {
  const owned = String(model.owned_by || '').toLowerCase();
  const id = String(model.id || '');
  if (owned === 'combo' || id.startsWith('auto/')) return 'auto';
  return modelProvider(model).toLowerCase() || 'other';
}

function displayName(model) {
  let name = typeof model.name === 'string' ? model.name : '';

  // Strip leading "provider/" prefix from name field
  name = name.replace(/^[a-z0-9_.-]+\//i, '');

  if (!name || name === model.id) {
    const parts = String(model.id || '').split('/');
    const base = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
    name = base
      .replace(/-/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  return name.trim() || model.id;
}

function getContextWindow(model) {
  const candidates = [
    model?.contextWindowOverride,
    model?.max_input_tokens,
    model?.context_length,
    model?.inputTokenLimit,
    model?.contextWindow,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * Compute Claude Code window env vars using OmniRoute 3.8+'s `claudeWindowEnv` rule:
 * - >= 200k (or unknown): CLAUDE_CODE_AUTO_COMPACT_WINDOW = "190000"
 * - < 200k: CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(window), and compact at 85% if >= 100k
 */
function buildClaudeWindowEnv(contextWindow) {
  const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '190000' };
  const windowTokens = Math.floor(Number(contextWindow));
  if (windowTokens > 0 && windowTokens < 200_000) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(windowTokens);
    const compact = Math.floor(windowTokens * 0.85);
    if (compact >= 100_000) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(compact);
    else delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  }
  return env;
}

/**
 * Determine pricing tag for a model using OmniRoute 3.8+ metadata first
 * (`free`, `isFree`, `pricing`), then falling back to ID/provider heuristics.
 */
function getPricingTag(model) {
  const id = String(model.id || '').toLowerCase();
  const provider = modelProvider(model).toLowerCase();

  // 1. Explicit free flags from OmniRoute 3.8+ catalog
  if (model.free === true || model.isFree === true) {
    return { tag: 'FREE', badge: '🟢 FREE' };
  }

  // 2. Pricing object (either { input, output } or OpenRouter { prompt, completion })
  const p = model.pricing;
  if (p && typeof p === 'object') {
    const rawIn = p.input ?? p.prompt;
    const rawOut = p.output ?? p.completion;
    if (rawIn !== undefined && rawOut !== undefined) {
      const nIn = Number(rawIn);
      const nOut = Number(rawOut);
      if (Number.isFinite(nIn) && Number.isFinite(nOut)) {
        if (nIn === 0 && nOut === 0) return { tag: 'FREE', badge: '🟢 FREE' };
        // Numeric input/output are per-1M tokens; OpenRouter prompt/completion are per-token
        const perMillionIn = p.prompt !== undefined ? nIn * 1_000_000 : nIn;
        if (perMillionIn > 0 && perMillionIn <= 0.5) {
          return { tag: 'CHEAP', badge: '🟡 CHEAP' };
        }
        if (perMillionIn > 0.5) {
          return { tag: 'PAID', badge: '🔴 PAID' };
        }
      }
    }
  }

  // 3. Heuristic signals for auto/* and unpriced entries
  if (
    id.endsWith(':free') ||
    id.includes('best-free') ||
    id.includes('/free') ||
    id.includes('offline') ||
    provider === 'duckduckgo-web' ||
    provider === 'ddgw' ||
    provider === 'aihorde'
  ) {
    return { tag: 'FREE', badge: '🟢 FREE' };
  }

  if (id.endsWith(':cheap') || id.includes('cheap') || id === 'auto/thrifty') {
    return { tag: 'CHEAP', badge: '🟡 CHEAP' };
  }

  if (id.startsWith('auto/pro-') || id.endsWith(':pro')) {
    return { tag: 'PAID', badge: '🔴 PAID' };
  }

  return { tag: 'PAID', badge: '🔴 PAID' };
}

function hasThinkingSupport(model) {
  if (model.capabilities?.reasoning === true && model.capabilities?.supportsThinking !== false) {
    return true;
  }
  if (model.supports_reasoning === true) return true;
  if (Array.isArray(model.capabilities?.effort_tiers) && model.capabilities.effort_tiers.length > 0) {
    return true;
  }
  return false;
}

const PAGE_SIZE = 40;
const tile = icon => vscode.Uri.file(path.join(__dirname, 'media', icon + '.svg'));


/**
 * Drop duplicate short-prefix alias entries (e.g. `cua/x` when `cursor-api/x`
 * exists with the same `owned_by`, or `gh/x` when `github/x` exists with
 * `parent: "gh/x"`), while keeping any ID in `keepIds` (active / favorites).
 */
function dedupeModelAliases(models, keepIds = new Set()) {
  const aliasIds = new Set();
  const canonicalByOwnerAndSlug = new Set();
  for (const m of models) {
    if (!m || typeof m.id !== 'string') continue;
    if (typeof m.parent === 'string' && m.parent && m.parent !== m.id) {
      aliasIds.add(m.parent);
    }
    const slash = m.id.indexOf('/');
    const owner = typeof m.owned_by === 'string' ? m.owned_by.toLowerCase() : '';
    if (slash > 0 && owner && m.id.slice(0, slash).toLowerCase() === owner) {
      canonicalByOwnerAndSlug.add(`${owner}\0${m.id.slice(slash + 1).toLowerCase()}`);
    }
  }
  return models.filter(m => {
    if (!m || typeof m.id !== 'string') return false;
    if (keepIds.has(m.id)) return true;
    if (aliasIds.has(m.id)) return false;
    const slash = m.id.indexOf('/');
    const owner = typeof m.owned_by === 'string' ? m.owned_by.toLowerCase() : '';
    if (slash > 0 && owner) {
      const pfx = m.id.slice(0, slash).toLowerCase();
      if (pfx !== owner && canonicalByOwnerAndSlug.has(`${owner}\0${m.id.slice(slash + 1).toLowerCase()}`)) {
        return false;
      }
    }
    return true;
  });
}

// Keep the complete search index in the extension host. Only send one page to the editor.
function indexModels(models, activeModelId, favorites = [], recent = []) {
  const keepIds = new Set([activeModelId, ...favorites].filter(Boolean));
  const groups = new Map();
  let active;
  for (const model of dedupeModelAliases(models, keepIds)) {
    const provider = sectionKey(model);
    const name = displayName(model);
    const price = insights.rates(model) ? getPricingTag(model) : { tag: 'unpriced' };
    const thinking = hasThinkingSupport(model);
    const search = [model.id, name, provider, SECTION_LABELS[provider], price.tag,
      thinking ? 'thinking reasoning' : ''].join(' ').toLowerCase();
    const entry = { model, provider, name, price, thinking, search };
    if (model.id === activeModelId) {
      active = entry;
      continue;
    }
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(entry);
  }
  const keys = [...SECTION_ORDER, ...[...groups.keys()].filter(k => !SECTION_ORDER.includes(k)).sort()];
  const ordered = active ? [active] : [];
  const entries = new Map();
  for (const key of keys) for (const entry of groups.get(key) || []) entries.set(entry.model.id, entry);
  function pin(ids, section) {
    for (const id of ids) {
      const entry = entries.get(id);
      if (!entry) continue;
      entry.section = section;
      ordered.push(entry);
      entries.delete(id);
    }
  }
  pin(favorites, 'Favorites');
  pin(recent, 'Recent');
  pin(insights.suggestions.keys(), 'Smart routing');
  ordered.push(...entries.values());
  return ordered;
}

function searchModels(index, query) {
  const text = query.trim().toLowerCase();
  if (!text) return index;
  const words = text.split(/\s+/);
  const matches = index.filter(entry => words.every(word => entry.search.includes(word)));
  const exact = matches.findIndex(entry => entry.model.id.toLowerCase() === text);
  if (exact > 0) matches.unshift(...matches.splice(exact, 1));
  return matches;
}

function formatCtx(tokens) {
  if (!tokens) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function modelTile(active, star, provider, priceTag, thinking) {
  if (active) return tile('route');
  if (star) return tile('favorite');
  if (provider === 'auto') return tile('auto');
  if (priceTag === 'FREE') return tile('free');
  if (thinking) return tile('thinking');
  return tile('model');
}

function prettyPrice(model) {
  const raw = insights.priceLabel(model);
  if (raw === 'Free') return '🟢 Free';
  if (raw === 'Varies by provider') return '🟣 Varies by provider';
  if (raw === 'Price unavailable') return '⚪ Price unavailable';
  return '💰 ' + raw;
}

const SECTION_HEADINGS = {
  'Current route': '● CURRENT ROUTE',
  'Favorites': '⭐ FAVORITES',
  'Recent': '🕘 RECENT',
  'Smart routing': '🔀 SMART ROUTING',
};

function buildQuickPickItems(matches, activeId, health, offset = 0, favorites = []) {
  const items = [];
  let group;
  for (const { model, provider, name, section: pinned, thinking, price } of matches.slice(offset, offset + PAGE_SIZE)) {
    const active = model.id === activeId;
    const rawSection = active ? 'Current route' : pinned || SECTION_LABELS[provider] || provider.toUpperCase();
    const section = SECTION_HEADINGS[rawSection] || rawSection;
    if (group !== section) {
      items.push({ label: section, kind: vscode.QuickPickItemKind.Separator });
      group = section;
    }
    const contextWindow = getContextWindow(model);
    const badge = healthBadge(health.get(model.id));
    const star = favorites.includes(model.id);
    const hint = insights.suggestions.get(model.id);
    items.push({
      label: active ? `${name}  •  ACTIVE` : name,
      iconPath: modelTile(active, star, provider, price?.tag, thinking),
      buttons: [{ iconPath: star ? tile('favorite') : new vscode.ThemeIcon('star-empty'),
        tooltip: star ? 'Remove from favorites' : 'Add to favorites' }],
      description: [model.id, badge].filter(Boolean).join('  '),
      detail: [
        hint ? `💡 ${hint}` : '',
        prettyPrice(model),
        thinking ? '🧠 Reasoning' : '',
        contextWindow ? `📐 ${formatCtx(contextWindow)}` : '',
      ].filter(Boolean).join('   ·   '),
      alwaysShow: true,
      modelId: model.id,
      contextWindow,
    });
  }
  return items;
}

function usageItems(id, stats) {
  const number = value => value == null ? 'Unavailable' : value.toLocaleString();
  const model = stats.resolved || stats.reported;
  const status = !stats.at ? 'No request observed for this route' :
    [new Date(stats.at).toLocaleTimeString(), 'HTTP ' + stats.status,
      stats.failed ? '🔴 Failed' : stats.pending ? '🟡 Streaming' : '🟢 Complete'].join('  ·  ');
  const limit = stats.limit || getContextWindow(_modelCache?.find(m => m.id === id));
  return [
    { label: '$(arrow-left) Back to models' },
    { label: id || 'No route selected', iconPath: stats.failed ? tile('offline') : stats.at ? tile('online') : tile('connection'), description: status, detail: stats.reason },
    { label: 'Response model', iconPath: model && !(model === id && id.startsWith('auto/')) ? tile('route') : tile('auto'), description: model && !(model === id && id.startsWith('auto/')) ? model : 'Not reported' },
    { label: 'Estimated context left', iconPath: tile('context'), description: number(stats.left), detail: 'Context limit · ' + number(limit) },
    { label: 'Performance', iconPath: tile('health'), description: [insights.seconds(stats.ms), stats.headersMs == null ? '' : insights.seconds(stats.headersMs) + ' to headers'].filter(Boolean).join('  ·  ') || 'Unavailable',
      detail: insights.contextBar(stats) || undefined },
    { label: 'Estimated cost', iconPath: tile('cost'), description: insights.costLabel(stats.cost ?? insights.estimate(stats, _modelCache || [])), detail: 'Catalog estimate only · Budget enforced by OmniRoute' },
    { label: 'Input and output', iconPath: tile('graph'), description: number(stats.input) + ' in  ·  ' + number(stats.output) + ' out' },
    { label: 'Cache tokens', iconPath: tile('history'), description: number(stats.read) + ' read  ·  ' + number(stats.write) + ' written' },
    { label: 'Rate limit remaining', iconPath: tile('free'), description: number(stats.quota), detail: 'Tokens reported by the gateway' },
  ];
}

// ─── Read/write settings ──────────────────────────────────────────────────────

function readCurrentModel(workspacePath) {
  if (workspacePath) {
    const j = readJsonFile(path.join(workspacePath, '.claude', 'settings.local.json'));
    const m = j?.model || j?.env?.ANTHROPIC_MODEL;
    if (m) return m;
  }
  const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
  return globalCfg?.model || null;
}

function loadSettings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch {}
  if (!isObject(data) || ('env' in data && !isObject(data.env))) {
    throw new Error('Invalid JSON settings or env object in ' + file + '. Fix the file and retry.');
  }
  return data;
}

// Validate all settings and stage all writes before replacing any file.
function saveFiles(entries) {
  const staged = [];
  try {
    for (const [file, data] of entries) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + crypto.randomUUID() + '.tmp';
      if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) {
        throw new Error('Expected a regular file at ' + file);
      }
      staged.push([tmp, file]);
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    }
    for (const [tmp, file] of staged) fs.renameSync(tmp, file);
  } finally {
    for (const [tmp] of staged) fs.rmSync(tmp, { force: true });
  }
}

async function applyModel(modelId, workspacePath, opts = {}) {
  try {
    const config = opts.config || getConfig();
    const { targetUrl, viaProxy } = await resolveTargetBaseUrl(config, workspacePath);
    const windowEnv = buildClaudeWindowEnv(opts.contextWindow);

    const files = [];
    if (!workspacePath && !config.writeGlobalSettings) {
      throw new Error('Open a workspace or enable writeGlobalSettings.');
    }
    if (workspacePath) {
      const dir = path.join(workspacePath, '.claude');
      const file = path.join(dir, 'settings.local.json');


      const existing = loadSettings(file);
      const nextEnv = {
        ...(existing.env || {}),
        ANTHROPIC_BASE_URL: targetUrl,
        ANTHROPIC_MODEL: modelId,
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
      };

      // Match OmniRoute 3.8+'s window env ownership (clear stale max key when >= 200k)
      delete nextEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
      delete nextEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
      Object.assign(nextEnv, windowEnv);

      const merged = {
        $schema: existing.$schema || LOCAL_SETTINGS_SCHEMA,
        ...existing,
        env: nextEnv,
        model: modelId,
      };

      files.push([file, merged]);
    }

    // ── Step 3: Global ~/.claude/settings.json (model field only) ───────────────
    if (config.writeGlobalSettings) {
      const globalPath = path.join(os.homedir(), '.claude', 'settings.json');
      files.push([globalPath, { ...loadSettings(globalPath), model: modelId }]);
    }
    if (viaProxy) {
      const state = workspacePath
        ? path.join(path.dirname(STATE_FILE), 'omniroute-workspaces', workspaceId(workspacePath) + '.json')
        : STATE_FILE;
      files.push([state, { model: modelId, updatedAt: new Date().toISOString() }]);
    }
    saveFiles(files);

    return { ok: true, targetUrl, viaProxy };
  } catch (err) {
    vscode.window.showErrorMessage(`Failed to apply model: ${err.message}`);
    return { ok: false, error: err };
  }
}

// ─── API Key command ──────────────────────────────────────────────────────────

async function setApiKeyCommand(context = extensionContext) {
  const input = await vscode.window.showInputBox({
    title: 'OmniRoute API Key',
    prompt: 'Paste your OmniRoute API key (stored securely in VS Code SecretStorage). Leave blank to clear.',
    password: true,
    ignoreFocusOut: true,
  });
  if (input === undefined) return undefined;

  const trimmed = input.trim();
  if (/[^\x21-\x7e]/.test(trimmed)) return vscode.window.showErrorMessage('Invalid API key characters.');
  if (context?.secrets) {
    if (trimmed) {
      await context.secrets.store(SECRET_API_KEY_NAME, trimmed);
      vscode.window.showInformationMessage('✅ OmniRoute API key saved securely.');
    } else {
      await context.secrets.delete(SECRET_API_KEY_NAME);
      vscode.window.showInformationMessage('Cleared stored OmniRoute API key.');
    }
  }
  gatewayKey = trimmed;
  _modelCache = null;
  _probeCache.clear();
  return trimmed;
}

// ─── Main command ─────────────────────────────────────────────────────────────

async function checkGatewayOnline(baseUrl) {
  try {
    const res = await httpRequestJson(normalizeBaseUrl(baseUrl) + '/api/health', { timeout: 1500 });
    return res.statusCode === 200;
  } catch {
    return false;
  }
}

async function selectModel(forceRefresh = false, initialView = false) {
  if (popup) {
    if (initialView === 'models') popup.showModels();
    else if (initialView) popup.openView(initialView);
    popup.qp.show();
    if (forceRefresh) return popup.reload(true);
    return;
  }
  const workspacePath = folderPath();
  const config = getConfig();
  const qp = vscode.window.createQuickPick();
  const shortcut = (win, mac) => process.platform === 'darwin' ? mac : win;
  const button = (icon, tooltip) => ({ iconPath: new vscode.ThemeIcon(icon), tooltip });
  const connectionButton = { iconPath: tile('connection'), tooltip: `OmniRoute connection · Gateway & proxy status (${shortcut('Ctrl+Alt+O', 'Cmd+Alt+O')})` };
  const usage = { iconPath: tile('graph'), tooltip: `Usage overview · Tokens, cost and response model (${shortcut('Ctrl+Alt+U', 'Cmd+Alt+U')})` };
  const recentUsage = { iconPath: tile('history'), tooltip: `Usage history · Last 30 workspace requests (${shortcut('Ctrl+Alt+Y', 'Cmd+Alt+Y')})` };
  const healthButton = { iconPath: tile('health'), tooltip: `Provider health · Latest model snapshot (${shortcut('Ctrl+Alt+H', 'Cmd+Alt+H')})` };
  function providerHealth() {
    const providers = new Map();
    for (const entry of index) {
      const state = health.get(entry.model.id)?.state;
      if (!state || state === 'unknown' || entry.provider === 'auto') continue;
      if (!providers.has(entry.provider)) providers.set(entry.provider, new Map());
      const counts = providers.get(entry.provider);
      const name = {ok:'healthy',cooling:'cooldown',rate_limited:'rate limited',error:'unavailable'}[state] || state;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [{label:'$(arrow-left) Back to models', description: !config.healthCheck ? 'Health checks disabled' :
      providers.size ? 'Model states by provider' : 'No health data reported'},
      ...[...providers].map(([provider, counts]) => {
        const hasIssue = counts.has('unavailable') || counts.has('rate limited');
        const onlyOk = counts.size === 1 && counts.has('healthy');
        return {
          label: provider,
          iconPath: onlyOk ? tile('online') : hasIssue ? tile('offline') : tile('health'),
          description: [...counts].map(([key,count]) => count + ' ' + key).join('  ·  ')
        };
      })];
  }
  function connectionItems() {
    const url = configuredUrl(workspacePath);
    const live = config.useProxy !== 'never' && !!managed && managed.targetUrl === url && managed.server.listening;
    const state = online === undefined ? 'Checking…' : online ? '🟢 Connected' : '🔴 Offline';
    const localCfg = workspacePath ? readJsonFile(path.join(workspacePath, '.claude', 'settings.local.json')) : null;
    const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
    const hasKey = Boolean(
      gatewayKey ||
      cleanKey(localCfg?.env?.ANTHROPIC_AUTH_TOKEN || localCfg?.env?.ANTHROPIC_API_KEY || localCfg?.env?.OMNIROUTE_API_KEY) ||
      cleanKey(globalCfg?.env?.ANTHROPIC_AUTH_TOKEN || globalCfg?.env?.ANTHROPIC_API_KEY || globalCfg?.env?.OMNIROUTE_API_KEY) ||
      cleanKey(process.env.OMNIROUTE_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)
    );
    const canStart = process.platform === 'win32' && localGateway(config.baseUrl);
    const shortProxy = compactUrl(url) || compactUrl(config.baseUrl);
    const items = [
      { label: '$(arrow-left) Back to models', description: shortcut('Ctrl+Alt+M', 'Cmd+Alt+M'), action: 'models' },
      { label: '● STATUS', kind: vscode.QuickPickItemKind.Separator },
      { label: 'OmniRoute gateway', iconPath: online ? tile('online') : online === false ? tile('offline') : tile('connection'),
        description: state, detail: compactUrl(config.baseUrl) || config.baseUrl, action: 'refresh' },
      { label: 'Workspace proxy', iconPath: live ? tile('connection') : tile('model'),
        description: live ? '🟢 Running' : config.useProxy === 'never' ? 'Direct mode' : '🟡 Not active',
        detail: live ? `${shortProxy} → ${compactUrl(config.baseUrl)}` : compactUrl(config.baseUrl) },
      { label: 'API key', iconPath: hasKey ? tile('online') : tile('cost'),
        description: hasKey ? 'Configured' : 'Not set',
        detail: 'Select to set or clear the OmniRoute API key', action: 'key' },
      { label: '⚡ QUICK ACTIONS', kind: vscode.QuickPickItemKind.Separator },
    ];
    if (canStart) {
      items.push({ label: 'Start OmniRoute', iconPath: tile('free'), description: 'Launch OmniRoute Desktop on port 20128', action: 'start' });
    }
    const runningRoutes = inFlightRoutes();
    if (runningRoutes.length > 0) {
      items.push({
        label: 'Cancel active request',
        iconPath: tile('offline'),
        description: `${runningRoutes.length} in flight (${shortcut('Ctrl+Alt+X', 'Cmd+Alt+X')})`,
        detail: runningRoutes.join(', '),
        action: 'cancel',
      });
    }
    items.push(
      { label: 'Retry connection & refresh models', iconPath: tile('auto'), description: state, action: 'refresh' },
      { label: 'Provider health', iconPath: tile('health'), description: shortcut('Ctrl+Alt+H', 'Cmd+Alt+H'), action: 'health' },
      { label: 'Token usage overview', iconPath: tile('graph'), description: shortcut('Ctrl+Alt+U', 'Cmd+Alt+U'), action: 'overview' },
      { label: 'Usage history', iconPath: tile('history'), description: shortcut('Ctrl+Alt+Y', 'Cmd+Alt+Y'), action: 'history' },
    );
    return items;
  }
  const favorites = [...preferences('favorites')];
  const recents = preferences('recent');
  const refresh = button('refresh', 'Refresh models and health');
  const key = button('key', 'Set OmniRoute API key');
  const previous = button('chevron-left', 'Previous page');
  const next = button('chevron-right', 'Next page');
  const back = vscode.QuickInputButtons.Back;
  let index = [], matches = [], health = new Map();
  let offset = 0, generation = 0, details = false, savedQuery = '';
  let activeId = readCurrentModel(workspacePath);
  let closed = false;

  function viewButtons() {
    return [back, connectionButton, usage, recentUsage, healthButton, refresh];
  }

  function updateUsage(id) {
    if (closed) return;
    const stats = activeStats(id);
    if (details) {
      if (details === 'connection') {
        qp.title = '⚡ OmniRoute  /  🔌 Connection';
        qp.items = connectionItems();
        return;
      }
      if (details === 'health') {
        qp.title = '⚡ OmniRoute  /  💚 Provider health';
        qp.items = providerHealth();
        return;
      }
      qp.title = details === 'history' ? '⚡ OmniRoute  /  🕘 Usage  /  History' : '⚡ OmniRoute  /  📊 Usage  /  Overview';
      qp.items = details === 'history'
        ? [{ label: '$(arrow-left) Back to models', description: history.length + ' recent workspace requests' },
           ...insights.historyItems(history, _modelCache || [])]
        : usageItems(id, stats);
      return;
    }
    const left = stats.left == null ? '' : '  ·  ~' + formatCtx(stats.left) + ' left';
    const dot = online === undefined ? '🟡 Connecting' : online ? '🟢 Connected' : '🔴 Offline';
    qp.title = '⚡ OmniRoute  ·  ' + dot + '  ·  ' + (id || 'Select a model') + left;
  }

  function render(preserveFocus = false) {
    if (closed || details) return;
    const prior = preserveFocus && qp.activeItems[0]?.modelId;
    const buttons = [connectionButton, usage, recentUsage, healthButton, refresh, key];
    if (offset > 0) buttons.push(previous);
    if (offset + PAGE_SIZE < matches.length) buttons.push(next);
    qp.buttons = buttons;
    updateUsage(activeId);
    const end = Math.min(matches.length, offset + PAGE_SIZE);
    qp.placeholder = qp.busy ? 'Loading routes…' : matches.length
      ? `Search all models and providers · ${offset + 1}–${end} of ${matches.length}`
      : 'No matches · Try another model or provider';
    const items = buildQuickPickItems(matches, activeId, health, offset, favorites);
    qp.items = items;
    const focus = (prior && items.find(item => item.modelId === prior)) || items.find(item => item.modelId);
    if (focus) qp.activeItems = [focus];
  }

  function openView(view) {
    if (closed) return;
    if (!details) savedQuery = qp.value;
    details = view;
    qp.value = '';
    qp.buttons = viewButtons();
    qp.placeholder = view === 'connection'
      ? 'Select an action or press Enter to return to models'
      : 'Press Enter to return to models';
    updateUsage(activeId);
  }

  function search() {
    if (details || closed) return;
    matches = searchModels(index, qp.value);
    offset = 0;
    render();
  }

  async function reload(force) {
    const request = ++generation;
    qp.busy = true;
    render(true);
    try {
      const apiKey = await resolveApiKey(workspacePath);
      if (closed || request !== generation) return;
      const opts = { baseUrl: config.baseUrl, apiKey, workspacePath };
      const models = await fetchOmniRouteModels(force, opts);
      if (closed || request !== generation) return;
      activeId = readCurrentModel(workspacePath);
      if (online !== false || force) online = true;
      index = indexModels(models, activeId, favorites, recents);
      health = new Map();
      qp.busy = false;
      if (details) updateUsage(activeId);
      else search();
      repaint();
      if (config.healthCheck) {
        const snapshot = await fetchModelHealth(opts);
        if (closed || request !== generation) return;
        health = snapshot;
        if (details === 'health') updateUsage(activeId);
        else if (health.size) render(true);
      }
    } catch (err) {
      if (closed || request !== generation) return;
      qp.busy = false;
      if (err.code === 'ECONNREFUSED') {
        online = false;
        repaint();
        if (details === 'connection' || details === 'overview' || details === 'history') {
          updateUsage(activeId);
          return;
        }
        qp.hide();
        return offerRecovery();
      }
      if (details === 'connection' || details === 'overview' || details === 'history') {
        updateUsage(activeId);
        return;
      }
      qp.hide();
      if (err instanceof OmniRouteHttpError && [401, 403].includes(err.statusCode)) {
        const action = await vscode.window.showErrorMessage('OmniRoute requires a valid API key.', 'Set API Key');
        if (action && await setApiKeyCommand()) return selectModel(true, details || false);
      } else {
        vscode.window.showErrorMessage('Cannot load OmniRoute models. ' + err.message);
      }
    }
  }

  function showModels() {
    details = false;
    qp.value = savedQuery;
    render();
  }

  popup = { qp, updateUsage, reload, openView, showModels };
  qp.onDidHide(() => {
    closed = true;
    popup = undefined;
    qp.dispose();
  });
  qp.onDidChangeValue(search);
  qp.onDidTriggerItemButton(async ({ item }) => {
    if (!item.modelId || details || closed) return;
    const pos = favorites.indexOf(item.modelId);
    if (pos < 0) favorites.unshift(item.modelId);
    else favorites.splice(pos, 1);
    index = indexModels(index.map(entry => entry.model), activeId, favorites, recents);
    matches = searchModels(index, qp.value);
    render(true);
    await extensionContext.workspaceState.update('favorites', favorites);
  });
  qp.onDidTriggerButton(async clicked => {
    if (clicked === back) return showModels();
    if (clicked === connectionButton) return openView('connection');
    if ([usage, recentUsage, healthButton].includes(clicked)) {
      return openView(clicked === usage ? 'overview' : clicked === recentUsage ? 'history' : 'health');
    }
    if (clicked === refresh) return reload(true);
    if (clicked === key) {
      qp.hide();
      await setApiKeyCommand();
      return selectModel(true);
    }
    if (clicked === previous) offset = Math.max(0, offset - PAGE_SIZE);
    if (clicked === next && offset + PAGE_SIZE < matches.length) offset += PAGE_SIZE;
    render();
  });
  qp.onDidAccept(async () => {
    if (details === 'connection') {
      const sel = qp.selectedItems[0] || qp.activeItems[0];
      const action = sel?.action;
      if (action === 'models') return showModels();
      if (action === 'health' || action === 'overview' || action === 'history') return openView(action);
      if (action === 'refresh') return reload(true);
      if (action === 'key') {
        qp.hide();
        await setApiKeyCommand();
        return selectModel(true, 'connection');
      }
      if (action === 'start') {
        qp.hide();
        return startGateway();
      }
      if (action === 'cancel') {
        qp.hide();
        return cancelActiveRequests();
      }
      return showModels();
    }
    if (details) return showModels();
    const sel = qp.selectedItems[0] || qp.activeItems[0];
    if (!sel?.modelId || closed) return;
    qp.hide();
    const previousUrl = configuredUrl(workspacePath);
    const result = await applyModel(sel.modelId, workspacePath, { config, contextWindow: sel.contextWindow });
    if (!result.ok) return;
    await extensionContext.workspaceState.update('recent', [sel.modelId, activeId, ...recents]
      .filter((id, i, all) => id && all.indexOf(id) === i).slice(0, 6));
    repaint();
    if (!result.viaProxy || previousUrl !== result.targetUrl) {
      vscode.window.showInformationMessage('Restart Claude Code once to load the new route.');
    }
  });
  if (initialView && initialView !== 'models') openView(initialView);
  else {
    qp.busy = true;
    render();
  }
  qp.show();
  await reload(forceRefresh || online === false);
}

// ─── Status bar ───────────────────────────────────────────────────────────────

function compactUrl(urlStr) {
  if (!urlStr) return '';
  try {
    const u = new URL(urlStr);
    return u.host + (u.pathname && u.pathname !== '/' && !u.pathname.startsWith('/workspace/') ? u.pathname.replace(/\/+$/, '') : '');
  } catch {
    return String(urlStr).replace(/\/workspace\/[a-f0-9]{64}/i, '');
  }
}

function escCode(value) {
  return String(value ?? '').replace(/[\r\n`]+/g, ' ');
}

function escMd(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\`*_{}[\]()#+\-!|<>])/g, '\\$1');
}

function buildStatusTooltip(modelId, targetUrl, viaProxy, usage = {}, config = getConfig()) {
  const shortcut = (win, mac) => process.platform === 'darwin' ? mac : win;
  const gatewayShort = compactUrl(config.baseUrl) || config.baseUrl;
  const targetShort = compactUrl(targetUrl);
  const routeValue = targetShort
    ? (viaProxy ? `${targetShort} → ${gatewayShort}` : targetShort)
    : gatewayShort;
  const stateIcon = online === false ? '$(debug-disconnect)' : usage.failed ? '$(warning)' : '$(pass-filled)';
  const stateLabel = online === false ? 'Offline' : usage.failed ? 'Issue' : online ? 'Connected' : 'Ready';
  const actualModel = usage.resolved || usage.reported;
  const bar = insights.contextBar(usage);
  const cost = usage.cost ?? (usage.at ? insights.estimate(usage, _modelCache || []) : null);

  if (typeof vscode.MarkdownString !== 'function') {
    return [
      `OmniRoute · ${stateLabel}`,
      `Route: ${modelId || 'none'}`,
      `Gateway: ${routeValue}`,
      actualModel ? `Model: ${actualModel}` : '',
      bar,
      usage.reason || '',
    ].filter(Boolean).join('\n');
  }

  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;
  md.supportThemeIcons = true;
  md.supportHtml = false;

  const lines = [
    `**$(radio-tower) OmniRoute** &nbsp; ${stateIcon} ${stateLabel}`,
    '',
    '---',
    '',
    '| | |',
    '| :--- | :--- |',
    `| **Route** | \`${escCode(modelId || 'none')}\` |`,
  ];
  if (actualModel) lines.push(`| **Model** | \`${escCode(actualModel)}\` |`);
  const running = inFlightRoutes();
  if (running.length > 0) {
    const switching = modelId && running.some(r => r !== modelId);
    const flightText = switching
      ? `\`${escCode(running[0])}\` → next: \`${escCode(modelId)}\``
      : `\`${escCode(running[0])}\` (${running.length} active)`;
    lines.push(`| **In flight** | ${flightText} |`);
  }
  lines.push(`| **${viaProxy ? 'Proxy' : 'Direct'}** | \`${escCode(routeValue)}\` |`);
  if (bar || usage.left != null) {
    const ctxText = [bar, usage.left != null ? `~${usage.left.toLocaleString()} left` : ''].filter(Boolean).join(' · ');
    lines.push(`| **Context** | ${escMd(ctxText)} |`);
  }
  if (usage.ms != null || usage.input != null || usage.output != null) {
    const perfParts = [
      usage.ms != null ? insights.seconds(usage.ms) : '',
      (usage.input != null || usage.output != null) ? `${usage.input ?? 0} in / ${usage.output ?? 0} out` : '',
    ].filter(Boolean);
    lines.push(`| **Last** | ${escMd(perfParts.join(' · '))} |`);
  }
  if (cost != null) lines.push(`| **Cost** | ${escMd(insights.costLabel(cost))} |`);
  if (usage.reason) lines.push('', `$(warning) ${escMd(usage.reason)}`);

  lines.push(
    '',
    '---',
    '',
    `[$(settings-gear) Models](command:claudeProfileSelector.selectProfile) · [$(radio-tower) Connection](command:claudeProfileSelector.showConnection) · [$(pulse) Health](command:claudeProfileSelector.showHealth)`,
    '',
    `[$(graph) Usage](command:claudeProfileSelector.showUsage) · [$(history) History](command:claudeProfileSelector.showHistory) · [$(refresh) Refresh](command:claudeProfileSelector.refreshModels)` +
      (running.length > 0 ? ` · [$(debug-stop) Cancel](command:claudeProfileSelector.cancelRequest)` : ''),
    '',
    `\`${shortcut('Ctrl+Alt+M', 'Cmd+Alt+M')}\` Models · \`${shortcut('Ctrl+Alt+O', 'Cmd+Alt+O')}\` Conn · \`${shortcut('Ctrl+Alt+H', 'Cmd+Alt+H')}\` Health · \`${shortcut('Ctrl+Alt+U', 'Cmd+Alt+U')}\` Usage · \`${shortcut('Ctrl+Alt+Y', 'Cmd+Alt+Y')}\` History` +
      (running.length > 0 ? ` · \`${shortcut('Ctrl+Alt+X', 'Cmd+Alt+X')}\` Cancel` : '')
  );

  md.appendMarkdown(lines.join('\n'));
  return md;
}

function updateStatusBar(modelId, name, targetUrl, viaProxy) {
  if (!statusBarItem) return;
  const config = getConfig();
  const shortName = name || (modelId || 'No Model').split('/').pop();

  const usage = activeStats(modelId);
  const running = inFlightRoutes();
  const pendingSwitch = running.length > 0 && modelId && running.some(r => r !== modelId);
  const actual = insights.responseModel(usage);
  const compact = value => value.length > 24 ? value.slice(0, 23) + '…' : value;
  const parts = pendingSwitch
    ? [compact(running[0]), '→ next: ' + compact(modelId)]
    : [compact(modelId || shortName)];
  if (!pendingSwitch && actual && actual !== modelId) parts.push('→ ' + compact(actual.split('/').pop()));
  if (!pendingSwitch && usage.left != null) parts.push('· ~' + usage.left.toLocaleString() + ' left');
  if (!pendingSwitch && usage.ms != null) parts.push('· ' + insights.seconds(usage.ms));
  const icon = online === false ? '$(debug-disconnect)' : pendingSwitch ? '$(sync~spin)' : usage.failed ? '$(warning)' : viaProxy ? '$(radio-tower)' : '$(plug)';
  statusBarItem.text = icon + ' ' + parts.join(' ');
  if (typeof vscode.ThemeColor === 'function') {
    statusBarItem.backgroundColor = online === false
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : usage.failed
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
    statusBarItem.color = online === false || usage.failed ? undefined : '#e7ad82';
  }
  statusBarItem.tooltip = buildStatusTooltip(modelId, targetUrl, viaProxy, usage, config);
}

// ─── Extension lifecycle ──────────────────────────────────────────────────────

async function activate(context) {
  extensionContext = context;
  restoreHistory(context);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'claudeProfileSelector.selectProfile';
  context.subscriptions.push(statusBarItem);

  const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  currentModelId = readCurrentModel(workspacePath);

  const config = getConfig();
  gatewayKey = await context.secrets.get(SECRET_API_KEY_NAME);
  context.subscriptions.push(context.secrets.onDidChange(async event => {
    if (event.key === SECRET_API_KEY_NAME) gatewayKey = await context.secrets.get(SECRET_API_KEY_NAME);
  }));
  try {
    await resolveTargetBaseUrl(config, workspacePath);
    if (managed && currentModelId && configuredUrl(workspacePath) === managed.targetUrl) {
      const file = path.join(path.dirname(STATE_FILE), 'omniroute-workspaces', workspaceId(workspacePath) + '.json');
      if (readJsonFile(file)?.model !== currentModelId) saveFiles([[file, { model: currentModelId }]]);
    }
    repaint();
  } catch (err) { vscode.window.showErrorMessage('OmniRoute startup failed. ' + err.message); }
  statusBarItem.show();

  // Lightweight non-blocking gateway check so status bar/connection view reflect real state
  checkGatewayOnline(config.baseUrl).then(isUp => {
    if (extensionContext !== context) return;
    online = isUp;
    repaint();
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeProfileSelector.startGateway', startGateway),
    vscode.commands.registerCommand('claudeProfileSelector.dashboard', () => selectModel(false, 'models')),
    vscode.commands.registerCommand('claudeProfileSelector.selectProfile', () => selectModel(false, 'models')),
    vscode.commands.registerCommand('claudeProfileSelector.showConnection', () => selectModel(false, 'connection')),
    vscode.commands.registerCommand('claudeProfileSelector.showHealth', () => selectModel(false, 'health')),
    vscode.commands.registerCommand('claudeProfileSelector.showUsage', () => selectModel(false, 'overview')),
    vscode.commands.registerCommand('claudeProfileSelector.showHistory', () => selectModel(false, 'history')),
    vscode.commands.registerCommand('claudeProfileSelector.cancelRequest', cancelActiveRequests),
    vscode.commands.registerCommand('claudeProfileSelector.refreshModels', () => {
      _modelCache = null;
      _probeCache.clear();
      return selectModel(true, 'models');
    }),
    vscode.commands.registerCommand('claudeProfileSelector.setApiKey', () => setApiKeyCommand(context)),
    vscode.commands.registerCommand('claudeProfileSelector.showCurrentProfile', async () => {
      const m = readCurrentModel(workspacePath);
      const cfg = getConfig();
      const targetUrl = configuredUrl(workspacePath) || cfg.baseUrl;
      const viaProxy = managed?.targetUrl === targetUrl;
      if (m) {
        vscode.window.showInformationMessage(
          `Current model: ${m} (${viaProxy ? `Proxy ${targetUrl} → ${cfg.baseUrl}` : `Direct ${cfg.baseUrl}`})`
        );
      } else {
        vscode.window.showInformationMessage('No model currently set.');
      }
    })
  );

  // Watch workspace local settings without overwriting them
  if (workspacePath) {
    const localDir = path.join(workspacePath, '.claude');
    const w = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(localDir), 'settings.local.json')
    );
    const onSettingsUpdate = () => {
      currentModelId = readCurrentModel(workspacePath);
      repaint();
    };
    w.onDidChange(onSettingsUpdate);
    w.onDidCreate(onSettingsUpdate);
    w.onDidDelete(onSettingsUpdate);
    context.subscriptions.push(w);
  }

  console.log(`Claude Code Model Selector activated. OmniRoute: ${config.baseUrl}`);
}

function deactivate() {
  popup?.qp.hide();
  extensionContext = null;
}

module.exports = {
  activate,
  deactivate,
  // Exported for testing
  _internal: {
    normalizeBaseUrl,
    isCompatibleTextModel,
    getPricingTag,
    getContextWindow,
    buildClaudeWindowEnv,
    hasThinkingSupport,
    sectionKey,
    displayName,
    indexModels,
    dedupeModelAliases,
    searchModels,
    usageItems,
    buildQuickPickItems,
    fetchOmniRouteModels,
    fetchModelHealth,
    probeModel,
    resolveApiKey,
    resolveTargetBaseUrl,
    applyModel,
    buildStatusTooltip,
  },
};
