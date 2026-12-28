'use strict';

const vscode = require('vscode');
const path = require('path');
const os = require('os');
const insights = require('../../insights');
const { getConfig, folderPath, localGateway, PAGE_SIZE } = require('../config');
const { cleanKey, resolveApiKey } = require('../auth');
const {
  fetchOmniRouteModels,
  fetchModelHealth,
  indexModels,
  searchModels,
  OmniRouteHttpError,
  getModelCache,
  clearCaches,
} = require('../catalog');
const { readJsonFile, readCurrentModel, configuredUrl, applyModel } = require('../settings');
const { tile, formatCtx, buildQuickPickItems, usageItems } = require('./tiles');
const { compactUrl } = require('./status');
const state = require('../state');

function createSelectModel(host) {
  const {
    startGateway,
    offerRecovery,
    cancelActiveRequests,
    repaint,
    setApiKeyCommand,
    activeStats,
    inFlightRoutes,
    preferences,
  } = host;

  return async function selectModel(forceRefresh = false, initialView = false) {
    if (state.popup) {
      if (initialView === 'models') state.popup.showModels();
      else if (initialView) state.popup.openView(initialView);
      state.popup.qp.show();
      if (forceRefresh) return state.popup.reload(true);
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
        const healthState = health.get(entry.model.id)?.state;
        if (!healthState || healthState === 'unknown' || entry.provider === 'auto') continue;
        if (!providers.has(entry.provider)) providers.set(entry.provider, new Map());
        const counts = providers.get(entry.provider);
        const name = { ok: 'healthy', cooling: 'cooldown', rate_limited: 'rate limited', error: 'unavailable' }[healthState] || healthState;
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      return [{
        label: '$(arrow-left) Back to models',
        description: !config.healthCheck ? 'Health checks disabled' :
          providers.size ? 'Model states by provider' : 'No health data reported',
      },
      ...[...providers].map(([provider, counts]) => {
        const hasIssue = counts.has('unavailable') || counts.has('rate limited');
        const onlyOk = counts.size === 1 && counts.has('healthy');
        return {
          label: provider,
          iconPath: onlyOk ? tile('online') : hasIssue ? tile('offline') : tile('health'),
          description: [...counts].map(([key, count]) => count + ' ' + key).join('  ·  '),
        };
      })];
    }
    function connectionItems() {
      const url = configuredUrl(workspacePath);
      const live = config.useProxy !== 'never' && !!state.managed && state.managed.targetUrl === url && state.managed.server.listening;
      const connState = state.online === undefined ? 'Checking…' : state.online ? '🟢 Connected' : '🔴 Offline';
      const localCfg = workspacePath ? readJsonFile(path.join(workspacePath, '.claude', 'settings.local.json')) : null;
      const globalCfg = readJsonFile(path.join(os.homedir(), '.claude', 'settings.json'));
      const hasKey = Boolean(
        state.gatewayKey ||
        cleanKey(localCfg?.env?.ANTHROPIC_AUTH_TOKEN || localCfg?.env?.ANTHROPIC_API_KEY || localCfg?.env?.OMNIROUTE_API_KEY) ||
        cleanKey(globalCfg?.env?.ANTHROPIC_AUTH_TOKEN || globalCfg?.env?.ANTHROPIC_API_KEY || globalCfg?.env?.OMNIROUTE_API_KEY) ||
        cleanKey(process.env.OMNIROUTE_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)
      );
      const canStart = process.platform === 'win32' && localGateway(config.baseUrl);
      const shortProxy = compactUrl(url) || compactUrl(config.baseUrl);
      const items = [
        { label: '$(arrow-left) Back to models', description: shortcut('Ctrl+Alt+M', 'Cmd+Alt+M'), action: 'models' },
        { label: '● STATUS', kind: vscode.QuickPickItemKind.Separator },
        {
          label: 'OmniRoute gateway',
          iconPath: state.online ? tile('online') : state.online === false ? tile('offline') : tile('connection'),
          description: connState,
          detail: compactUrl(config.baseUrl) || config.baseUrl,
          action: 'refresh',
        },
        {
          label: 'Workspace proxy',
          iconPath: live ? tile('connection') : tile('model'),
          description: live ? '🟢 Running' : config.useProxy === 'never' ? 'Direct mode' : '🟡 Not active',
          detail: live ? `${shortProxy} → ${compactUrl(config.baseUrl)}` : compactUrl(config.baseUrl),
        },
        {
          label: 'API key',
          iconPath: hasKey ? tile('online') : tile('cost'),
          description: hasKey ? 'Configured' : 'Not set',
          detail: 'Select to set or clear the OmniRoute API key',
          action: 'key',
        },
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
        { label: 'Retry connection & refresh models', iconPath: tile('auto'), description: connState, action: 'refresh' },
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
          ? [{ label: '$(arrow-left) Back to models', description: state.history.length + ' recent workspace requests' },
             ...insights.historyItems(state.history, getModelCache() || [])]
          : usageItems(id, stats);
        return;
      }
      const left = stats.left == null ? '' : '  ·  ~' + formatCtx(stats.left) + ' left';
      const dot = state.online === undefined ? '🟡 Connecting' : state.online ? '🟢 Connected' : '🔴 Offline';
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
        const apiKey = await resolveApiKey(workspacePath, state.extensionContext);
        if (closed || request !== generation) return;
        const opts = { baseUrl: config.baseUrl, apiKey, workspacePath };
        const models = await fetchOmniRouteModels(force, opts);
        if (closed || request !== generation) return;
        activeId = readCurrentModel(workspacePath);
        if (state.online !== false || force) state.online = true;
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
          state.online = false;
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

    state.popup = { qp, updateUsage, reload, openView, showModels };
    qp.onDidHide(() => {
      closed = true;
      state.popup = undefined;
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
      await state.extensionContext.workspaceState.update('favorites', favorites);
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
      await state.extensionContext.workspaceState.update('recent', [sel.modelId, activeId, ...recents]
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
    await reload(forceRefresh || state.online === false);
  };
}

module.exports = { createSelectModel, clearCaches };
