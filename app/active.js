// Active checks: a few harmless probes on requests the user picked, on hosts the user confirmed.
// Off until it is turned on, and off again after a restart. Redirects are never followed.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const R = require('./raw');
const { Job } = require('./job');
const { sendGated, responseText, GateError } = require('./send');
const { SECRET_PARAM, clip } = require('./findings');

const DEFAULTS = { delay: 500, max: 300 };
const LIMITS = { minDelay: 200, max: 3000 };
const MAX_PARAMS = 20;                       // per request
const MAX_TARGETS = 500;
const MAX_BODY = 64 * 1024;
const FAILS_TO_STOP = 5;
const OTHER = 'smr-check.invalid';           // .invalid never exists (RFC 2606), so nobody is contacted

const CHECKS = [
  { id: 'reflect', name: 'Reflected input' },
  { id: 'errors', name: 'Database errors after a quote' },
  { id: 'redirect', name: 'Open redirect' },
  { id: 'path', name: 'Path handling' },
  { id: 'cors', name: 'CORS reflection' },
];

const header = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];
const clamp = (v, lo, hi, def) => { const n = Math.floor(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? def : Math.min(hi, Math.max(lo, n)); };

// ---------- which requests need care ----------

const RISKY = new Set(('logout logoff signout signoff delete deleted deletes remove removes destroy purge drop erase wipe clear reset revoke cancel '
  + 'unsubscribe deactivate disable terminate close uninstall kill shutdown restart pay payment payments checkout purchase buy order orders charge refund '
  + 'transfer withdraw donate subscribe invite send publish approve confirm sil cikis odeme iptal satinal').split(' '));
const RISKY_PAIRS = /(log|sign)[\s_-]?(out|off)|place[\s_-]?order|satin[\s_-]?al/i;

function words(text) {
  let s = text;
  try { s = decodeURIComponent(text.replace(/\+/g, ' ')); } catch { /* keep as is */ }
  return s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// Why a request should not be tested without a closer look, '' if it looks harmless
function riskOf({ method, url }) {
  if (!['GET', 'HEAD'].includes(method)) return `${method} can change data`;
  let u;
  try { u = new URL(url); } catch { return 'Not a valid URL'; }
  const text = `${u.pathname} ${u.search}`;
  const hit = words(text).find((w) => RISKY.has(w)) || RISKY_PAIRS.exec(text)?.[0];
  return hit ? `The address has "${hit}"` : '';
}

// ---------- parameters ----------

// Values that can be changed: [{ where, name, value, build(newValue) -> request }]
function paramsOf(req) {
  const out = [];
  const u = new URL(req.url);
  const pairs = [...u.searchParams];
  pairs.forEach(([name, value], i) => out.push({ where: 'query', name, value, build: (v) => {
    const n = new URL(req.url);
    n.search = new URLSearchParams(pairs.map(([k, old], j) => [k, j === i ? v : old])).toString();
    return { ...req, url: n.href };
  } }));
  const type = String(header(req.headers, 'content-type') || '').toLowerCase();
  if (req.body && type.includes('application/x-www-form-urlencoded')) {
    const form = [...new URLSearchParams(req.body)];
    form.forEach(([name, value], i) => out.push({ where: 'form', name, value, build: (v) => (
      { ...req, body: new URLSearchParams(form.map(([k, old], j) => [k, j === i ? v : old])).toString() }) }));
  } else if (req.body && /[/+]json/.test(type)) {
    let o = null;
    try { o = JSON.parse(req.body); } catch { /* not JSON after all */ }
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const [name, value] of Object.entries(o)) {
        if (typeof value === 'string') out.push({ where: 'JSON', name, value, build: (v) => ({ ...req, body: JSON.stringify({ ...o, [name]: v }) }) });
      }
    }
  }
  return out.filter((p) => !SECRET_PARAM.test(p.name) && !/csrf|xsrf|nonce/i.test(p.name)).slice(0, MAX_PARAMS);
}

const DB_ERRORS = [/You have an error in your SQL syntax/i, /SQLSTATE\[\w+\]/, /\bORA-\d{5}\b/, /Unclosed quotation mark after/i, /unterminated quoted string/i,
  /syntax error at or near/i, /near "[^"]{0,40}": syntax error/i, /unrecognized token: "/i, /quoted string not properly terminated/i, /\bPG::SyntaxError\b/, /\bSQLITE_ERROR\b/];
