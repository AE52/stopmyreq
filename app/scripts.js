// Scripts: small JavaScript hooks the user writes to change requests and responses or to add to findings.
// The code never runs in this process. createRunner (script-window.js) gives a closed process for it, and everything that
// comes back is checked here before it is used. A script that takes too long loses its process, the message goes on unchanged.
//
// script: { id, name, code, enabled, inScope, from }   from: name of the project file it came with
const { EventEmitter } = require('events');
const crypto = require('crypto');
const http = require('http');
const R = require('./raw');
const { FRAMING, LIVE_TYPES } = require('./rules');
const { SEVERITIES, clip } = require('./findings');
const { CODE_START, HOOK_NAMES } = require('./script-code');

const MAX_SCRIPTS = 50;
const MAX_CODE = 100 * 1000;
const MAX_SCRIPT_BODY = 1024 * 1024;   // bigger bodies are not shown to scripts
const MAX_NEW_BODY = 4 * 1024 * 1024;  // that a script may return
const MAX_LOG = 500;
const TIMES = { call: 1000, wait: 5000, load: 3000, start: 15000, retry: 5000 }; // ms
const STRIKES = 3; // calls in a row that had to be stopped

const get = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];

function cleanScript(s) {
  return {
    id: typeof s?.id === 'string' && /^[\w-]{1,40}$/.test(s.id) ? s.id : crypto.randomUUID(),
    name: String(s?.name ?? '').slice(0, 100),
    code: typeof s?.code === 'string' ? s.code.slice(0, MAX_CODE) : '',
    enabled: s?.enabled === true,
    inScope: s?.inScope !== false,
    from: typeof s?.from === 'string' ? s.from.slice(0, 200) : '',
  };
}

function cleanScripts(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((s) => s && typeof s === 'object').slice(0, MAX_SCRIPTS).map(cleanScript)
    .map((s) => { if (seen.has(s.id)) s.id = crypto.randomUUID(); seen.add(s.id); return s; });
}

// ---------- running code ----------

const GONE = Symbol('gone');
const LATE = Symbol('late');
const later = (ms, v) => { let t; const p = new Promise((r) => { t = setTimeout(r, ms, v); }); return { p, stop: () => clearTimeout(t) }; };
async function within(ms, ...jobs) {
  const t = later(ms, LATE);
  try { return await Promise.race([...jobs, t.p]); } finally { t.stop(); }
}

function readAnswer(text) {
  try {
    const o = JSON.parse(text);
    if (o && typeof o === 'object') {
      return { ...o, error: o.error === undefined ? undefined : clip(o.error, 1000), line: Number.isInteger(o.line) && o.line >= CODE_START ? o.line - CODE_START + 1 : undefined,
        logs: (Array.isArray(o.logs) ? o.logs : []).slice(0, 20).map((l) => clip(l, 2000)) };
    }
  } catch { /* below */ }
  return { error: 'The script gave a wrong answer', logs: [] };
}

// Runs scripts, one call at a time per script. Events: 'log' (script, level, text, at), 'change'
class ScriptHost extends EventEmitter {
  constructor({ createRunner, times = {} }) {
    super();
    this.createRunner = createRunner;
    this.times = { ...TIMES, ...times };
    this.map = new Map(); // id -> state of a script that is on
    this.live = null;     // process: { box, gone, scripts: id -> Promise<answer>, culprit }
  }

  // Scripts that are on. Changed ones start again.
  set(list) {
    const want = new Map(list.map((s) => [s.id, s]));
    for (const [id, x] of this.map) {
      if (want.get(id)?.code === x.code) continue;
      this.map.delete(id);
      x.removed = true;
      if (this.live?.scripts.delete(id)) this.live.box.unload(id);
    }
    for (const s of list) {
      const x = this.map.get(s.id);
      if (x) { x.name = s.name; continue; }
      this.map.set(s.id, { id: s.id, name: s.name, code: s.code, tail: Promise.resolve(), strikes: 0, stopped: false, error: '', line: undefined, hooks: null, runs: 0, changed: 0 });
    }
    if (!this.map.size) this.end(this.live);
    else for (const x of this.map.values()) {
      // Shows mistakes right away
      if (!x.hooks && !x.error) this.queue(x, () => this.load(x)).catch((e) => { if (!x.removed) this.emit('log', x, 'error', e.message, 'start'); });
    }
    this.emit('change');
  }

