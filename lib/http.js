'use strict';

const http = require('http');
const https = require('https');

class OmniRouteHttpError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'OmniRouteHttpError';
    this.statusCode = statusCode;
  }
}

function httpRequestJson(urlStr, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(new Error(`Invalid OmniRoute URL "${urlStr}": ${e.message}`));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = { Accept: 'application/json', ...headers };
    if (body !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }

    const req = client.request(parsed, { method, headers: reqHeaders, timeout }, (res) => {
      res.setEncoding('utf8');
      res.on('error', reject);
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try {
          json = raw ? JSON.parse(raw) : null;
        } catch {}
        resolve({ statusCode: res.statusCode || 0, headers: res.headers, raw, json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('OmniRoute request timed out'));
    });

    if (body !== null) req.write(body);
    req.end();
  });
}

function buildAuthHeaders(apiKey) {
  if (!apiKey) return {};
  return { Authorization: `Bearer ${apiKey}` };
}

function extractErrorMessage(res) {
  const err = res?.json?.error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err?.message) return String(err.message);
  if (res?.json?.message) return String(res.json.message);
  if (res?.raw && res.raw.length < 200) return res.raw.trim();
  return `HTTP ${res?.statusCode || 'error'}`;
}

module.exports = {
  OmniRouteHttpError,
  httpRequestJson,
  buildAuthHeaders,
  extractErrorMessage,
};
