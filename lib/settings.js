'use strict';

const vscode = require('vscode');
const path = require('path');
const os = require('os');
const {
  LOCAL_SETTINGS_SCHEMA,
  STATE_FILE,
  getConfig,
  buildClaudeWindowEnv,
  workspaceId,
} = require('./config');
const { readJsonFile, loadSettings, saveFiles } = require('./settings-io');

let resolveTargetBaseUrl = async (config) => ({ targetUrl: config.baseUrl, viaProxy: false });

function bindResolveTarget(fn) {
  resolveTargetBaseUrl = fn;
}

function readCurrentModel(workspacePath) {
  if (workspacePath) {
    const j = readJsonFile(path.join(workspacePath, '.claude', 'settings.local.json'));
    const m = j?.model || j?.env?.ANTHROPIC_MODEL;
    if (m) return m;
  }
  const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
  return globalCfg?.model || null;
}

function configuredUrl(folder) {
  return folder && readJsonFile(path.join(folder, '.claude', 'settings.local.json'))?.env?.ANTHROPIC_BASE_URL;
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
      const file = path.join(workspacePath, '.claude', 'settings.local.json');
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

    // Global ~/.claude/settings.json (model field only)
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

module.exports = {
  readJsonFile,
  loadSettings,
  saveFiles,
  readCurrentModel,
  configuredUrl,
  applyModel,
  bindResolveTarget,
};
