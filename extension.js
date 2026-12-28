// Claude Code Model Selector – VS Code Extension (OmniRoute 3.8+ compatible)
// Fetches live model list & health status from OmniRoute (default localhost:20128).
// Supports OmniRoute API key auth (REQUIRE_API_KEY=true), pricing & capability
// metadata, claudeWindowEnv context sizing, and optional hot-swap proxy routing.

'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const insights = require('./insights');
const { createProxy } = require('./proxy');
const { remaining } = require('./usage');

const state = require('./lib/state');
const {
  STATE_FILE,
  HISTORY_STATE_KEY,
  MAX_HISTORY,
  normalizeBaseUrl,
  getConfig,
  getProxyBaseUrl,
  workspaceId,
  localGateway,
  getContextWindow,
  buildClaudeWindowEnv,
  folderPath,
} = require('./lib/config');
const { httpRequestJson } = require('./lib/http');
const { SECRET_API_KEY_NAME, resolveApiKey } = require('./lib/auth');
const {
  isCompatibleTextModel,
  getPricingTag,
  hasThinkingSupport,
  sectionKey,
  displayName,
  indexModels,
  dedupeModelAliases,
  searchModels,
  fetchOmniRouteModels,
  fetchModelHealth,
  probeModel,
  getModelCache,
  clearCaches,
} = require('./lib/catalog');
const {
  readJsonFile,
  saveFiles,
  readCurrentModel,
  configuredUrl,
  applyModel,
  bindResolveTarget,
} = require('./lib/settings');
const { buildQuickPickItems, usageItems } = require('./lib/ui/tiles');
const { buildStatusTooltip, updateStatusBar } = require('./lib/ui/status');
const { createSelectModel } = require('./lib/ui/popup');

function preferences(name) {
  return state.extensionContext?.workspaceState?.get(name, []) || [];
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
  return state.extensionContext?.workspaceState?.update(HISTORY_STATE_KEY, state.history.slice(0, MAX_HISTORY));
}

function restoreHistory(context) {
  state.history.length = 0;
  const saved = context?.workspaceState?.get(HISTORY_STATE_KEY, []);
  if (Array.isArray(saved)) {
    for (const item of saved.slice(0, MAX_HISTORY)) {
      const clean = sanitizeStats(item);
      if (clean) state.history.push(clean);
    }
  }
  state.last = state.history[0] || undefined;
}

function inFlightRoutes() {
  return state.managed?.server?.activeRoutes?.() || [];
}

function activeStats(id) {
  const entry = state.last?.route === id ? state.last : state.history.find(s => s.route === id);
  if (!entry) return {};
  const actual = entry.resolved || entry.reported;
  const cache = getModelCache();
  const limit = getContextWindow(cache?.find(m => m.id === actual)) || getContextWindow(cache?.find(m => m.id === id));
  return { ...entry, limit, left: remaining(entry, limit) };
}

function repaint() {
  const folder = folderPath();
  const id = readCurrentModel(folder);
  const url = configuredUrl(folder);
  const live = getConfig().useProxy !== 'never' && !!state.managed && state.managed.targetUrl === url && state.managed.server.listening;
  updateStatusBar(id, null, url, live, { activeStats, inFlightRoutes });
  state.popup?.updateUsage(id);
}