  close() { this.set([]); }

  end(live, culprit) {
    if (!live) return;
    live.culprit = culprit;
    live.ended = true;
    if (this.live === live) this.live = null;
    live.box.kill();
    live.over(GONE);
  }

  // The process, started when it is needed
  process() {
    if (this.live) return this.live;
    if (Date.now() < (this.pauseUntil || 0)) throw this.noStart();
    const live = { scripts: new Map(), culprit: null };
    live.gone = new Promise((r) => { live.over = r; });
    live.box = this.createRunner(() => { if (this.live === live) this.live = null; live.over(GONE); });
    live.ready = within(this.times.start, live.gone, Promise.resolve(live.box.ready).then(() => true)).catch((e) => { this.startError = e.message; return GONE; });
    this.live = live;
    return live;
  }

  noStart() { return new Error(`The script process could not start${this.startError ? ` (${clip(this.startError, 200)})` : ''}`); }

  queue(x, fn) {
    const job = x.tail.then(fn);
    x.tail = job.catch(() => {});
    return job;
  }

  // Brings a script into the process. Returns the process, or throws.
  async load(x) {
    const live = this.process();
    if (await live.ready !== true) {
      if (x.removed) throw new Error('The script was changed');
      if (live.ended) return this.load(x); // all scripts were turned off for a moment
      this.pauseUntil = Date.now() + this.times.retry;
      this.end(live);
      throw this.noStart();
    }
    if (x.removed) throw new Error('The script was changed'); // or the old code would take the place of the new one
    let job = live.scripts.get(x.id);
    if (!job) live.scripts.set(x.id, job = Promise.resolve(live.box.load(x.id, x.code)).catch(() => GONE));
    const text = await within(this.times.load, live.gone, job);
    if (x.removed) throw new Error('The script was changed');
    if (text === LATE) {
      this.end(live, x.id);
      this.strike(x, 'The script did not finish loading and was stopped', true);
    }
    if (text === GONE) {
      if (live.culprit && live.culprit !== x.id) return this.load(x);
      this.strike(x, 'The script process ended while this script was loading');
    }
    if (!x.hooks || x.error) {
      const a = readAnswer(text);
      for (const l of a.logs) this.emit('log', x, 'log', l, 'start');
      x.hooks = (Array.isArray(a.hooks) ? a.hooks : []).filter((h) => HOOK_NAMES.includes(h));
      x.error = a.error || (x.hooks.length ? '' : `The script has no function named ${HOOK_NAMES.join(', ')}`);
      x.line = a.line;
      if (x.error) this.emit('log', x, 'error', this.where(x.error, a.line), 'start');
      this.emit('change');
    }
    return live;
  }

  where(error, line) { return line ? `Line ${line}: ${error}` : error; }

  // A call had to be stopped. After a few in a row (or at once) the script is not used any more.
  strike(x, error, now = false) {
    x.strikes = now ? STRIKES : x.strikes + 1;
    if (x.strikes >= STRIKES) {
      x.stopped = true;
      x.error = error;
      error += '. The script is stopped. Change it, or turn it off and on, to use it again';
    }
    this.emit('change');
    throw new Error(error);
  }

  // Resolves with { value, logs }, or null if the script does not do anything here. Throws an error text for the log.
  run(id, hook, args, { wait = this.times.wait, at = hook } = {}) {
    const x = this.map.get(id);
    if (!x || x.stopped) return Promise.resolve(null);
    const asked = Date.now();
    return this.queue(x, async () => {
      if (x.removed || x.stopped) return null;
      if (Date.now() - asked > wait) throw new Error('The script is too busy, so it was skipped here');
      const text = JSON.stringify({ hook, args });
      for (let again = false; ; again = true) {
        const live = await this.load(x).catch((e) => { if (x.removed) return null; throw e; });
        if (!live || x.error || !x.hooks.includes(hook)) return null;
        const t = Date.now();
        const reply = await within(this.times.call, live.gone, Promise.resolve(live.box.call(x.id, text)).catch(() => GONE));
        if (x.removed) return null;
        if (reply === LATE) {
          this.end(live, x.id);
          this.strike(x, `Took longer than ${this.times.call} ms and was stopped`);
        }
        if (reply === GONE) {
          if (!again && live.culprit && live.culprit !== x.id) continue; // another script was stopped, this one did nothing wrong
          this.strike(x, 'The script process ended while this script was running');
        }
        const a = readAnswer(reply);
        x.strikes = 0;
        x.runs++;
        x.ms = Date.now() - t;
        for (const l of a.logs) this.emit('log', x, 'log', l, at);
        if (a.error !== undefined) throw new Error(this.where(a.error, a.line));
        if (a.missing || !a.value || typeof a.value !== 'object') return null;
        return a;
      }
    });
  }
}

