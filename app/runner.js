// Request runner: one request with marked positions, filled from payload lists, sent many times.
const { EventEmitter } = require('events');
const vm = require('vm');
const R = require('./raw');
const { apply, listOps } = require('./convert');
const { Job } = require('./job');
const { sendGated, responseText } = require('./send');

const OPEN = '⟦';
const CLOSE = '⟧';
const MODES = ['each', 'together', 'paired', 'combinations'];
const DEFAULTS = { concurrency: 2, delay: 200, max: 500 };
const LIMITS = { concurrency: 10, delay: 60000, max: 20000 };
const MAX_LIST = 200000;               // payloads per list
const KEEP_EACH = 64 * 1024;           // characters of response text kept per result
const KEEP_ALL = 48 * 1024 * 1024;     // and for all results together
const FAILS_TO_PAUSE = 10;

// ---------- template ----------

// "GET /⟦1⟧ HTTP/1.1" -> text parts around the marks, and the marked values
function parseTemplate(raw) {
  const parts = [];
  const marks = [];
  const inUrl = []; // marks in the first line
  let at = 0;
  for (;;) {
    const a = raw.indexOf(OPEN, at);
    const stray = raw.indexOf(CLOSE, at);
    if (a < 0) {
      if (stray >= 0) throw new Error(`${CLOSE} without ${OPEN} before it`);
      parts.push(raw.slice(at));
      break;
    }
    const b = raw.indexOf(CLOSE, a);
    const nested = raw.indexOf(OPEN, a + 1);
    if (stray < a && stray >= 0) throw new Error(`${CLOSE} without ${OPEN} before it`);
    if (b < 0 || (nested >= 0 && nested < b)) throw new Error(`${OPEN} without ${CLOSE} after it`);
    parts.push(raw.slice(at, a));
    marks.push(raw.slice(a + 1, b));
    inUrl.push(raw.lastIndexOf('\n', a) < 0);
    at = b + 1;
  }
  return { parts, marks, inUrl };
}

// Characters that would break the request line get escaped, everything else stays as given
const safeForLine = (s) => s.replace(/[^\x21-\x7e]|#/gu, (c) => { try { return encodeURIComponent(c); } catch { return '%EF%BF%BD'; } });

function fill(tpl, values) {
  return tpl.parts.map((p, i) => p + (i < values.length ? (tpl.inUrl[i] ? safeForLine(values[i]) : values[i]) : '')).join('');
}

// ---------- payloads ----------

const OWN_STEPS = {
  prefix: { name: 'Add before', arg: true, run: (s, a) => a + s },
  suffix: { name: 'Add after', arg: true, run: (s, a) => s + a },
  upper: { name: 'Upper case', run: (s) => s.toUpperCase() },
  lower: { name: 'Lower case', run: (s) => s.toLowerCase() },
};
const CONVERT_STEPS = new Set(['url-encode', 'url-encode-all', 'html-encode', 'base64-encode', 'base64url-encode', 'hex-encode',
  'url-decode', 'base64-decode', 'hex-decode', 'md5', 'sha1', 'sha256', 'sha512']);

const listSteps = () => [
  ...Object.entries(OWN_STEPS).map(([id, s]) => ({ id, name: s.name, arg: !!s.arg })),
  ...listOps().filter((o) => CONVERT_STEPS.has(o.id)).map(({ id, name }) => ({ id, name, arg: false })),
];

function runSteps(value, steps) {
  let v = value;
  for (const { op, arg } of steps || []) {
    if (Object.hasOwn(OWN_STEPS, op)) v = OWN_STEPS[op].run(v, String(arg ?? ''));
    else if (CONVERT_STEPS.has(op)) v = apply(op, Buffer.from(v, 'utf8')).toString('utf8');
    else throw new Error(`Unknown step: ${op}`);
  }
  return v;
}

function linesOf(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_LIST) throw new Error(`A list can have at most ${MAX_LIST.toLocaleString('en-US')} payloads`);
  return lines;
}