async function startManaged(config, folder) {
  const id = workspaceId(folder);
  const previous = configuredUrl(folder);
  const saved = typeof previous === 'string' && previous.match(/^http:\/\/127\.0\.0\.1:(\d+)\/workspace\/([a-f0-9]{64})$/);
  const preferred = saved?.[2] === id && state.extensionContext.workspaceState.get('proxyPort') === Number(saved[1])
    ? Number(saved[1]) : config.proxyPort;
  const server = createProxy({
    baseUrl: config.baseUrl,
    workspace: id,
    getKey: () => state.gatewayKey,
    timeoutMs: vscode.workspace.getConfiguration('claudeProfileSelector').get('idleTimeoutSeconds', 90) * 1000,
    publish(stats) {
      if (!stats.pending) {
        stats.cost = insights.estimate(stats, getModelCache() || []);
        const clean = sanitizeStats(stats);
        if (clean) {
          state.history.unshift(clean);
          if (state.history.length > MAX_HISTORY) state.history.pop();
          Promise.resolve(saveHistory()).catch(() => {});
        }
      }
      if (stats.at < (state.last?.at || 0)) return;
      if (stats.offline) offerRecovery();
      else if (stats.headersMs != null) state.online = true;
      state.last = stats;
      repaint();
      if (!stats.pending && stats.status === 200 && !getModelCache() && !state.popup && !state.contextLookup) {
        state.contextLookup = fetchOmniRouteModels(false, { baseUrl: config.baseUrl, workspacePath: folder })
          .then(() => repaint()).catch(() => {});
      }
    },
  });
  let port;
  try { port = await listen(server, preferred); }
  catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    port = await listen(server, 0);
  }
  const targetUrl = getProxyBaseUrl(port) + '/workspace/' + id;
  state.managed = { server, targetUrl, baseUrl: config.baseUrl, folder };
  state.extensionContext.subscriptions.push({ dispose: () => server.close() });
  await state.extensionContext.workspaceState.update('proxyPort', port);
  return { targetUrl, viaProxy: true };
}

