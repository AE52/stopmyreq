// Match and replace: change requests and responses while they pass through.
// rule: { enabled, name, where, mode: 'text'|'regex', ignoreCase, find, replace, inScope }
//
// url and status work on the whole value ("https://a.com/x", "404 Not Found"), body on the decoded text,
// header on each "Name: value" line: an empty result removes the line, an empty find adds the replacement as a new header.
// An empty find for the status always sets it. In regex mode $1 is a group and \n a new line.
const http = require('http');
const R = require('./raw');
const { guarded } = require('./guard');

const WHERE = ['req-url', 'req-header', 'req-body', 'res-status', 'res-header', 'res-body'];
const MAX_REPLACE_BODY = 20 * 1024 * 1024; // bigger bodies pass through unchanged
// These belong to the connection, the proxy sets them itself
const FRAMING = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'proxy-connection', 'upgrade', 'te', 'trailer']);
const LIVE_TYPES = /^(text\/event-stream|multipart\/x-mixed-replace|audio\/|video\/)/i;

const get = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];

function cleanRule(r) {
  return {
    enabled: r?.enabled !== false,
    name: String(r?.name ?? '').slice(0, 200),
    where: WHERE.includes(r?.where) ? r.where : 'req-header',
    mode: r?.mode === 'regex' ? 'regex' : 'text',
    ignoreCase: !!r?.ignoreCase,
    find: String(r?.find ?? ''),
    replace: String(r?.replace ?? ''),
    inScope: !!r?.inScope,
  };
}

const cleanRules = (rules) => (Array.isArray(rules) ? rules.filter((r) => r && typeof r === 'object').map(cleanRule) : []);

const headerLine = (line) => {
  const i = line.indexOf(':');
  if (i <= 0) throw new Error('Write the header as Name: value');
  const pair = [line.slice(0, i).trim(), line.slice(i + 1).trim()];
  http.validateHeaderName(pair[0]);
  http.validateHeaderValue(pair[0], pair[1]);
  return pair;
};

function ruleError(rule) {
  const r = cleanRule(rule);
  if (r.mode === 'regex') {
    try { new RegExp(r.find); } catch (e) { return e.message.replace(/^Invalid regular expression: (\/.*\/\w*: )?/s, ''); }
  }
  if (r.find) return '';
  if (/-(url|body)$/.test(r.where)) return 'Enter the text to find.';
  if (r.where === 'res-status') return /^[2-5]\d\d( |$)/.test(r.replace) ? '' : 'Enter a status such as 200 OK.';
  if (!r.replace) return 'Enter the text to find, or a header to add.';
  try { headerLine(r.replace); } catch (e) { return e.message; }
  return '';
}

function compile(rule, index) {
  const literal = rule.mode === 'text';
  const source = literal ? rule.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : rule.find;
  const re = new RegExp(source, `gm${rule.ignoreCase ? 'i' : ''}`);
  const by = literal ? () => rule.replace : rule.replace.replace(/\\([nrt\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', '\\': '\\' }[c]));
  // Returns [new text, number of hits]
  const swap = (text) => guarded(() => {
    const hits = text.match(re)?.length || 0;
    return hits ? [text.replace(re, by), hits] : [text, 0];
  });
  return { ...rule, index, swap };
}

class Replacer {
  constructor(rules) {
    this.rules = cleanRules(rules).map((r, i) => (r.enabled && !ruleError(r) ? compile(r, i) : null)).filter(Boolean);
  }

  pick(kind, inScope) { return this.rules.filter((r) => !r.off && r.where.startsWith(kind) && (inScope || !r.inScope)); }

  wantsRequestBody(inScope) { return this.pick('req-body', inScope).length > 0; }

  // Bodies that never end or can't be decoded are left alone
  wantsResponseBody(inScope, { method, status, headers }) {
    if (!this.pick('res-body', inScope).length) return false;
    if (method === 'HEAD' || status === 204 || status === 206 || status === 304) return false;
    return !LIVE_TYPES.test(get(headers, 'content-type') || '');
  }

  // msg: { url, headers, body: Buffer or null if it is not available }
  // Returns the changed message with hits: [{ index, name, count, error }], or null if no rule matched
  request(msg, inScope) {
    return this.run(this.pick('req', inScope), msg);
  }

  // msg: { status, statusText, headers, body }
  response(msg, inScope) {
    return this.run(this.pick('res', inScope), msg);
  }

  run(rules, msg) {
    const out = { ...msg, hits: [] };
    for (const r of rules) {
      let count = 0;
      let error;
      try { count = STEP[r.where.slice(4)](r, out); } catch (e) {
        error = e.message;
        if (e.slow) r.off = true; // don't let it block every request
      }
      if (count || error) out.hits.push({ index: r.index, name: r.name, count, error });
    }
    return out.hits.length ? out : null;
  }
}

const STEP = {
  url(r, m) {
    const [text, n] = r.swap(m.url);
    if (!n || text === m.url) return 0;
    const from = new URL(m.url);
    const to = new URL(text);
    if (!/^https?:$/.test(to.protocol)) throw new Error('The new URL is not http or https');
    m.url = to.href;
    if (to.host !== from.host) m.headers = m.headers.map(([k, v]) => (k.toLowerCase() === 'host' && v === from.host ? [k, to.host] : [k, v]));
    return n;
  },

  status(r, m) {
    const [text, n] = r.find ? r.swap(`${m.status} ${m.statusText || ''}`.trim()) : [r.replace, 1];
    if (!n) return 0;
    const p = text.match(/^([2-5]\d\d)(?: (.*))?$/);
    if (!p) throw new Error(`"${text}" is not a status`);
    // Only the number was replaced: the old text does not fit any more
    const same = p[2] === m.statusText && Number(p[1]) !== m.status;
    [m.status, m.statusText] = [Number(p[1]), same ? http.STATUS_CODES[p[1]] || '' : p[2] || ''];
    return n;
  },

  header(r, m) {
    if (!r.find) { m.headers = [...m.headers, headerLine(r.replace)]; return 1; }
    let total = 0;
    const headers = [];
    for (const [k, v] of m.headers) {
      const [text, n] = FRAMING.has(k.toLowerCase()) ? ['', 0] : r.swap(`${k}: ${v}`);
      if (!n) { headers.push([k, v]); continue; }
      total += n;
      for (const line of text.split(/\r?\n/)) if (line.trim()) headers.push(headerLine(line));
    }
    m.headers = headers;
    return total;
  },

  body(r, m) {
    if (!m.body?.length) return 0;
    const plain = R.unpack(m.body, get(m.headers, 'content-encoding'));
    if (!plain) throw new Error('The body could not be decoded');
    // Other charsets and binary data keep every byte that is not replaced
    const utf8 = R.bufToText(plain);
    const [text, n] = r.swap(utf8 ?? plain.toString('latin1'));
    if (!n) return 0;
    if (utf8 == null && /[^\x00-\xff]/.test(text)) throw new Error('The body is not UTF-8, the replacement does not fit');
    m.body = Buffer.from(text, utf8 == null ? 'latin1' : 'utf8');
    m.headers = m.headers.filter(([k]) => k.toLowerCase() !== 'content-encoding');
    return n;
  },
};

module.exports = { Replacer, cleanRules, ruleError, MAX_REPLACE_BODY, FRAMING, LIVE_TYPES };