// spec: { type: 'list', text } | { type: 'range', from, to, step, pad } | { type: 'file', file } -> { count, at(i) }
function payloadList(spec, files) {
  let list;
  if (spec?.type === 'range') {
    const from = Number(spec.from);
    const to = Number(spec.to);
    const step = Math.abs(Number(spec.step || 1));
    const pad = Math.min(20, Math.max(0, Number(spec.pad) || 0));
    if (![from, to, step].every(Number.isSafeInteger) || !step || spec.from === '' || spec.to === '') throw new Error('Enter whole numbers for the range');
    const count = Math.floor(Math.abs(to - from) / step) + 1;
    if (count > MAX_LIST) throw new Error(`A range can have at most ${MAX_LIST.toLocaleString('en-US')} numbers`);
    const dir = to < from ? -step : step;
    list = { count, at: (i) => { const n = from + i * dir; return (n < 0 ? '-' : '') + String(Math.abs(n)).padStart(pad, '0'); } };
  } else {
    let lines;
    if (spec?.type === 'file') {
      lines = files?.get(spec.file)?.lines;
      if (!lines) throw new Error('Choose a payload file');
    } else lines = linesOf(spec?.text);
    list = { count: lines.length, at: (i) => lines[i] };
  }
  if (!list.count) throw new Error('A payload list is empty');
  return { count: list.count, at: (i) => runSteps(list.at(i), spec.steps) };
}

// ---------- plan ----------

