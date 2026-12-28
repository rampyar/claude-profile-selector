const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Module = require('node:module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'selector-'));
const originalHome = os.homedir;
os.homedir = () => home;
after(() => {
  os.homedir = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});
const load = Module._load;
Module._load = function(name, ...args) {
  if (name === 'vscode') return { window: { showErrorMessage() {} } };
  return load.call(this, name, ...args);
};
const { applyModel, resolveTargetBaseUrl } = require('../extension')._internal;
Module._load = load;
const local = folder => path.join(folder, '.claude', 'settings.local.json');
const globalFile = path.join(home, '.claude', 'settings.json');
const direct = { useProxy: 'never', baseUrl: 'http://localhost:20128', writeGlobalSettings: true };

test('preserves settings and refuses malformed local or global files', async () => {
  const folder = path.join(home, 'direct');
  fs.mkdirSync(path.dirname(local(folder)), { recursive: true });
  const original = '{"env":{"OTHER":"keep"},"permissions":{}}';
  fs.writeFileSync(local(folder), original);
  fs.mkdirSync(path.dirname(globalFile), { recursive: true });
  fs.writeFileSync(globalFile, '{');
  const select = () => applyModel('test/model', folder, { config: direct });
  assert.equal((await select()).ok, false);
  assert.equal(fs.readFileSync(local(folder), 'utf8'), original);
  assert.equal(fs.readFileSync(globalFile, 'utf8'), '{');
  fs.writeFileSync(globalFile, '{}');
  for (const bad of ['{', 'null', '[]', '{"env":"broken"}']) {
    fs.writeFileSync(local(folder), bad);
    assert.equal((await select()).ok, false);
    assert.equal(fs.readFileSync(local(folder), 'utf8'), bad);
    assert.equal(fs.readFileSync(globalFile, 'utf8'), '{}');
  }
  fs.writeFileSync(local(folder), original);
  assert.equal((await select()).ok, true);
  const result = JSON.parse(fs.readFileSync(local(folder)));
  assert.equal(result.env.OTHER, 'keep');
  assert.deepEqual(result.permissions, {});
  assert.equal(result.env.ANTHROPIC_BASE_URL, direct.baseUrl);
  assert.equal(JSON.parse(fs.readFileSync(globalFile)).model, 'test/model');
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('auto detection, isolated live swaps and upstream forwarding', { timeout: 10000 }, async t => {
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.end(JSON.stringify({ url: req.url, auth: req.headers.authorization, ...JSON.parse(raw || '{}') }));
  });
  const baseUrl = 'http://127.0.0.1:' + await listen(upstream) + '/gateway';
  t.after(() => upstream.close());
  const spare = http.createServer();
  const proxyPort = await listen(spare);
  spare.close();
  const config = { baseUrl, proxyPort, useProxy: 'auto', writeGlobalSettings: false };
  const unrelated = await resolveTargetBaseUrl({ ...config, proxyPort: upstream.address().port });
  assert.equal(unrelated.viaProxy, false);
  const child = spawn(process.execPath, [require.resolve('../proxy')], {
    windowsHide: true, env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
      PROXY_PORT: String(proxyPort), OMNIROUTE_BASE_URL: baseUrl }
  });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  assert.equal((await resolveTargetBaseUrl({ ...config, baseUrl: direct.baseUrl })).viaProxy, false);
  const select = async (folder, model) => {
    const result = await applyModel(model, path.join(home, folder), { config });
    assert.equal(result.viaProxy, true);
    return result.targetUrl;
  };
  const a = await select('one', 'A');
  const b = await select('two', 'B');
  const send = async url => (await fetch(url + '/v1/messages?beta=true', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
    body: JSON.stringify({ model: 'initial' })
  })).json();
  assert.deepEqual(await send(a), { model: 'A', auth: 'Bearer test', url: '/gateway/v1/messages?beta=true' });
  assert.equal(await select('one', 'C'), a);
  assert.equal((await send(a)).model, 'C');
  assert.equal((await send(b)).model, 'B');
  assert.equal((await send('http://127.0.0.1:' + proxyPort)).model, 'initial');
});

test('managed proxy uses the selected combo, isolates keys and measures streamed usage', async t => {
  const { createProxy } = require('../proxy');
  const { remaining } = require('../usage');
  const id = 'c'.repeat(64);
  const dir = path.join(home, '.claude', 'omniroute-workspaces');
  fs.mkdirSync(dir, {recursive:true});
  const change = model => fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({model}));
  change('auto/best-reasoning');
  const events = [], received = [];
  const body = 'data: {"type":"message_start","message":{"model":"provider/alpha","usage":{"input_tokens":100,"cache_read_input_tokens":250,"cache_creation_input_tokens":12}}}\r\n\r\n' +
    'data: {"type":"content_block_delta","delta":{"text":"private text"}}\n\n' +
    'data: {"type":"message_delta","usage":{"output_tokens":38}}\n\n';
  const upstream = http.createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push([req.headers.authorization, req.headers['x-api-key'], JSON.parse(raw).model]);
    if (received.length === 1) {
      res.writeHead(200, {'content-type':'text/event-stream','x-ratelimit-remaining-tokens':'12345'});
      res.write(body.slice(0, 67));
      change('auto/fast');
      setTimeout(() => res.end(body.slice(67)), 15);
    } else {
      res.end(JSON.stringify({model:'provider/beta', usage:{input_tokens:1,output_tokens:2}}));
    }
  });
  const baseUrl = 'http://127.0.0.1:' + await listen(upstream);
  t.after(() => upstream.close());
  const server = createProxy({ workspace:id, baseUrl, getKey:()=> 'test-secret', publish:s=>events.push(s) });
  const root = 'http://127.0.0.1:' + await listen(server);
  t.after(() => server.close());
  const send = scope => fetch(root+'/workspace/'+scope+'/v1/messages?beta=true', {
    method:'POST', headers:{'content-type':'application/json','x-api-key':'client'},body:'{"model":"stale"}'
  });
  assert.equal((await send('d'.repeat(64))).status,404);
  assert.equal(await (await send(id)).text(),body);
  const first = events.at(-1);
  assert.equal(first.reported,'provider/alpha');
  assert.equal(first.quota,12345);
  assert.equal(remaining(first,1000),600);
  assert.equal(remaining(first,null),null);
  assert.equal(remaining(events[0],1000),null);
  await (await send(id)).text();
  assert.deepEqual(received,[['Bearer test-secret',undefined,'auto/best-reasoning'],['Bearer test-secret',undefined,'auto/fast']]);
  assert.equal(events.at(-1).reported,'provider/beta');
  assert.equal(remaining(events.at(-1),1000),997);
  assert.doesNotMatch(JSON.stringify(events),/private text|test-secret/);
});

