'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

function createPicker() {
  const picker = {
    value: '', activeItems: [], selectedItems: [], items: [],
    show() {}, hide() { this.hideEvent(); }, dispose() { this.disposed = true; },
    onDidHide(fn) { this.hideEvent = fn; },
    onDidChangeValue(fn) { this.search = text => { this.value = text; fn(text); }; },
    onDidTriggerItemButton(fn) { this.star = item => fn({ item }); },
    onDidTriggerButton(fn) { this.click = icon => fn(this.buttons.find(b => b.iconPath.id === icon || String(b.iconPath).endsWith(icon + '.svg'))); },
    onDidAccept(fn) { this.accept = fn; },
    ids() { return this.items.filter(i => i.modelId).map(i => i.modelId); },
  };
  return picker;
}

test('status bar opens a single paged popup, preserves search, and applies a distant result', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'selector-popup-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const settings = path.join(folder, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, JSON.stringify({ model: 'demo/test-932' }));
  const models = Array.from({ length: 1500 }, (_, i) => ({ id: 'demo/test-' + i, provider: 'demo' }));
  models.push({ id: 'auto/fast' }, { id: 'demo/special', supports_reasoning: true, free: true });
  const gateway = http.createServer((req, res) => {
    res.end(JSON.stringify({ data: req.url.endsWith('/health') ? [{id:'demo/test-932', state:'ok'}] : models }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const config = { useProxy: 'never', writeGlobalSettings: false, baseUrl: 'http://127.0.0.1:' + gateway.address().port };
  const status = { show() {} }, commands = {}, pickers = [];
  const vscode = {
    window: {
      createStatusBarItem: () => status,
      createQuickPick() { const picker = createPicker(); pickers.push(picker); return picker; },
      showInformationMessage() {},
    },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    QuickInputButtons: { Back: { iconPath: { id: 'back' } } },
    StatusBarAlignment: { Right: 2 }, QuickPickItemKind: { Separator: -1 },
    MarkdownString: class { constructor() { this.value = ''; } appendMarkdown(s) { this.value += s; } },
    commands: { registerCommand(id, fn) { commands[id] = fn; } },
    Uri: { file: p => p }, RelativePattern: class {},
    workspace: {
      workspaceFolders: [{ uri: { fsPath: folder } }],
      getConfiguration: () => ({ get: (key, fallback) => config[key] ?? fallback }),
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {} })
    }
  };
  const load = Module._load;
  Module._load = function(name, ...args) {
    return name === 'vscode' ? vscode : load.call(this, name, ...args);
  };
  let extension;
  try { extension = require('../extension'); } finally { Module._load = load; }
  const store = new Map([
    ['usageHistory', [
      { route: 'demo/test-932', status: 200, at: 1700000000000, ms: 1200, input: 100, output: 20, reported: 'demo/test-932' },
      { route: 'auto/fast', status: 200, at: 1699999999000, ms: 800, input: 50, output: 10, reported: 'demo/test-1' }
    ]]
  ]);
  await extension.activate({ workspaceState: {get: (k,d) => store.get(k) ?? d, update: (k,v) => store.set(k,v)}, subscriptions: [], secrets: { async get() { return 'fake'; }, onDidChange() {} } });
  t.after(() => extension.deactivate());
  assert.equal(status.command, 'claudeProfileSelector.selectProfile');
  await commands[status.command]();
  await commands['claudeProfileSelector.dashboard']();
  assert.equal(pickers.length, 1);
  const qp = pickers[0];
  assert.equal(qp.ids().length, 40);
  assert.deepEqual(qp.ids().slice(0, 2), ['demo/test-932', 'auto/fast']);
  assert.match(qp.activeItems[0].description, /✅/);
  await qp.click('chevron-right');
  assert.equal(qp.ids().length, 40);
  assert.ok(!qp.ids().includes('demo/test-932'));
  await qp.click('chevron-left');
  assert.equal(qp.ids()[0], 'demo/test-932');
  await qp.click('health');
  assert.match(qp.items[1].description, /1 healthy/);
  await qp.click('back');
  qp.search('reasoning free');
  assert.deepEqual(qp.ids(), ['demo/special']);
  await qp.star(qp.activeItems[0]);
  assert.deepEqual(store.get('favorites'), ['demo/special']);
  await qp.click('history');
  assert.match(qp.title, /History/);
  assert.match(qp.items[0].description, /2 recent workspace requests/);
  await qp.click('back');
  await qp.click('graph');
  assert.ok(qp.items.some(i => i.label === 'Estimated context left'));
  assert.match(qp.items.find(i => i.label === 'Input and output').description, /100 in.*20 out/);
  await qp.click('back');
  assert.equal(qp.value, 'reasoning free');
  assert.deepEqual(qp.ids(), ['demo/special']);
  // Direct shortcut commands switch views inside the open popup without recreating it
  await commands['claudeProfileSelector.showConnection']();
  assert.equal(pickers.length, 1);
  assert.match(qp.title, /Connection/);
  assert.ok(qp.items.some(i => i.label.includes('OmniRoute gateway')));
  await commands['claudeProfileSelector.showHealth']();
  assert.match(qp.title, /Provider health/);
  await commands['claudeProfileSelector.showUsage']();
  assert.match(qp.title, /Overview/);
  await commands['claudeProfileSelector.showHistory']();
  assert.match(qp.title, /History/);
  // Toolbar buttons remain available inside subviews for direct jumping
  await qp.click('connection');
  assert.match(qp.title, /Connection/);
  await commands['claudeProfileSelector.selectProfile']();
  assert.equal(qp.value, 'reasoning free');
  assert.deepEqual(qp.ids(), ['demo/special']);
  qp.search('demo/test-1499');
  assert.deepEqual(qp.ids(), ['demo/test-1499']);
  await qp.accept();
  assert.deepEqual(store.get('recent'), ['demo/test-1499', 'demo/test-932']);
  assert.ok(qp.disposed);
  assert.equal(JSON.parse(fs.readFileSync(settings)).model, 'demo/test-1499');
  const stats = extension._internal.usageItems('auto/fast', { left: 999, quota: 0, reported: 'demo/test-12' });
  assert.equal(stats.find(i => i.label === 'Estimated context left').description, '999');
  assert.equal(stats.find(i => i.label === 'Rate limit remaining').description, '0');
  const deduped = extension._internal.dedupeModelAliases([
    { id: 'gh/foo', owned_by: 'github' },
    { id: 'github/foo', parent: 'gh/foo', owned_by: 'github' },
    { id: 'cua/model-high', owned_by: 'cursor-api' },
    { id: 'cursor-api/model-high', parent: 'cua/model', owned_by: 'cursor-api' },
    { id: 'ds/bar', owned_by: 'deepseek' },
    { id: 'deepseek/bar', parent: 'ds/bar', owned_by: 'deepseek' },
  ], new Set(['ds/bar']));
  assert.deepEqual(deduped.map(m => m.id), ['github/foo', 'cursor-api/model-high', 'ds/bar', 'deepseek/bar']);
  const tip = extension._internal.buildStatusTooltip(
    'auto/best-coding-fast',
    'http://127.0.0.1:20130/workspace/' + 'a'.repeat(64),
    true,
    { reported: 'gpt-4.1', left: 1001986, limit: 1050000, ms: 12100, input: 503, output: 2, at: 1700000000000 },
    { baseUrl: 'http://localhost:20128' }
  );
  assert.equal(tip.isTrusted, true);
  assert.match(tip.value, /127\.0\.0\.1:20130 → localhost:20128/);
  assert.doesNotMatch(tip.value, /a{32}/);
  assert.match(tip.value, /command:claudeProfileSelector\.showUsage/);
  assert.equal(extension._internal.isCompatibleTextModel({ id: 'github/copilot-search-a' }), false);
  assert.equal(extension._internal.isCompatibleTextModel({ id: 'github/exec-agent-b' }), false);
  assert.equal(extension._internal.isCompatibleTextModel({ id: 'github/trajectory-compaction' }), false);
  assert.equal(extension._internal.isCompatibleTextModel({ id: 'github/gpt-4.1' }), true);
});