// ---------- messages in and out ----------

// Body as text for a script. note says why there is none.
function bodyText(body, headers) {
  if (body === null) return { body: null, bodyNote: 'not available' }; // streamed
  if (!body?.length) return { body: '', bodyNote: '' };
  if (body.length > MAX_SCRIPT_BODY) return { body: null, bodyNote: 'too big' };
  const plain = R.unpack(body, get(headers, 'content-encoding'), false, MAX_SCRIPT_BODY);
  if (!plain) return { body: null, bodyNote: 'too big or not readable' };
  const text = R.bufToText(plain);
  return text == null ? { body: null, bodyNote: 'binary' } : { body: text, bodyNote: '' };
}

const pairsOf = (headers) => headers.map(([k, v]) => [k, String(v)]);

function readHeaders(list, before) {
  if (!Array.isArray(list) || list.length > 500) throw new Error('headers has to be a list of [name, value]');
  const old = before.filter(([k]) => FRAMING.has(k.toLowerCase())).map(([k, v]) => `${k}: ${v}`);
  let size = 0;
  return list.map((p) => {
    if (!Array.isArray(p) || typeof p[0] !== 'string' || p[1] == null || typeof p[1] === 'object') throw new Error('headers has to be a list of [name, value]');
    const [k, v] = [p[0], String(p[1])];
    if ((size += k.length + v.length) > 256 * 1024) throw new Error('The headers are too big');
    try { http.validateHeaderName(k); http.validateHeaderValue(k, v); } catch { throw new Error(`"${clip(k, 60)}" is not a valid header`); }
    if (FRAMING.has(k.toLowerCase()) && !old.includes(`${k}: ${v}`)) throw new Error(`${k} is set by the proxy and can't be changed`);
    return [k, v];
  });
}

// Parts that both kinds of messages have. seen: what the script got
function readCommon(value, msg, seen) {
  const out = { ...msg };
  let changed = false;
  if (JSON.stringify(value.headers) !== JSON.stringify(seen.headers)) { out.headers = readHeaders(value.headers, msg.headers); changed = true; }
  const body = value.body ?? null;
  if (body !== seen.body) {
    if (typeof body !== 'string') throw new Error('body has to be text');
    if (body.length > MAX_NEW_BODY) throw new Error('The new body is too big');
    if (!msg.body) throw new Error(`The body is ${seen.bodyNote}, so it can't be changed`);
    out.body = Buffer.from(body, 'utf8');
    out.headers = out.headers.filter(([k]) => k.toLowerCase() !== 'content-encoding');
    changed = true;
  }
  return { out, changed };
}

function readRequest(value, msg, seen, allowed) {
  const { out, changed: some } = readCommon(value, msg, seen);
  let changed = some;
  if (value.method !== msg.method) {
    if (typeof value.method !== 'string' || !/^[A-Za-z][\w-]{0,29}$/.test(value.method) || /^connect$/i.test(value.method)) throw new Error('method is not valid');
    out.method = value.method;
    changed = true;
  }
  if (value.url !== msg.url) {
    let to;
    try { to = new URL(value.url); } catch { throw new Error('url is not valid'); }
    if (!/^https?:$/.test(to.protocol) || to.href.length > 64 * 1024) throw new Error('url has to be http or https');
    if (!allowed(to.href)) throw new Error('The new URL is not in scope');
    const from = new URL(msg.url);
    out.url = to.href;
    if (to.host !== from.host) out.headers = out.headers.map(([k, v]) => (k.toLowerCase() === 'host' && v === from.host ? [k, to.host] : [k, v]));
    changed = true;
  }
  return { out, changed };
}

