'use strict';
const { StringDecoder } = require('string_decoder');

// Observe the response without changing its bytes or retaining conversation text.
function observe(res, route, publish, started = Date.now()) {
  const headers = res.headers;
  const stats = { route, status: res.statusCode, at: started, pending: true, headersMs: Date.now() - started };
  for (const key of ['x-ratelimit-remaining-tokens', 'anthropic-ratelimit-tokens-remaining']) {
    if (/^\d+$/.test(headers[key])) stats.quota = Number(headers[key]);
  }
  const model = headers['x-omniroute-model'] || headers['x-resolved-model'];
  if (typeof model === 'string') stats.resolved = model.slice(0, 180);
  const decoder = new StringDecoder('utf8');
  const stream = /text\/event-stream/i.test(headers['content-type'] || '');
  let buffer = '', dropping = false;
  function parse(text) {
    let data;
    try { data = JSON.parse(text); } catch { return; }
    if (!data || typeof data !== 'object') return;
    if (data.error || data.type === 'error') {
      stats.failed = true;
      // Only expose known error categories. Raw upstream messages may contain private data.
      if (/without a price|unpriced|budget cannot be enforced/i.test(data.error?.message || data.message || data.error)) {
        stats.reason = 'Missing price. Review unpriced usage in OmniRoute before retrying.';
      } else if (/combo retry limit/i.test(data.error?.message || data.message || data.error)) {
        stats.reason = 'OmniRoute exhausted its combo retries. Check provider availability and combo settings in OmniRoute.';
      }
    }
    const msg = data.message || data.response || data;
    if (typeof msg.model === 'string') stats.reported = msg.model.slice(0, 180);
    const usage = msg.usage || data.usage;
    if (!usage) return;
    const fields = {
      input: usage.input_tokens ?? usage.prompt_tokens,
      output: usage.output_tokens ?? usage.completion_tokens,
      read: usage.cache_read_input_tokens,
      write: usage.cache_creation_input_tokens
    };
    for (const [key, value] of Object.entries(fields)) {
      if (Number.isSafeInteger(value) && value >= 0) stats[key] = value;
    }
  }
  publish({ ...stats });
  res.on('data', chunk => {
    if (res.headers['content-encoding'] && headers['content-encoding'] !== 'identity') return;
    buffer += decoder.write(chunk);
    if (stream) {
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!dropping && line.startsWith('data:')) parse(line.slice(5));
        dropping = false;
      }
    }
    if (buffer.length > 2 * 1024 * 1024) { buffer = ''; dropping = true; }
  });
  res.once('close', () => {
    if (!dropping) parse(stream ? buffer.replace(/^data:/, '') : buffer);
    if (res.selectorCancelled) {
      stats.failed = true;
      stats.cancelled = true;
      stats.status = 499;
      stats.reason = 'Cancelled from Model Selector.';
    } else if (res.selectorTimeout) {
      stats.failed = true;
      stats.status = 504;
      stats.reason = 'Stream stalled. Choose a different route before retrying.';
    }
    if (!res.complete || stats.status >= 400) stats.failed = true;
    if (stats.failed && !stats.reason) {
      if (stats.status === 429) stats.reason = 'Gateway rate limit reached.';
      else if (stats.status === 502) stats.reason = 'Gateway unreachable. Check that OmniRoute is running.';
      else if (stats.status === 503) stats.reason = 'Gateway unavailable. Check the route and connected providers.';
    }
    publish({ ...stats, pending: false, ms: Date.now() - started });
  });
}

function remaining(stats, limit) {
  if (!limit || stats?.pending || stats?.failed || stats?.status !== 200 ||
      stats.input == null || stats.output == null) return null;
  return Math.max(0, limit - stats.input - stats.output - (stats.read || 0) - (stats.write || 0));
}

module.exports = { observe, remaining };
