// Sending for the tools that make many requests: a gate (scope and kill switch) before every single one, and limits.
const http = require('http');
const https = require('https');
const net = require('net');
const R = require('./raw');
const { textStart } = require('./body');

const TIMEOUT = 20000;
const MAX_READ = 2 * 1024 * 1024;  // bytes read per response
const MAX_TEXT = 256 * 1024;       // text kept for matching
const MAX_HOPS = 5;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length']);
const find = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];

// fatal: the whole run has to end, not only this request
class GateError extends Error {
  constructor(message, fatal = false) { super(message); this.name = 'GateError'; this.fatal = fatal; }
}

class Gate {
  // scope() gives the current Scope, killed() the kill switch
  constructor({ scope, killed }) {
    this.scope = scope;
    this.killed = killed;
  }

  check(url, headers = []) {
    if (this.killed()) throw new GateError('The kill switch is on', true);
    const scope = this.scope();
    if (!scope || scope.empty) throw new GateError('The scope is empty. Add the hosts you are allowed to test first.', true);
    let u;
    try { u = new URL(url); } catch { throw new GateError('Not a valid URL'); }
    if (!/^https?:$/.test(u.protocol)) throw new GateError(`Can't send to ${u.protocol}`);
    if (!scope.matches(u.href)) throw new GateError(`${u.host} is not in scope for this URL`);
    // A different Host header can reach another site behind the same address
    for (const [k, v] of headers) {
      if (k.toLowerCase() !== 'host') continue;
      const host = String(v).toLowerCase();
      if (host === u.host) continue;
      const other = new URL(u.href);
      other.host = host;
      if (other.host !== host && other.host !== host.replace(/:(80|443)$/, '')) throw new GateError('Not a valid Host header');
      if (!scope.matches(other.href)) throw new GateError(`The Host header ${host} is not in scope`);
    }
  }
}

function headerObject(pairs) {
  const obj = {};
  for (const [k, v] of pairs) {
    if (HOP.has(k.toLowerCase())) continue;
    if (obj[k] === undefined) obj[k] = v;
    else obj[k] = [].concat(obj[k], v);
  }
  return obj;
}

// One request, no redirects. Reads at most MAX_READ bytes of the body.
function sendOnce({ method, url, headers, body }, { signal, timeout = TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');
    const hdrs = headerObject(headers);
    if (buf.length || !['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(method)) hdrs['content-length'] = String(buf.length);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const t0 = Date.now();
    const req = (u.protocol === 'https:' ? https : http).request({
      hostname: host, port: u.port || undefined, path: u.pathname + u.search, method, headers: hdrs, signal,
      ...(net.isIP(host) ? {} : { servername: host }),
    });
    const timer = setTimeout(() => req.destroy(new Error(`Timed out (${timeout / 1000} s)`)), timeout);
    let settled = false;
    const end = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    req.on('error', (e) => end(reject, e));
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      const finish = (cut) => end(resolve, { status: res.statusCode, statusText: res.statusMessage, headers: R.pairsFromRaw(res.rawHeaders),
        body: Buffer.concat(chunks), size, cut, ms: Date.now() - t0 });
      res.on('data', (c) => {
        size += c.length;
        chunks.push(c);
        if (size >= MAX_READ) { finish(true); req.destroy(); }
      });
      res.on('end', () => finish(false));
      res.on('error', (e) => end(reject, e));
      res.on('close', () => end(reject, new Error('The connection was closed early')));
    });
    req.end(buf);
  });
}

// Checks the gate, sends, and follows redirects only while they stay in scope.
// extra(url) can add its own check and throws to refuse.
async function sendGated(gate, req, { follow = false, signal, timeout, extra } = {}) {
  let cur = { ...req };
  const notes = [];
  let ms = 0;
  for (let hop = 0; ; hop++) {
    gate.check(cur.url, cur.headers);
    extra?.(cur.url);
    const r = await sendOnce(cur, { signal, timeout });
    ms += r.ms;
    const loc = follow && [301, 302, 303, 307, 308].includes(r.status) && find(r.headers, 'location');
    const result = { ...r, ms, notes, url: cur.url };
    if (!loc) return result;
    if (hop >= MAX_HOPS) { notes.push('Stopped after 5 redirects'); return result; }
    let next;
    try { next = new URL(loc, cur.url); } catch { notes.push('The redirect has no valid address'); return result; }
    next.hash = '';
    const from = new URL(cur.url);
    let { method, body, headers } = cur;
    if (r.status === 303 || ([301, 302].includes(r.status) && method === 'POST')) {
      method = method === 'HEAD' ? 'HEAD' : 'GET';
      body = '';
      headers = headers.filter(([k]) => !/^content-/i.test(k));
    }
    headers = headers.filter(([k]) => k.toLowerCase() !== 'host').concat([['Host', next.host]]);
    if (next.origin !== from.origin) headers = headers.filter(([k]) => !/^(authorization|cookie)$/i.test(k));
    try { gate.check(next.href, headers); extra?.(next.href); } catch (e) {
      if (e.fatal) throw e;
      notes.push(`Redirect not followed: ${e.message}`);
      return result;
    }
    notes.push(`${r.status} → ${next.href}`);
    cur = { method, url: next.href, headers, body };
  }
}

// Raw text of a response for display and matching, unpacked within a limit
async function responseText(r, max = MAX_TEXT) {
  let body = await textStart(r.body, r.headers, max, { any: true });
  if (body.includes('\0')) body = R.BINARY_PLACEHOLDER;
  else if (r.cut || body.length >= max) body += '\n\n[... truncated]';
  return R.buildRawResponse({ status: r.status, statusText: r.statusText, headers: r.headers, body });
}

module.exports = { Gate, GateError, sendOnce, sendGated, responseText, MAX_READ };