const clamp = (v, lo, hi, def) => { const n = Math.floor(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? def : Math.min(hi, Math.max(lo, n)); };

// Everything a run needs, checked: { total, count, values(i), request(i), ... }
function makePlan(cfg, files) {
  const tpl = parseTemplate(String(cfg.raw ?? ''));
  const n = tpl.marks.length;
  if (!n) throw new Error('Mark at least one position in the request');
  const mode = MODES.includes(cfg.mode) ? cfg.mode : 'each';
  const need = mode === 'each' || mode === 'together' ? 1 : n;
  const lists = [];
  for (let i = 0; i < need; i++) {
    try { lists.push(payloadList(cfg.lists?.[i], files)); }
    catch (e) { throw new Error(need > 1 ? `Position ${i + 1}: ${e.message}` : e.message); }
  }
  let total; let pick;
  if (mode === 'each') {
    total = n * lists[0].count;
    pick = (i) => tpl.marks.map((m, p) => (p === Math.floor(i / lists[0].count) ? lists[0].at(i % lists[0].count) : m));
  } else if (mode === 'together') {
    total = lists[0].count;
    pick = (i) => { const v = lists[0].at(i); return tpl.marks.map(() => v); };
  } else if (mode === 'paired') {
    total = Math.min(...lists.map((l) => l.count));
    pick = (i) => lists.map((l) => l.at(i));
  } else {
    total = lists.reduce((a, l) => a * l.count, 1);
    pick = (i) => {
      let rest = i;
      const out = [];
      for (let p = n - 1; p >= 0; p--) { out[p] = lists[p].at(rest % lists[p].count); rest = Math.floor(rest / lists[p].count); }
      return out;
    };
  }
  const max = clamp(cfg.max, 1, LIMITS.max, DEFAULTS.max);
  return {
    mode, positions: n, total, count: Math.min(total, max), scheme: cfg.scheme === 'http:' ? 'http:' : 'https:',
    concurrency: clamp(cfg.concurrency, 1, LIMITS.concurrency, DEFAULTS.concurrency),
    delay: clamp(cfg.delay, 0, LIMITS.delay, DEFAULTS.delay), max,
    changed: (i) => (mode === 'each' ? Math.floor(i / lists[0].count) : null),
    values: pick, raw: (i) => fill(tpl, pick(i)),
  };
}

// ---------- match ----------

// Tests text against the pattern. A slow regex is cut off, so it cannot freeze the app.
function makeMatcher({ text, regex } = {}) {
  if (!text) return null;
  if (!regex) { const want = text.toLowerCase(); return (s) => s.toLowerCase().includes(want); }
  try { new RegExp(text, 'i'); } catch (e) { throw new Error(`Match: ${e.message.replace(/^Invalid regular expression: /, '')}`); }
  const box = vm.createContext({ p: text, s: '' });
  vm.runInContext('const re = new RegExp(p, "i")', box);
  const script = new vm.Script('re.test(s)');
  return (s) => {
    box.s = s;
    try { return script.runInContext(box, { timeout: 200 }); }
    catch (e) { throw e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? new Error('The match pattern is too slow, use a simpler one') : e; }
    finally { box.s = ''; }
  };
}

// ---------- run ----------

class Runner extends EventEmitter {
  constructor({ gate }) {
    super();
    this.gate = gate;
    this.files = new Map(); // id -> { name, lines }
    this.fileSeq = 0;
    this.rows = [];
    this.texts = new Map(); // row number -> response text
    this.kept = 0;
    this.fresh = [];
    this.timer = null;
    this.job = null;
    this.plan = null;
    this.by = '';
    this.run = 0; // goes up with every start and clear, so the window knows when old rows are gone
  }

  addFile(name, text) {
    const lines = linesOf(text);
    if (!lines.length) throw new Error('The file is empty');
    const id = ++this.fileSeq;
    this.files.set(id, { name, lines });
    if (this.files.size > 10) this.files.delete(this.files.keys().next().value);
    return { id, name, count: lines.length };
  }

  // What would happen, without sending anything
  preview(cfg) {
    const plan = makePlan(cfg, this.files);
    makeMatcher(cfg.match);
    const first = plan.raw(0);
    const req = R.parseRawRequest(first, plan.scheme);
    let blocked = '';
    try { this.gate.check(req.url, req.headers); } catch (e) { blocked = e.message; }
    return { positions: plan.positions, total: plan.total, count: plan.count, url: req.url, first: first.slice(0, 5000), blocked };
  }

  // by: who started it, if it was not the user
  start(cfg, by = '') {
    if (this.job?.active) throw new Error('A run is still active. Stop it first.');
    const plan = makePlan(cfg, this.files);
    const match = makeMatcher(cfg.match);
    const first = R.parseRawRequest(plan.raw(0), plan.scheme);
    this.gate.check(first.url, first.headers);
    this.clear();
    this.plan = plan;
    this.by = by;
    let i = 0;
    let fails = 0;
    const job = this.job = new Job({
      concurrency: plan.concurrency, delay: plan.delay,
      next: () => (i < plan.count ? i++ : undefined),
      work: async (n, signal) => {
        const row = { n: n + 1, values: [], status: null, size: null, ms: null, match: null, error: '', note: '' };
        try {
          const values = plan.values(n);
          const p = plan.changed(n);
          row.values = (p == null ? values : [values[p]]).map((v) => v.slice(0, 200));
          if (p != null) row.position = p + 1;
          const req = R.parseRawRequest(plan.raw(n), plan.scheme);
          const r = await sendGated(this.gate, req, { follow: !!cfg.follow, signal });
          const text = await responseText(r);
          if (signal.aborted) return;
          Object.assign(row, { status: r.status, size: r.size, ms: r.ms, note: r.notes.join(', ') });
          if (match) {
            try { row.match = match(text); } catch (e) { job.stop(e.message); }
          }
          this.keep(row.n, text);
          fails = 0;
          if ((r.status === 429 || r.status === 503) && cfg.pauseOnLimit !== false) job.pause(`The server answered ${r.status}. It may be asking for fewer requests.`);
        } catch (e) {
          if (signal.aborted) return; // stopped on purpose
          row.error = e.message;
          if (e.fatal) job.stop(e.message);
          else if (++fails === FAILS_TO_PAUSE) { fails = 0; job.pause(`${FAILS_TO_PAUSE} requests in a row failed: ${e.message}`); }
        }
        this.rows.push(row);
        this.fresh.push(row);
        this.tell();
      },
    });
    job.on('change', () => this.tell(true));
    return this.state();
  }

  keep(n, text) {
    const t = text.length > KEEP_EACH ? `${text.slice(0, KEEP_EACH)}\n\n[... truncated]` : text;
    this.texts.set(n, t);
    this.kept += t.length;
    while (this.kept > KEEP_ALL) {
      const [old, v] = this.texts.entries().next().value;
      this.texts.delete(old);
      this.kept -= v.length;
    }
  }

  // New rows go out in batches
  tell(now) {
    if (now) { clearTimeout(this.timer); this.timer = null; this.flush(); }
    else if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 250); }
  }

  flush() {
    const rows = this.fresh;
    this.fresh = [];
    this.emit('change', { ...this.state(), rows });
  }

  state() {
    return { run: this.run, state: this.job?.state || 'idle', reason: this.job?.reason || '', sent: this.rows.length, count: this.plan?.count || 0, total: this.plan?.total || 0, by: this.by };
  }

  detail(n) {
    const row = this.rows.find((r) => r.n === n);
    if (!row) throw new Error('This result is gone');
    const raw = this.plan.raw(n - 1);
    return { request: raw, scheme: this.plan.scheme, response: this.texts.get(n) ?? (row.error ? `[error] ${row.error}` : '[This response was dropped to save memory. Send the request again to see it.]') };
  }

  pause(reason = '') { this.job?.pause(reason); }
  resume() { this.job?.resume(); }
  stop(reason = '') { this.job?.stop(reason); }

  clear() {
    if (this.job?.active) throw new Error('Stop the run first');
    this.rows = [];
    this.fresh = [];
    this.texts.clear();
    this.kept = 0;
    this.plan = null;
    this.job = null;
    this.by = '';
    this.run++;
    return this.state();
  }
}

module.exports = { Runner, makePlan, parseTemplate, makeMatcher, listSteps, DEFAULTS, LIMITS };
