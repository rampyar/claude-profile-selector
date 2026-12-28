'use strict';

const crypto = require('crypto');
const insights = require('../insights');
const { normalizeBaseUrl, getConfig, MODEL_CACHE_TTL_MS, PROBE_CACHE_TTL_MS, getContextWindow } = require('./config');
const { httpRequestJson, buildAuthHeaders, extractErrorMessage, OmniRouteHttpError } = require('./http');
const { resolveApiKey } = require('./auth');
const state = require('./state');

let _modelCache = null;
let _modelCacheTime = 0;
let _modelCacheKey = '';
const _probeCache = new Map();

const ALLOWED_MODEL_TYPES = new Set(['chat', 'text', 'language', 'llm', 'model']);
const UNSUPPORTED_ID_PATTERNS = [
  /(^|[/_-])(image|img|video|veo|seedance|audio|speech|voice|tts|stt|whisper)([/_-]|$)/,
  /(^|[/_-])(embedding|embeddings|embed|rerank|moderation|transcription)([/_-]|$)/,
  /(^|[/_-])(copilot-search|exec-agent|trajectory-compaction)([/_-]|$)/,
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

function getModelCache() {
  return _modelCache;
}

function clearCaches() {
  _modelCache = null;
  _probeCache.clear();
}

async function fetchOmniRouteModels(forceRefresh = false, opts = {}) {
  const baseUrl = normalizeBaseUrl(opts.baseUrl || getConfig().baseUrl);
  const apiKey = opts.apiKey !== undefined
    ? opts.apiKey
    : await resolveApiKey(opts.workspacePath, state.extensionContext);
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
  if (['cooling', 'rate_limited', 'cooldown'].includes(state)) {
    const secs = typeof health === 'object' && health.retryAfter ? ` ${health.retryAfter}s` : '';
    return `⏳ cooling${secs}`;
  }
  if (state === 'slow') return '$(watch) Slow';
  if (['error', 'unavailable', 'offline', 'down'].includes(state)) return '$(warning) Unavailable';
  return '';
}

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
  'auto': '🔀 Auto (OmniRoute decides provider)',
  'agy': '⚡ Antigravity (AGY)',
  'antigravity': '⚡ Antigravity',
  'auggie': '🔮 Auggie',
  'agentrouter': '🤖 AgentRouter',
  'kiro': '🎯 Kiro',
  'kr': '🎯 Kiro',
  'chatgpt': '💬 ChatGPT',
  'codex': '🧩 Codex',
  'cx': '🧩 Codex',
  'cursor': '🖱️ Cursor',
  'cursor-api': '🖱️ Cursor API',
  'cua': '🖱️ Cursor',
  'deepseek': '🐋 DeepSeek',
  'ds': '🐋 DeepSeek',
  'deepseek-web': '🐋 DeepSeek Web',
  'kimi-web': '🌙 Kimi Web',
  'openai': '✨ OpenAI',
  'openrouter': '🌐 OpenRouter',
  'github': '🐙 GitHub',
  'gh': '🐙 GitHub',
  'nvidia': '🟢 NVIDIA',
  'cheaperinference': '💸 CheaperInference',
  'cinf': '💸 CheaperInference',
  'duckduckgo-web': '🦆 DuckDuckGo Web',
  'ddgw': '🦆 DuckDuckGo Web',
  'chipotle': '🌯 Chipotle / Pepper',
  'pepper': '🌯 Chipotle / Pepper',
  'opencode': '💻 OpenCode',
  'oc': '💻 OpenCode',
  'mimocode': '🦜 MimoCode',
  'mmcode': '🦜 MimoCode',
  'mcode': '🦜 MimoCode',
  'theoldllm': '📜 TheOldLLM',
  'tllm': '📜 TheOldLLM',
  'apinex': '🔌 APINex',
  'aihorde': '🤝 AI Horde',
  'bilibili': '📺 Bilibili',
  'veoaifree-web': '🎬 Veo (Free)',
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

/**
 * Determine pricing tag for a model using OmniRoute 3.8+ metadata first
 * (`free`, `isFree`, `pricing`), then falling back to ID/provider heuristics.
 */
function getPricingTag(model) {
  const id = String(model.id || '').toLowerCase();
  const provider = modelProvider(model).toLowerCase();

  if (model.free === true || model.isFree === true) {
    return { tag: 'FREE', badge: '🟢 FREE' };
  }

  const p = model.pricing;
  if (p && typeof p === 'object') {
    const rawIn = p.input ?? p.prompt;
    const rawOut = p.output ?? p.completion;
    if (rawIn !== undefined && rawOut !== undefined) {
      const nIn = Number(rawIn);
      const nOut = Number(rawOut);
      if (Number.isFinite(nIn) && Number.isFinite(nOut)) {
        if (nIn === 0 && nOut === 0) return { tag: 'FREE', badge: '🟢 FREE' };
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

module.exports = {
  isCompatibleTextModel,
  getModelCache,
  clearCaches,
  fetchOmniRouteModels,
  fetchModelHealth,
  probeModel,
  healthBadge,
  SECTION_ORDER,
  SECTION_LABELS,
  sectionKey,
  displayName,
  getPricingTag,
  hasThinkingSupport,
  dedupeModelAliases,
  indexModels,
  searchModels,
  getContextWindow,
  OmniRouteHttpError,
};