const REDIRECT_NAME = /^(url|uri|next|return|return_?(to|url)|redirect(_?(to|url|uri))?|dest(ination)?|continue|goto|target|back|forward|out|link)$/i;
const FILE_NAME = /^(file(name)?|path|page|template|tpl|doc(ument)?|folder|dir|include|view|lang|theme)$/i;

const around = (text, at, len) => clip(text.slice(Math.max(0, at - 60), at + len + 60).replace(/\s+/g, ' '), 300);
const bodyOf = (text) => { const i = text.indexOf('\n\n'); return i < 0 ? '' : text.slice(i + 2); };

class ActiveChecks extends EventEmitter {
  // lookup(id) gives a stored history entry, entries() all of them
  constructor({ gate, store, lookup, entries }) {
    super();
    Object.assign(this, { gate, store, lookup, entries });
    this.enabled = false;
    this.hosts = new Set(); // confirmed by the user
    this.job = null;
    this.sent = 0;
    this.max = 0;
    this.found = 0;
    this.current = '';
    this.by = '';
    this.skipped = [];
    this.timer = null;
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { this.stop('Active checks were turned off'); this.hosts.clear(); }
    this.tell(true);
    return this.state();
  }

  // The answer to "are you allowed to test this host?", one host at a time
  confirm(host, allowed) {
    if (!this.enabled) throw new Error('Turn on active checks first');
    if (typeof host !== 'string' || !host) throw new Error('No host given');
    if (allowed === true) this.hosts.add(host.toLowerCase()); else this.hosts.delete(host.toLowerCase());
    return this.state();
  }

  state() {
    return { enabled: this.enabled, hosts: [...this.hosts], state: this.job?.state || 'idle', reason: this.job?.reason || '',
      sent: this.sent, max: this.max, found: this.found, current: this.current, skipped: this.skipped, by: this.by, checks: CHECKS };
  }

  // In-scope requests from History, one per method, path and set of parameter names
  targets() {
    const scope = this.gate.scope();
    const seen = new Map();
    if (!scope.empty) {
      for (const e of this.entries()) {
        if (e.kind !== 'http' || !e.done || e.error || !e.status || !scope.matches(e.url)) continue;
        const u = new URL(e.url);
        const key = `${e.method} ${u.origin}${u.pathname}?${[...new Set(u.searchParams.keys())].sort().join('&')}`;
        seen.delete(key);
        seen.set(key, e);
      }
    }
    const list = [...seen.values()].reverse();
    return { empty: !!scope.empty, more: Math.max(0, list.length - MAX_TARGETS),
      items: list.slice(0, MAX_TARGETS).map((e) => ({ id: e.id, method: e.method, url: clip(e.url, 2000), host: new URL(e.url).host, status: e.status, risk: riskOf(e) })) };
  }