test('HTTP 200 stream errors display a safe diagnosis without upstream text', async () => {
  const { PassThrough } = require('node:stream');
  const { observe, remaining } = require('../usage');
  const response = Object.assign(new PassThrough(), { statusCode:200, complete:true,
    headers:{'content-type':'text/event-stream'} });
  let stats;
  observe(response, 'auto/fast', s => { stats = s; });
  const closed = once(response, 'close');
  response.end('data: {"type":"error","error":{"message":"Maximum combo retry limit reached (sensitive)"}}\n\n');
  await closed;
  assert.equal(stats.failed,true);
  assert.match(stats.reason,/combo retries/);
  assert.doesNotMatch(JSON.stringify(stats), /sensitive/);
  assert.equal(remaining(stats,1000),null);
});

test('idle upstream stops once with 504 and no replay', { timeout: 3000 }, async t => {
  const { createProxy } = require('../proxy');
  const workspace = 'b'.repeat(64);
  const dir = path.join(home, '.claude', 'omniroute-workspaces');
  fs.mkdirSync(dir, { recursive:true });
  fs.writeFileSync(path.join(dir, workspace + '.json'), '{"model":"auto/fast"}');
  let requests = 0, last;
  const upstream = http.createServer(req => { requests++; req.resume(); });
  const baseUrl = 'http://127.0.0.1:' + await listen(upstream);
  t.after(() => upstream.close());
  const proxy = createProxy({ workspace, baseUrl, timeoutMs: 120, publish: s => { last = s; } });
  const url = 'http://127.0.0.1:' + await listen(proxy) + '/workspace/' + workspace + '/v1/messages';
  t.after(() => proxy.close());
  const response = await fetch(url, { method:'POST', body:'{"model":"demo"}', headers:{'content-type':'application/json'} });
  assert.equal(response.status,504);
  assert.equal(last.status,504);
  assert.ok(last.ms >= 100);
  assert.equal(requests,1);
  await response.text();
  upstream.close();
  const offline = await fetch(url,{method:'POST',body:'{}'});
  assert.equal(offline.status,502);
  assert.equal(last.offline,true);
});

test('cost estimates respect reported price units and missing cache rates', () => {
  const { estimate, contextBar, priceLabel } = require('../insights');
  const s = { status:200, route:'auto/fast', reported:'prov/name',input:500,output:100 };
  assert.equal(estimate(s, []), null);
  assert.equal(estimate(s,[{id:'prov/name',pricing:{input:null,output:0}}]),null);
  assert.equal(estimate(s,[{id:'prov/name',pricing:{input:1,output:5}}]),0.001);
  assert.equal(estimate(s,[{id:'prov/name',pricing:{prompt:'0.000001',completion:'0.000005'}}]),0.001);
  assert.equal(estimate({...s,read:42},[{id:'prov/name',pricing:{input:1,output:5}}]),null);
  assert.equal(estimate(s,[{id:'prov/name',isFree:true}]),0);
  assert.match(priceLabel({id:'unknown'}), /unavailable/);
  assert.match(contextBar({left:125,limit:500}),/75% used/);
});

test('cancelActive aborts an in-flight proxy request immediately with 499 and no replay', { timeout: 3000 }, async t => {
  const { createProxy } = require('../proxy');
  const workspace = 'e'.repeat(64);
  const dir = path.join(home, '.claude', 'omniroute-workspaces');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, workspace + '.json'), '{"model":"auto/fast"}');
  let requests = 0, last;
  const upstream = http.createServer(req => { requests++; req.resume(); });
  const baseUrl = 'http://127.0.0.1:' + await listen(upstream);
  t.after(() => upstream.close());
  const proxy = createProxy({ workspace, baseUrl, timeoutMs: 10000, publish: s => { last = s; } });
  const url = 'http://127.0.0.1:' + await listen(proxy) + '/workspace/' + workspace + '/v1/messages';
  t.after(() => proxy.close());
  const pending = fetch(url, { method: 'POST', body: '{"model":"demo"}', headers: { 'content-type': 'application/json' } });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(proxy.activeCount(), 1);
  assert.deepEqual(proxy.activeRoutes(), ['auto/fast']);
  assert.equal(proxy.cancelActive(), 1);
  const response = await pending;
  assert.equal(response.status, 499);
  assert.equal(last.cancelled, true);
  assert.equal(last.failed, true);
  assert.equal(proxy.activeCount(), 0);
  assert.equal(requests, 1);
});
