// Findings of the passive and active checks: one entry per problem and host, plus HTML and JSON export.
const { EventEmitter } = require('events');

const SEVERITIES = ['high', 'medium', 'low', 'info'];
const MAX_FINDINGS = 2000;
const MAX_URLS = 5;
const MAX_NOTES = 10;
const KINDS = ['passive', 'active', 'script'];
const rank = (f) => SEVERITIES.indexOf(f.severity);
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

// Enough to find the value again, not enough to use it. Reports get shared.
function mask(value) {
  const s = String(value);
  return s.length <= 8 ? '•'.repeat(Math.min(8, s.length)) : `${s.slice(0, 4)}•••• (${s.length} characters)`;
}

// Hides values of parameters in a URL when the name says it is a secret
const SECRET_PARAM = /^(access[_-]?token|auth[_-]?token|id[_-]?token|refresh[_-]?token|token|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|pwd|session[_-]?id|session[_-]?token|sessid|phpsessid|jsessionid|sid|jwt|private[_-]?key)$/i;
function safeUrl(url) {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.hash = '';
    for (const k of new Set(u.searchParams.keys())) if (SECRET_PARAM.test(k)) u.searchParams.set(k, 'hidden');
    return clip(u, 300);
  } catch { return clip(url, 300); }
}

class FindingStore extends EventEmitter {
  constructor(max = MAX_FINDINGS) {
    super();
    this.max = max;
    this.map = new Map();
    this.seq = 0;
    this.dropped = 0;
    this.timer = null;
  }

  // f: { kind, check, severity, title, evidence, advice, key }
  add(url, f, entryId) {
    let host;
    try { host = new URL(url).host; } catch { return null; }
    const id = `${f.kind}|${f.check}|${host}|${f.key || ''}`;
    let x = this.map.get(id);
    let fresh = false;
    if (!x) {
      if (this.map.size >= this.max) { this.dropped++; this.changed(); return null; }
      x = { id: ++this.seq, kind: f.kind, check: f.check, severity: f.severity, title: f.title, host,
        evidence: clip(f.evidence, 500), advice: f.advice, key: f.key || '', count: 0, urls: [], entries: [], first: Date.now() };
      this.map.set(id, x);
      fresh = true;
    }
    x.count++;
    x.last = Date.now();
    const shown = safeUrl(url);
    if (x.urls.length < MAX_URLS && !x.urls.includes(shown)) {
      x.urls.push(shown);
      if (entryId) x.entries.push(entryId);
    }
    this.changed();
    if (fresh) this.emit('new', x, url, entryId);
    return x;
  }

  // Text a script adds to a finding
  note(x, by, text) {
    x.notes ??= [];
    if (x.notes.length >= MAX_NOTES || x.notes.some((n) => n.by === by && n.text === text)) return;
    x.notes.push({ by, text });
    this.changed();
  }

  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emit('change'); }, 300);
    this.timer.unref?.();
  }

  list() {
    return [...this.map.values()].sort((a, b) => a.host.localeCompare(b.host) || rank(a) - rank(b) || a.title.localeCompare(b.title));
  }

  // Findings of an opened project. The file can come from someone else, so take only what has the right type.
  replace(items) {
    this.map.clear();
    this.dropped = 0;
    const text = (v, n) => (typeof v === 'string' ? clip(v, n) : '');
    const time = (v) => (Number.isFinite(v) && v > 0 && v < 8e15 ? v : Date.now());
    for (const f of Array.isArray(items) ? items : []) {
      if (!f || !SEVERITIES.includes(f.severity) || !text(f.host, 300) || !text(f.check, 50) || !text(f.title, 500)) continue;
      if (this.map.size >= this.max) { this.dropped++; continue; }
      const x = { id: ++this.seq, kind: KINDS.includes(f.kind) ? f.kind : 'passive', check: text(f.check, 50), severity: f.severity, title: text(f.title, 500), host: text(f.host, 300),
        evidence: text(f.evidence, 500), advice: text(f.advice, 1000), key: text(f.key, 2000), count: Number.isSafeInteger(f.count) && f.count > 0 ? f.count : 1,
        urls: (Array.isArray(f.urls) ? f.urls : []).slice(0, MAX_URLS).map((u) => text(u, 300)),
        entries: (Array.isArray(f.entries) ? f.entries : []).slice(0, MAX_URLS).map((n) => (Number.isSafeInteger(n) ? n : 0)), first: time(f.first), last: time(f.last) };
      const notes = (Array.isArray(f.notes) ? f.notes : []).slice(0, MAX_NOTES).map((n) => ({ by: text(n?.by, 100), text: text(n?.text, 500) })).filter((n) => n.text);
      if (notes.length) x.notes = notes;
      this.map.set(`${x.kind}|${x.check}|${x.host}|${x.key}`, x);
    }
    this.changed();
  }

  clear(kind) {
    for (const [k, f] of this.map) if (!kind || f.kind === kind) this.map.delete(k);
    this.dropped = 0;
    this.changed();
  }
}