  // ids: requests to test. careful: the ones with a risk that the user picked one by one.
  start({ ids = [], careful = [], checks = CHECKS.map((c) => c.id), delay, max } = {}, by = '') {
    if (!this.enabled) throw new Error('Active checks are off');
    if (this.job?.active) throw new Error('Active checks are running already');
    const wanted = new Set(checks);
    const picked = new Set(careful);
    const skipped = [];
    const list = [];
    for (const id of new Set(ids)) {
      const e = this.lookup(id);
      if (!e) { skipped.push({ url: `#${id}`, why: 'No longer in History' }); continue; }
      const skip = (why) => skipped.push({ url: clip(e.url, 300), why });
      const risk = riskOf(e);
      if (risk && !picked.has(id)) { skip(risk); continue; }
      const body = e.reqBody?.length ? R.bufToText(e.reqBody) : '';
      if (e.reqTruncated || body == null || body.length > MAX_BODY || header(e.reqHeaders, 'content-encoding')) { skip('The request body is too large or binary'); continue; }
      const req = { method: e.method, url: e.url, headers: e.reqHeaders.filter(([k]) => !/^(if-none-match|if-modified-since|range|origin)$/i.test(k)), body };
      this.gate.check(req.url, req.headers);
      this.allowed(req.url);
      list.push({ id, req });
    }
    if (!list.length) throw new Error(skipped.length ? `Nothing to test. ${skipped[0].why}.` : 'Pick at least one request');

    this.by = by; // who started it, if it was not the user
    this.skipped = skipped;
    this.sent = 0;
    this.found = 0;
    this.max = clamp(max, 1, LIMITS.max, DEFAULTS.max);
    this.fails = 0;
    const queue = [];
    let at = 0;
    // One lane: probes of a request can depend on its first answer
    const job = this.job = new Job({
      concurrency: 1, delay: clamp(delay, LIMITS.minDelay, 60000, DEFAULTS.delay),
      next: () => {
        while (!queue.length && at < list.length) queue.push(...this.plan(list[at++], wanted, queue));
        if (queue.length && this.sent >= this.max) { this.job.stop(`Stopped at the limit of ${this.max} requests`); return undefined; }
        return queue.shift();
      },
      work: async (task, signal) => {
        const { target } = task;
        this.current = `${target.req.method} ${clip(target.req.url, 200)}`;
        try {
          this.sent++;
          const res = await sendGated(this.gate, task.req, { signal, extra: (url) => this.allowed(url) });
          const text = await responseText(res);
          if (signal.aborted) return;
          this.fails = 0;
          if (res.status === 429 || res.status === 503) job.pause(`The server answered ${res.status}. It may be asking for fewer requests.`);
          task.check({ ...res, text, body: bodyOf(text), html: /html/i.test(header(res.headers, 'content-type') || '') });
        } catch (e) {
          if (signal.aborted) return;
          if (e.fatal || e.name === 'GateError') { job.stop(e.message); return; }
          if (++this.fails >= FAILS_TO_STOP) { job.stop(`${FAILS_TO_STOP} requests in a row failed: ${e.message}`); return; }
          if (task.first) { queue.length = 0; skipped.push({ url: clip(target.req.url, 300), why: e.message }); }
        }
        this.tell();
      },
    });
    job.on('change', () => { if (!job.active) this.current = ''; this.tell(true); });
    return this.state();
  }

  allowed(url) {
    const { host } = new URL(url);
    if (!this.enabled) throw new GateError('Active checks are off', true);
    if (!this.hosts.has(host)) throw new GateError(`Confirm first that you are allowed to test ${host}`, true);
  }