function readResponse(value, msg, seen) {
  const { out, changed: some } = readCommon(value, msg, seen);
  let changed = some;
  if (value.status !== msg.status) {
    if (!Number.isInteger(value.status) || value.status < 200 || value.status > 599) throw new Error('status has to be a number from 200 to 599');
    out.status = value.status;
    out.statusText = http.STATUS_CODES[value.status] || '';
    changed = true;
  }
  if (value.statusText !== seen.statusText) {
    if (typeof value.statusText !== 'string' || !/^[\t\x20-\x7e]{0,200}$/.test(value.statusText)) throw new Error('statusText is not valid');
    out.statusText = value.statusText;
    changed = true;
  }
  return { out, changed };
}

function readFinding(f) {
  if (!f || typeof f !== 'object' || typeof f.title !== 'string' || !f.title.trim()) throw new Error('A finding needs a title');
  return { severity: SEVERITIES.includes(f.severity) ? f.severity : 'info', title: clip(f.title.trim(), 200), evidence: typeof f.evidence === 'string' ? clip(f.evidence, 500) : '',
    advice: typeof f.advice === 'string' ? clip(f.advice, 1000) : '' };
}

// ---------- the feature ----------

const STAGES = {
  request: { hook: 'onRequest', read: readRequest, args: (seen) => [seen] },
  response: { hook: 'onResponse', read: readResponse, args: (seen, req) => [seen, { method: req.method, url: req.url, headers: pairsOf(req.headers) }] },
};

class Scripts extends EventEmitter {
  // scope(): the Scope object, findings: FindingStore, lookup(id): history entry
  constructor({ settings, setSettings, scope, findings, lookup, createRunner, times }) {
    super();
    Object.assign(this, { settings, setSettings, scope, findings, lookup });
    this.newHost = () => new ScriptHost({ createRunner, times });
    this.log = [];
    this.logSeq = 0;
    this.host = this.watch(this.newHost());
    findings?.on('new', (f, url, entryId) => this.finding(f, url, entryId));
    this.sync();
  }

  watch(host) {
    host.on('log', (s, level, text, at) => this.addLog(s, level, text, at));
    host.on('change', () => this.changed());
    return host;
  }

  // ---------- list ----------

  get list() { return this.settings.scripts || []; }

  // Settings can also change from outside, so look before every use
  sync() {
    if (this.synced === this.settings.scripts) return;
    this.synced = this.settings.scripts;
    this.host.set(this.list.filter((s) => s.enabled));
  }

  async put(list) {
    await this.setSettings({ scripts: cleanScripts(list) });
    this.sync();
    this.changed();
  }

  // Add or change a script. It keeps its place, and a new one is always off.
  async save({ id, name, code, inScope }) {
    if (String(code ?? '').length > MAX_CODE) throw new Error(`A script can have up to ${MAX_CODE / 1000} KB`);
    const old = this.list.find((s) => s.id === id);
    if (!old && this.list.length >= MAX_SCRIPTS) throw new Error(`There can be up to ${MAX_SCRIPTS} scripts`);
    const next = cleanScript({ ...old, name, code, inScope, ...(old ? {} : { id: undefined, enabled: false, from: '' }) });
    await this.put(old ? this.list.map((s) => (s === old ? next : s)) : [...this.list, next]);
    return next.id;
  }

  enable(id, on) {
    return this.put(this.list.map((s) => (s.id === id ? { ...s, enabled: on === true } : s)));
  }

  async allOff() { if (this.list.some((s) => s.enabled)) await this.put(this.list.map((s) => ({ ...s, enabled: false }))); }

  remove(id) { return this.put(this.list.filter((s) => s.id !== id)); }

  move(id, by) {
    const list = [...this.list];
    const at = list.findIndex((s) => s.id === id);
    const to = at + (by < 0 ? -1 : 1);
    if (at < 0 || !list[to]) return undefined;
    [list[at], list[to]] = [list[to], list[at]];
    return this.put(list);
  }

