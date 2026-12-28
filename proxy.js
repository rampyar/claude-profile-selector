#!/usr/bin/env node
/**
 * OmniRoute Hot-Swap Proxy (OmniRoute 3.8+ compatible)
 *
 * - Sits between Claude Code and OmniRoute (default port 20130 -> 20128)
 * - Reads the selected workspace model on each request
 * - Swaps the model on every outgoing POST request automatically
 * - Preserves Authorization / x-api-key headers (and optionally injects OMNIROUTE_API_KEY)
 * - Strips transfer-encoding when rewriting buffered JSON bodies
 *
 * Env overrides:
 *   OMNIROUTE_BASE_URL  (default: http://localhost:20128)
 *   OMNIROUTE_API_KEY   (optional fallback auth header if client omits one)
 *   PROXY_PORT          (default: 20130)
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ─── Config ───────────────────────────────────────────────────────────────────

const OMNIROUTE_BASE_URL = (process.env.OMNIROUTE_BASE_URL || 'http://localhost:20128')
  .trim()
  .replace(/\/+$/, '')
  .replace(/\/v1$/i, '');
const FALLBACK_API_KEY = (process.env.OMNIROUTE_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || '').trim();
const PROXY_PORT = Number(process.env.PROXY_PORT) || 20130;

// Shared state file written by the profile-selector extension on every model switch
const STATE_FILE = path.join(os.homedir(), '.claude', 'omniroute-active-model.json');
const STATE_DIR = path.dirname(STATE_FILE);
function readModel(id) {
  const file = id ? path.join(STATE_DIR, 'omniroute-workspaces', id + '.json') : STATE_FILE;
  try {
    const { model } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof model === 'string' ? model : null;
  } catch { return null; }
}

const { observe } = require('./usage');
function createProxy({ baseUrl = OMNIROUTE_BASE_URL, workspace, getKey, publish, timeoutMs = 90000 } = {}) {
  const targetUrl = new URL(baseUrl);
  const targetClient = targetUrl.protocol === 'https:' ? https : http;
  const targetDefaultPort = targetUrl.protocol === 'https:' ? 443 : 80;
  const OMNIROUTE_HOST = targetUrl.hostname;
  const OMNIROUTE_PORT = Number(targetUrl.port) || targetDefaultPort;
  const gateway = require('crypto').createHash('sha256').update(targetUrl.href).digest('hex');
  const prefix = targetUrl.pathname.replace(/\/+$/, '');
  const activeRequests = new Set();

  const server = http.createServer((clientReq, clientRes) => {
    if (clientReq.method === 'GET' && clientReq.url === '/_selector/status') {
      clientRes.writeHead(200, { 'Content-Type': 'application/json' });
      return clientRes.end(JSON.stringify({ selector: 1, gateway }));
    }
    const scope = /^\/workspace\/([a-f0-9]{64})(?=\/)/.exec(clientReq.url);
    const upstreamPath = scope ? clientReq.url.slice(scope[0].length) : clientReq.url;
    if (workspace && (scope?.[1] !== workspace || !/^\/v1\/(messages(?:\/count_tokens)?|models(?:\/health)?|chat\/completions|responses)(?:\?|$)/.test(upstreamPath))) {
      clientRes.writeHead(404);
      return clientRes.end();
    }
    const bodyChunks = [];

    let bytes = 0;
    clientReq.on('error', () => clientRes.destroy());
    clientReq.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= 64 * 1024 * 1024) bodyChunks.push(chunk);
      else if (!clientRes.headersSent) { clientRes.writeHead(413); clientRes.end(); }
    });
    clientReq.on('end', () => {
      if (clientRes.writableEnded) return;
      const rawBody = Buffer.concat(bodyChunks);
      let finalBody = rawBody;

      // Hot-swap model in JSON POST requests
      const currentModel = clientReq.method === 'POST' && readModel(scope?.[1]);
      const contentType = String(clientReq.headers['content-type'] || '');
      if (
        clientReq.method === 'POST' &&
        currentModel &&
        rawBody.length > 0 &&
        (!contentType || contentType.includes('application/json'))
      ) {
        try {
          const json = JSON.parse(rawBody.toString('utf-8'));
          if (json && typeof json === 'object' && json.model !== undefined) {
            json.model = currentModel;
            finalBody = Buffer.from(JSON.stringify(json));
          }
        } catch {}
      }

      // Forward headers cleanly to OmniRoute
      const headers = { ...clientReq.headers };
      delete headers['host'];
      delete headers['transfer-encoding'];
      if (finalBody.length > 0 || clientReq.method === 'POST' || clientReq.method === 'PUT' || clientReq.method === 'PATCH') {
        headers['content-length'] = finalBody.length;
      } else {
        delete headers['content-length'];
      }

      const tracked = currentModel && /^\/v1\/(messages|chat\/completions|responses)(?:\?|$)/.test(upstreamPath);
      if (tracked) headers['accept-encoding'] = 'identity';
      const key = getKey?.();
      if (workspace && key) {
        delete headers['x-api-key'];
        headers.authorization = 'Bearer ' + key;
      }
      // Optional fallback auth if the client omitted auth headers
      if (!workspace && FALLBACK_API_KEY && !headers['authorization'] && !headers['x-api-key']) {
        headers['authorization'] = `Bearer ${FALLBACK_API_KEY}`;
      }

      const opts = {
        hostname: OMNIROUTE_HOST,
        port: OMNIROUTE_PORT,
        path: prefix + upstreamPath,
        method: clientReq.method,
        headers,
      };

      const started = Date.now();
      let upstream;
      let activeEntry = null;
      const proxyReq = targetClient.request(opts, (proxyRes) => {
        upstream = proxyRes;
        if (tracked && publish) observe(proxyRes, currentModel, publish, started);
        proxyRes.on('error', () => clientRes.destroy());
        proxyRes.once('close', () => { if (activeEntry) activeRequests.delete(activeEntry); });
        clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(clientRes);
      });

      if (tracked) {
        activeEntry = {
          route: currentModel,
          started,
          cancelled: false,
          cancel() {
            if (this.cancelled) return false;
            this.cancelled = true;
            if (upstream) upstream.selectorCancelled = true;
            proxyReq.destroy(Object.assign(new Error('Cancelled by user'), { code: 'ECANCELLED' }));
            return true;
          },
        };
        activeRequests.add(activeEntry);
      }

      // Bound idle time, not total generation time. Never replay a billable request.
      if (tracked && timeoutMs > 0) {
        proxyReq.setTimeout(timeoutMs, () => {
          if (upstream) upstream.selectorTimeout = true;
          proxyReq.destroy(Object.assign(new Error('Gateway timed out'), { code: 'ETIMEDOUT' }));
        });
      }
      clientRes.on('close', () => {
        if (activeEntry) activeRequests.delete(activeEntry);
        proxyReq.destroy();
      });
      proxyReq.on('error', err => {
        if (activeEntry) activeRequests.delete(activeEntry);
        if (clientRes.destroyed) return;
        const cancelled = err.code === 'ECANCELLED';
        const timedOut = err.code === 'ETIMEDOUT';
        const status = cancelled ? 499 : timedOut ? 504 : 502;
        const reason = cancelled
          ? 'Cancelled from Model Selector.'
          : timedOut ? 'Gateway timed out. Switch routes or retry.' : 'OmniRoute unreachable. Check the gateway.';
        if (tracked && publish) publish({ route: currentModel, status, at: started, failed: true,
          cancelled, pending: false, ms: Date.now() - started, reason, offline: err.code === 'ECONNREFUSED' });
        if (clientRes.headersSent) return clientRes.destroy();
        clientRes.writeHead(status, { 'Content-Type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { message: reason, type: cancelled ? 'cancelled' : 'proxy_error' } }));
      });

      if (finalBody.length > 0) proxyReq.write(finalBody);
      proxyReq.end();
    });
  });

  server.activeCount = () => activeRequests.size;
  server.activeRoutes = () => [...activeRequests].map(entry => entry.route);
  server.cancelActive = () => {
    let count = 0;
    for (const entry of [...activeRequests]) {
      activeRequests.delete(entry);
      if (entry.cancel()) count++;
    }
    return count;
  };
  return server;
}
module.exports = { createProxy };
if (require.main === module) {
  const server = createProxy();
  // ─── Start ────────────────────────────────────────────────────────────────────



  server.listen(PROXY_PORT, '127.0.0.1', () => {
    console.log(`
    ┌─────────────────────────────────────────────────────┐
    │  OmniRoute Hot-Swap Proxy                           │
    │                                                     │
    │  Proxy:     http://127.0.0.1:${PROXY_PORT}                │
    │  Gateway:   ${OMNIROUTE_BASE_URL}
    │  Default:   ${STATE_FILE.replace(os.homedir(), '~')}
    │  Auth:      ${FALLBACK_API_KEY ? 'client + fallback key' : 'passthrough from client'}
    │                                                     │
    │  Change model in VS Code → takes effect instantly!  │
    │  No Claude terminal restart needed.                 │
    └─────────────────────────────────────────────────────┘
  `);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n❌  Port ${PROXY_PORT} already in use. Kill existing process first:\n   netstat -ano | findstr :${PROXY_PORT}\n`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });

  process.on('SIGINT', () => { console.log('\nProxy stopped.'); server.close(); process.exit(0); });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });

}