  // Probes for one request. Later ones are added when an answer calls for a second look.
  plan(target, wanted, queue) {
    const { req } = target;
    const report = (f) => { if (this.store.add(req.url, { kind: 'active', ...f }, target.id)) this.found++; };
    const tasks = [];
    const probe = (r, check, first) => ({ target, req: r, check, first });
    let base = null;
    tasks.push(probe(req, (r) => { base = r; }, true));

    if (wanted.has('cors')) {
      const withOrigin = (o) => ({ ...req, headers: [...req.headers, ['Origin', o]] });
      const look = (origin) => (r) => {
        const allow = String(header(r.headers, 'access-control-allow-origin') || '').trim();
        if (allow !== origin) return;
        const creds = /^true$/i.test(String(header(r.headers, 'access-control-allow-credentials') || '').trim());
        if (origin === 'null' && !creds) return;
        report({ check: 'cors-reflect', severity: creds ? 'high' : 'low', key: `${new URL(req.url).pathname}|${origin}`,
          title: creds ? `CORS lets ${origin === 'null' ? 'the "null" origin' : 'any site'} read responses with credentials` : 'CORS copies back any origin',
          evidence: `Sent Origin: ${origin}\nGot Access-Control-Allow-Origin: ${allow}${creds ? '\nAccess-Control-Allow-Credentials: true' : ''}`,
          advice: 'Compare the Origin header with a fixed list of sites. Do not copy it back.' });
      };
      tasks.push(probe(withOrigin(`https://${OTHER}`), look(`https://${OTHER}`)), probe(withOrigin('null'), look('null')));
    }

    for (const p of paramsOf(req)) {
      const key = `${req.method} ${new URL(req.url).pathname}|${p.where}|${p.name}`;
      const label = `${p.where} parameter "${p.name}"`;
      const send = (value, check) => probe(p.build(value), check);

      if (wanted.has('reflect')) {
        const mark = `smr${crypto.randomBytes(4).toString('hex')}`;
        tasks.push(send(`${p.value}${mark}<"'`, (r) => {
          const i = r.html ? r.body.indexOf(`${mark}<`) : -1;
          if (i < 0) return;
          report({ check: 'reflected-input', severity: 'medium', key, title: `Input comes back unescaped in HTML: ${label}`,
            evidence: `Sent: ${mark}<"'\nPage: ${around(r.body, i, mark.length + 3)}`,
            advice: 'Escape the value for the place where it is written. As it is, someone may be able to run a script in the page with a prepared link.' });
        }));
      }
      if (wanted.has('errors')) {
        const sign = (r) => DB_ERRORS.map((re) => re.exec(r.body)).find((m) => m && !base?.body.includes(m[0]));
        tasks.push(send(`${p.value}'`, (r) => {
          const m = sign(r);
          if (!m) return;
          // A pair of quotes is harmless in most queries. If that works again, the quote really reached the query.
          queue.unshift(send(`${p.value}''`, (again) => {
            const gone = !sign(again);
            report({ check: 'db-error', severity: gone ? 'high' : 'medium', key,
              title: `${gone ? 'Sign of SQL injection' : 'Database error after a quote'}: ${label}`,
              evidence: `One quote: status ${r.status}, ${around(r.body, m.index, m[0].length)}\nTwo quotes: status ${again.status}, ${gone ? 'no database error' : 'still an error'}`,
              advice: 'Use queries with bound parameters. Do not show database errors to visitors.' });
          }));
        }));
      }
      if (wanted.has('redirect') && (REDIRECT_NAME.test(p.name) || /^(https?:)?\/\//i.test(p.value) || /^\/[\w-]/.test(p.value))) {
        let done = false;
        for (const value of [`https://${OTHER}/`, `//${OTHER}/`]) {
          tasks.push(send(value, (r) => {
            const loc = String(header(r.headers, 'location') || '');
            let host = '';
            try { host = new URL(loc, req.url).hostname; } catch { /* no valid address */ }
            if (done || r.status < 300 || r.status >= 400 || host !== OTHER) return;
            done = true;
            report({ check: 'open-redirect', severity: 'medium', key, title: `Redirects to any site: ${label}`, evidence: `Sent: ${value}\nGot: ${r.status}, Location: ${clip(loc, 200)}`,
              advice: 'Only allow paths on your own site, or a fixed list of addresses.' });
          }));
        }
      }
      if (wanted.has('path') && p.value && !/^(https?:)?\/\//i.test(p.value) && (FILE_NAME.test(p.name) || /^[\w./-]+\.[a-z0-9]{1,5}$/i.test(p.value))) {
        // "x/../name" gives the same page as "name" only if the server follows ../, while "x/name" should not exist.
        // This shows the problem without asking for any file outside.
        const dir = `smr${crypto.randomBytes(3).toString('hex')}`;
        const same = (a, b) => a.status === b.status && a.body === b.body;
        tasks.push(send(`${dir}/../${p.value}`, (up) => {
          if (!base || base.status >= 400 || !base.body || !same(up, base)) return;
          queue.unshift(send(`${dir}/${p.value}`, (none) => {
            if (same(none, base)) return; // the server ignores the value
            report({ check: 'path-parent', severity: 'medium', key, title: `Follows ../ in a file name: ${label}`,
              evidence: `"${clip(p.value, 80)}" and "${dir}/../${clip(p.value, 80)}" give the same page, "${dir}/${clip(p.value, 80)}" does not (status ${none.status}).`,
              advice: 'Refuse names with ../, or build the full path and check that it is still inside the right folder.' });
          }));
        }));
      }
    }
    return tasks;
  }

  tell(now) {
    const run = () => { clearTimeout(this.timer); this.timer = null; this.emit('change', this.state()); };
    if (now) run(); else if (!this.timer) this.timer = setTimeout(run, 250);
  }

  pause(reason = '') { this.job?.pause(reason); }
  resume() { this.job?.resume(); }
  stop(reason = '') { this.job?.stop(reason); }
}

module.exports = { ActiveChecks, riskOf, paramsOf, CHECKS, DEFAULTS, LIMITS };