  // after: number of the last log line the window has. log has the newer ones, everything before logStart is gone.
  state(after = 0) {
    this.sync();
    return {
      log: this.log.filter((l) => l.n > after), logStart: this.log[0]?.n ?? this.logSeq + 1,
      items: this.list.map((s) => {
        const x = this.host.map.get(s.id);
        const state = !s.enabled || !x ? 'off' : x.stopped ? 'stopped' : x.error ? 'error' : x.hooks ? 'ready' : 'starting';
        return { ...s, state, error: x?.error || '', line: x?.line, hooks: x?.hooks || [], runs: x?.runs || 0, changes: x?.changed || 0 };
      }),
    };
  }

  // For the sidebar: how many are on, and whether one of them does not work
  summary() {
    return { on: this.host.map.size, bad: [...this.host.map.values()].some((x) => x.stopped || x.error) };
  }

  // In a project file. Scripts of a file always arrive off, with the name of the file. Own scripts stay, but are turned off
  // too, because they were turned on for another test.
  get section() {
    return {
      get: () => (this.list.length ? { items: this.list.map(({ name, code, inScope, from }) => ({ name, code, inScope, from })) } : undefined),
      set: (data, { file = '' } = {}) => {
        const own = this.list.filter((s) => !s.from).map((s) => ({ ...s, enabled: false }));
        const come = cleanScripts(data?.items).filter((s) => !own.some((o) => o.name === s.name && o.code === s.code))
          .map((s) => ({ ...s, id: undefined, enabled: false, from: file || 'a project file' }));
        return this.put([...own, ...come]);
      },
    };
  }

  // ---------- log ----------

  addLog(s, level, text, at) {
    this.log.push({ n: ++this.logSeq, ts: Date.now(), script: s.name || 'Script', id: s.id, level, text: clip(text, 2500), at: clip(at, 200) });
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    this.changed();
  }

  clearLog() { this.log = []; this.changed(); }

  changed() {
    this.timer ??= setTimeout(() => { this.timer = null; this.emit('change'); }, 150);
    this.timer.unref?.();
  }

  // ---------- traffic ----------

  // Scripts that are on, have the function and may see this URL
  pick(hook, url) {
    if (!this.list.some((s) => s.enabled)) return [];
    this.sync();
    let scoped = null;
    return this.list.filter((s) => {
      const x = s.enabled && this.host.map.get(s.id);
      if (!x || x.stopped || x.error || !(x.hooks ? x.hooks.includes(hook) : s.code.includes(hook))) return false;
      return !s.inScope || (scoped ??= this.scope().matches(url));
    });
  }

  wants(kind, url) { return this.pick(STAGES[kind].hook, url).length > 0; }

  // Bodies that never end are passed on while they arrive
  readsResponse({ method, status, headers }) {
    if (method === 'HEAD' || [204, 206, 304].includes(status) || Number(get(headers, 'content-length')) > MAX_SCRIPT_BODY) return false;
    return !LIVE_TYPES.test(get(headers, 'content-type') || '');
  }

  // msg: { method, url, headers, body } or { status, statusText, headers, body }, body is null when it is not at hand.
  // Never throws. Returns the message with hits for the history and dropped, or null if nothing happened.
  request(msg) { return this.pass('request', msg); }
  response(msg, req) { return this.pass('response', msg, req); }

  async pass(kind, msg, req, { host = this.host, scripts = this.pick(STAGES[kind].hook, (req || msg).url) } = {}) {
    const { hook, read, args } = STAGES[kind];
    const hits = [];
    let now = msg;
    for (const s of scripts) {
      const name = `Script ${s.name || 'without a name'}`;
      const at = `${hook} ${(req || now).method} ${(req || now).url}`;
      try {
        const seen = { ...now, headers: pairsOf(now.headers), ...(kind === 'response' ? { statusText: now.statusText || '' } : {}), ...bodyText(now.body, now.headers) };
        const a = await host.run(s.id, hook, args(seen, req), { at });
        if (!a) continue;
        if (a.value.dropped === true) return { ...now, hits: [...hits, { index: -1, name, count: 0 }], dropped: name };
        const { out, changed } = read(a.value, now, seen, (url) => !s.inScope || this.scope().matches(url));
        if (!changed) continue;
        now = out;
        hits.push({ index: -1, name, count: 1 });
        const x = host.map.get(s.id);
        if (x) x.changed++;
      } catch (e) {
        host.emit('log', s, 'error', e.message, at);
        hits.push({ index: -1, name, count: 0, error: clip(e.message, 300) });
      }
    }
    return hits.length ? { ...now, hits } : null;
  }

