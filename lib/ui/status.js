'use strict';

const vscode = require('vscode');
const insights = require('../../insights');
const { getConfig } = require('../config');
const { getModelCache } = require('../catalog');
const state = require('../state');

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

function buildStatusTooltip(modelId, targetUrl, viaProxy, usage = {}, config = getConfig(), deps = {}) {
  const { online = state.online, inFlightRoutes = () => [], modelCache = getModelCache() } = deps;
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
  const cost = usage.cost ?? (usage.at ? insights.estimate(usage, modelCache || []) : null);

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

function updateStatusBar(modelId, name, targetUrl, viaProxy, deps = {}) {
  if (!state.statusBarItem) return;
  const {
    activeStats = () => ({}),
    inFlightRoutes = () => [],
  } = deps;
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
  const icon = state.online === false ? '$(debug-disconnect)' : pendingSwitch ? '$(sync~spin)' : usage.failed ? '$(warning)' : viaProxy ? '$(radio-tower)' : '$(plug)';
  state.statusBarItem.text = icon + ' ' + parts.join(' ');
  if (typeof vscode.ThemeColor === 'function') {
    state.statusBarItem.backgroundColor = state.online === false
      ? new vscode.ThemeColor('statusBarItem.errorBackground')
      : usage.failed
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
    state.statusBarItem.color = state.online === false || usage.failed ? undefined : '#e7ad82';
  }
  state.statusBarItem.tooltip = buildStatusTooltip(modelId, targetUrl, viaProxy, usage, config, {
    online: state.online,
    inFlightRoutes,
  });
}

module.exports = {
  compactUrl,
  buildStatusTooltip,
  updateStatusBar,
};
