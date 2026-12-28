'use strict';

const suggestions = new Map([
  ['auto/best-coding', 'Build and refactor'],
  ['auto/best-reasoning', 'Debug and plan'],
  ['auto/fast', 'Quick edits'],
  ['auto/best-chat', 'General chat'],
  ['auto/best-free', 'Free routes']
]);

const valid = n => (typeof n === 'number' || typeof n === 'string' && n.trim() !== '') &&
  Number.isFinite(Number(n)) && Number(n) >= 0;

function rates(model) {
  if (!model) return null;
  const p = model.pricing || {};
  if (valid(p.input) && valid(p.output)) {
    return { input: +p.input, output: +p.output, cached: p.cached, write: p.cache_creation };
  }
  if (valid(p.prompt) && valid(p.completion)) {
    return { input: p.prompt * 1e6, output: p.completion * 1e6 };
  }
  if (model.free === true || model.isFree === true) return { input: 0, output: 0 };
  return null;
}

function priceLabel(model) {
  const p = rates(model);
  if (!p) return model.id.startsWith('auto/') ? 'Varies by provider' : 'Price unavailable';
  if (!p.input && !p.output) return 'Free';
  const fmt = n => Number(n.toPrecision(5));
  return '$' + fmt(p.input) + ' in / $' + fmt(p.output) + ' out per 1M';
}

function responseModel(s) {
  const name = s.resolved || s.reported;
  return name && !name.startsWith('auto/') ? name : null;
}

function estimate(s, catalog) {
  if (s.pending || s.failed || s.status !== 200 || s.input == null || s.output == null) return null;
  const name = responseModel(s) || s.route;
  if (!name || name.startsWith('auto/')) return null;
  let model = catalog.find(m => m.id === name);
  if (!model && s.route?.endsWith('/' + name)) model = catalog.find(m => m.id === s.route);
  if (!model) {
    const candidates = catalog.filter(m => m.id.endsWith('/' + name));
    if (candidates.length === 1) model = candidates[0];
  }
  const p = rates(model);
  if (!p || (s.read && !valid(p.cached)) || (s.write && !valid(p.write))) return null;
  return (s.input*p.input + s.output*p.output + (s.read ? s.read*p.cached : 0) +
    (s.write ? s.write*p.write : 0)) / 1e6;
}

function contextBar(s) {
  if (s.left == null || !s.limit) return '';
  const used = Math.max(0, Math.min(1, 1 - s.left / s.limit));
  const count = Math.round(used * 12);
  return '▰'.repeat(count) + '▱'.repeat(12 - count) + '  ' + Math.round(used * 100) + '% used';
}

const seconds = ms => ms == null ? '' : (ms / 1000).toFixed(1) + 's';
const costLabel = n => n == null ? 'Unpriced' : n === 0 ? '$0' : n < 0.000001 ? '<$0.000001' : '~$' + Number(n.toFixed(6));

function historyItems(history, catalog) {
  if (!history.length) return [];
  return history.map(s => ({
    label: (s.failed ? '$(warning) ' : '$(check) ') + (responseModel(s) || s.route),
    description: [new Date(s.at).toLocaleTimeString(), seconds(s.ms), s.failed ? 'HTTP ' + s.status :
      costLabel(s.cost ?? estimate(s, catalog))].filter(Boolean).join('  ·  '),
    detail: s.route + '  ·  ' + (s.reason || ((s.input ?? '—') + ' in  ·  ' + (s.output ?? '—') + ' out'))
  }));
}

module.exports = { suggestions, rates, priceLabel, responseModel, estimate, contextBar, seconds, costLabel, historyItems };
