'use strict';

const vscode = require('vscode');
const path = require('path');
const insights = require('../../insights');
const { PAGE_SIZE, getContextWindow } = require('../config');
const { SECTION_LABELS, healthBadge, getModelCache } = require('../catalog');

const MEDIA_ROOT = path.join(__dirname, '..', '..', 'media');
const tile = icon => vscode.Uri.file(path.join(MEDIA_ROOT, icon + '.svg'));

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
      buttons: [{
        iconPath: star ? tile('favorite') : new vscode.ThemeIcon('star-empty'),
        tooltip: star ? 'Remove from favorites' : 'Add to favorites',
      }],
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
  const cache = getModelCache();
  const limit = stats.limit || getContextWindow(cache?.find(m => m.id === id));
  return [
    { label: '$(arrow-left) Back to models' },
    { label: id || 'No route selected', iconPath: stats.failed ? tile('offline') : stats.at ? tile('online') : tile('connection'), description: status, detail: stats.reason },
    { label: 'Response model', iconPath: model && !(model === id && id.startsWith('auto/')) ? tile('route') : tile('auto'), description: model && !(model === id && id.startsWith('auto/')) ? model : 'Not reported' },
    { label: 'Estimated context left', iconPath: tile('context'), description: number(stats.left), detail: 'Context limit · ' + number(limit) },
    {
      label: 'Performance',
      iconPath: tile('health'),
      description: [insights.seconds(stats.ms), stats.headersMs == null ? '' : insights.seconds(stats.headersMs) + ' to headers'].filter(Boolean).join('  ·  ') || 'Unavailable',
      detail: insights.contextBar(stats) || undefined,
    },
    { label: 'Estimated cost', iconPath: tile('cost'), description: insights.costLabel(stats.cost ?? insights.estimate(stats, cache || [])), detail: 'Catalog estimate only · Budget enforced by OmniRoute' },
    { label: 'Input and output', iconPath: tile('graph'), description: number(stats.input) + ' in  ·  ' + number(stats.output) + ' out' },
    { label: 'Cache tokens', iconPath: tile('history'), description: number(stats.read) + ' read  ·  ' + number(stats.write) + ' written' },
    { label: 'Rate limit remaining', iconPath: tile('free'), description: number(stats.quota), detail: 'Tokens reported by the gateway' },
  ];
}

module.exports = {
  tile,
  formatCtx,
  buildQuickPickItems,
  usageItems,
  PAGE_SIZE,
};