  // ---------- findings ----------

  async finding(f, url, entryId) {
    if (f.kind === 'script') return; // or two scripts could go on forever
    await this.findingPass(f, url, {
      note: (s, text) => this.findings.note(f, s.name || 'Script', text),
      add: (s, x) => this.findings.add(url, { kind: 'script', check: 'script', key: `${s.name}|${x.title}`, ...x }, entryId),
    });
  }

  async findingPass(f, url, { note, add }, { host = this.host, scripts = this.pick('onFinding', url) } = {}) {
    const { kind, check, severity, title, evidence, advice } = f;
    for (const s of scripts) {
      const at = `onFinding ${title}`;
      try {
        const a = await host.run(s.id, 'onFinding', [{ kind, check, severity, title, evidence, advice, host: f.host, url: f.urls?.[0] || '' }], { at, wait: 60000 });
        if (!a) continue;
        const list = (v) => (Array.isArray(v) ? v.slice(0, 5) : []);
        for (const t of list(a.value.notes)) if (typeof t === 'string' && t.trim()) note(s, clip(t.trim(), 500));
        for (const x of list(a.value.added)) add(s, readFinding(x));
      } catch (e) { host.emit('log', s, 'error', e.message, at); }
    }
  }

  // ---------- test ----------

  // Runs a script that is being edited on a recorded request, in a process of its own. Nothing is sent or stored.
  async test({ script, id }) {
    if (this.testing) throw new Error('A test is already running');
    const s = { ...cleanScript(script), enabled: true };
    const log = [];
    const host = this.newHost();
    this.testing = host;
    host.on('log', (_s, level, text, at) => log.push({ level, text, at: clip(at, 200) }));
    const only = { host, scripts: [s] };
    try {
      host.set([s]);
      const x = host.map.get(s.id);
      try { await host.queue(x, () => host.load(x)); } catch (e) { if (!log.length) log.push({ level: 'error', text: e.message, at: 'start' }); }
      const out = { log, hooks: x.hooks || [], failed: !!x.error || !x.hooks, sample: null };
      const e = this.lookup(id);
      if (!e || e.kind !== 'http' || out.failed) return out;
      const o = e.origReq || { method: e.method, url: e.url, headers: e.reqHeaders, body: e.reqBody, truncated: e.reqTruncated };
      const p = e.origRes || { status: e.status, statusText: e.statusText, headers: e.resHeaders, body: e.resBody, truncated: e.resTruncated };
      const showReq = (m) => R.buildRawRequest({ ...m, body: R.bodyForDisplay(m.body, m.headers) });
      const showRes = (m) => R.buildRawResponse({ ...m, body: R.bodyForDisplay(m.body, m.headers) });
      const base = (m) => ({ ...m, body: m.truncated ? null : m.body || Buffer.alloc(0) });
      const req = await this.pass('request', base(o), undefined, only);
      const sample = out.sample = { inScope: this.scope().matches(o.url), url: o.url, response: null, notes: [], added: [],
        request: { before: showReq(base(o)), after: req ? showReq(req) : null, dropped: !!req?.dropped } };
      if (p.status != null) {
        const from = base(p);
        const whole = this.readsResponse({ method: o.method, ...p });
        const res = await this.pass('response', whole ? from : { ...from, body: null }, req || o, only);
        sample.response = { before: showRes(from), after: res ? showRes(res.body ? res : { ...res, body: from.body }) : null, dropped: !!res?.dropped };
      }
      for (const f of (this.findings?.list() || []).filter((y) => y.kind !== 'script' && y.entries.includes(id)).slice(0, 10)) {
        await this.findingPass(f, o.url, { note: (_s, text) => sample.notes.push({ title: f.title, text }), add: (_s, y) => sample.added.push(y) }, only);
      }
      return out;
    } finally {
      host.close();
      this.testing = null;
    }
  }

  close() {
    this.closed = true;
    this.host.close();
    this.testing?.close();
  }
}

module.exports = { Scripts, ScriptHost, cleanScripts, MAX_SCRIPT_BODY };