async function resolveTargetBaseUrl(config, folder) {
  const direct = { targetUrl: config.baseUrl, viaProxy: false };
  if (config.useProxy === 'never') return direct;
  if (state.extensionContext && folder && vscode.workspace.isTrusted) {
    if (state.managed) {
      if (state.managed.baseUrl !== config.baseUrl || state.managed.folder !== folder) {
        throw new Error('Reload the editor to switch gateways.');
      }
      return { targetUrl: state.managed.targetUrl, viaProxy: true };
    }
    if (!state.starting) state.starting = startManaged(config, folder).finally(() => { state.starting = null; });
    return state.starting;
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

bindResolveTarget(resolveTargetBaseUrl);

async function startGateway() {
  const { baseUrl } = getConfig();
  if (!localGateway(baseUrl) || process.platform !== 'win32') {
    return vscode.window.showWarningMessage('Start OmniRoute on the configured gateway host.');
  }
  if (state.recovery) return state.recovery;
  state.recovery = (async () => {
    const ready = async () => {
      try { return (await httpRequestJson(baseUrl + '/api/health', { timeout: 1500 })).statusCode === 200; }
      catch { return false; }
    };
    if (!await ready()) {
      const exe = path.join(process.env.ProgramFiles, 'OmniRoute', 'OmniRoute.exe');
      if (!fs.existsSync(exe)) throw new Error('OmniRoute Desktop was not found in Program Files.');
      const child = require('child_process').spawn(exe, [], {
        cwd: path.dirname(exe), windowsHide: true, detached: true, stdio: 'ignore',
      });
      await require('events').once(child, 'spawn');
      child.unref();
      const deadline = Date.now() + 45000;
      while (!await ready()) {
        if (Date.now() >= deadline) throw new Error('OmniRoute did not become ready. Check port 20128.');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    state.online = true;
    repaint();
    return selectModel(true);
  })().catch(err => vscode.window.showErrorMessage(err.message)).finally(() => { state.recovery = null; });
  return state.recovery;
}

async function offerRecovery() {
  state.online = false;
  repaint();
  if (state.recovery || Date.now() - state.lastOffer < 15000) return;
  state.lastOffer = Date.now();
  const canStart = process.platform === 'win32' && localGateway(getConfig().baseUrl);
  const action = await vscode.window.showWarningMessage(
    'OmniRoute is offline. Check the gateway before retrying.',
    canStart ? 'Start OmniRoute' : 'Retry'
  );
  if (action === 'Start OmniRoute') return startGateway();
  if (action === 'Retry') return selectModel(true);
}

function cancelActiveRequests() {
  const count = state.managed?.server?.cancelActive?.() || 0;
  repaint();
  if (count > 0) {
    vscode.window.showInformationMessage(`Cancelled ${count} active OmniRoute request${count === 1 ? '' : 's'}.`);
  } else {
    vscode.window.showInformationMessage('No active OmniRoute request to cancel.');
  }
  return count;
}

async function setApiKeyCommand(context = state.extensionContext) {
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
  state.gatewayKey = trimmed;
  clearCaches();
  return trimmed;
}

async function checkGatewayOnline(baseUrl) {
  try {
    const res = await httpRequestJson(normalizeBaseUrl(baseUrl) + '/api/health', { timeout: 1500 });
    return res.statusCode === 200;
  } catch {
    return false;
  }
}

const selectModel = createSelectModel({
  startGateway,
  offerRecovery,
  cancelActiveRequests,
  repaint,
  setApiKeyCommand,
  activeStats,
  inFlightRoutes,
  preferences,
});

async function activate(context) {
  state.extensionContext = context;
  restoreHistory(context);

  state.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  state.statusBarItem.command = 'claudeProfileSelector.selectProfile';
  context.subscriptions.push(state.statusBarItem);

  const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  state.currentModelId = readCurrentModel(workspacePath);

  const config = getConfig();
  state.gatewayKey = await context.secrets.get(SECRET_API_KEY_NAME);
  context.subscriptions.push(context.secrets.onDidChange(async event => {
    if (event.key === SECRET_API_KEY_NAME) state.gatewayKey = await context.secrets.get(SECRET_API_KEY_NAME);
  }));
  try {
    await resolveTargetBaseUrl(config, workspacePath);
    if (state.managed && state.currentModelId && configuredUrl(workspacePath) === state.managed.targetUrl) {
      const file = path.join(path.dirname(STATE_FILE), 'omniroute-workspaces', workspaceId(workspacePath) + '.json');
      if (readJsonFile(file)?.model !== state.currentModelId) saveFiles([[file, { model: state.currentModelId }]]);
    }
    repaint();
  } catch (err) { vscode.window.showErrorMessage('OmniRoute startup failed. ' + err.message); }
  state.statusBarItem.show();

  checkGatewayOnline(config.baseUrl).then(isUp => {
    if (state.extensionContext !== context) return;
    state.online = isUp;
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
      clearCaches();
      return selectModel(true, 'models');
    }),
    vscode.commands.registerCommand('claudeProfileSelector.setApiKey', () => setApiKeyCommand(context)),
    vscode.commands.registerCommand('claudeProfileSelector.showCurrentProfile', async () => {
      const m = readCurrentModel(workspacePath);
      const cfg = getConfig();
      const targetUrl = configuredUrl(workspacePath) || cfg.baseUrl;
      const viaProxy = state.managed?.targetUrl === targetUrl;
      if (m) {
        vscode.window.showInformationMessage(
          `Current model: ${m} (${viaProxy ? `Proxy ${targetUrl} → ${cfg.baseUrl}` : `Direct ${cfg.baseUrl}`})`
        );
      } else {
        vscode.window.showInformationMessage('No model currently set.');
      }
    })
  );

  if (workspacePath) {
    const localDir = path.join(workspacePath, '.claude');
    const w = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(localDir), 'settings.local.json')
    );
    const onSettingsUpdate = () => {
      state.currentModelId = readCurrentModel(workspacePath);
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
  state.popup?.qp.hide();
  state.extensionContext = null;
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
    resolveApiKey: (workspacePath, context) => resolveApiKey(workspacePath, context || state.extensionContext),
    resolveTargetBaseUrl,
    applyModel,
    buildStatusTooltip: (modelId, targetUrl, viaProxy, usage, config) =>
      buildStatusTooltip(modelId, targetUrl, viaProxy, usage, config, { online: state.online, inFlightRoutes }),
  },
};
