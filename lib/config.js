'use strict';

const vscode = require('vscode');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_OMNIROUTE_BASE_URL = 'http://localhost:20128';
const DEFAULT_PROXY_PORT = 20130;
const LOCAL_SETTINGS_SCHEMA = 'https://json.schemastore.org/claude-code-settings.json';
const STATE_FILE = path.join(os.homedir(), '.claude', 'omniroute-active-model.json');
const MODEL_CACHE_TTL_MS = 5 * 60_000;
const PROBE_CACHE_TTL_MS = 5 * 60_000;
const HISTORY_STATE_KEY = 'usageHistory';
const MAX_HISTORY = 30;
const PAGE_SIZE = 40;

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

function workspaceId(folder) {
  return folder
    ? crypto.createHash('sha256')
      .update(path.resolve(folder).replace(/^[A-Z]:/, drive => drive.toLowerCase()))
      .digest('hex')
    : '';
}

const localGateway = url => /^http:\/\/(localhost|127\.0\.0\.1):20128$/i.test(url);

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

function folderPath() {
  return vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
}

module.exports = {
  DEFAULT_OMNIROUTE_BASE_URL,
  DEFAULT_PROXY_PORT,
  LOCAL_SETTINGS_SCHEMA,
  STATE_FILE,
  MODEL_CACHE_TTL_MS,
  PROBE_CACHE_TTL_MS,
  HISTORY_STATE_KEY,
  MAX_HISTORY,
  PAGE_SIZE,
  normalizeBaseUrl,
  getConfig,
  getProxyBaseUrl,
  workspaceId,
  localGateway,
  getContextWindow,
  buildClaudeWindowEnv,
  folderPath,
};