// ---------- export ----------

function byHost(list) {
  const out = new Map();
  for (const f of list) {
    if (!out.has(f.host)) out.set(f.host, []);
    out.get(f.host).push(f);
  }
  return out;
}

const NOTE = 'These are hints from automatic checks. Look at each one before you act on it. No finding does not mean there is no problem.';

function toJson(list, version) {
  return JSON.stringify({
    tool: 'StopMyReq', version: version || '', created: new Date().toISOString(), note: NOTE,
    hosts: [...byHost(list)].map(([host, items]) => ({ host,
      findings: items.map(({ kind, check, severity, title, evidence, advice, notes, count, urls, first, last }) => ({
        kind, check, severity, title, evidence, advice, notes, count, urls, first: new Date(first).toISOString(), last: new Date(last).toISOString() })) })),
  }, null, 2);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toHtml(list, version) {
  const totals = SEVERITIES.map((s) => `${list.filter((f) => f.severity === s).length} ${s}`).join(', ');
  const item = (f) => `<article class="${esc(f.severity)}"><h3><span>${esc(f.severity)}</span>${esc(f.title)}</h3>
<p>${esc(f.advice)}</p><pre>${esc(f.evidence)}</pre>
${(f.notes || []).map((n) => `<p>${esc(n.by)}: ${esc(n.text)}</p>`).join('')}
<p class="dim">Seen ${f.count} time${f.count === 1 ? '' : 's'}, ${f.kind === 'script' ? 'added by a script' : `${esc(f.kind)} check`}</p>
<ul>${f.urls.map((u) => `<li>${esc(u)}</li>`).join('')}</ul></article>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>StopMyReq findings</title><style>
body{font:14px/1.5 system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 20px;color:#1d1f24}
h1{font-size:22px;margin:0}h2{font-size:17px;margin:32px 0 8px;overflow-wrap:anywhere}h3{font-size:14px;margin:0 0 6px}
article{border:1px solid #d9dce2;border-left-width:4px;border-radius:6px;padding:12px 14px;margin:10px 0;break-inside:avoid}
article p{margin:4px 0}pre{background:#f4f5f7;padding:8px 10px;border-radius:4px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;margin:8px 0}
ul{margin:4px 0;padding-left:18px;font:12px/1.6 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}.dim{color:#686d78;font-size:12px}
h3 span{display:inline-block;min-width:58px;margin-right:8px;font-size:11px;text-transform:uppercase}
.high{border-left-color:#d32f2f}.medium{border-left-color:#e08a00}.low{border-left-color:#2f74d0}.info{border-left-color:#8a8f99}
</style></head><body><h1>StopMyReq findings</h1>
<p class="dim">${esc(new Date().toLocaleString('en-GB'))}, StopMyReq ${esc(version)}. ${esc(totals)}.</p><p>${NOTE}</p>
${[...byHost(list)].map(([host, items]) => `<h2>${esc(host)}</h2>\n${items.map(item).join('\n')}`).join('\n') || '<p>No findings.</p>'}
</body></html>
`;
}

module.exports = { FindingStore, SEVERITIES, SECRET_PARAM, mask, safeUrl, clip, toHtml, toJson };
