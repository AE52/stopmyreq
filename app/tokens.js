// Collects tokens for the randomness test by sending one in-scope request again and again.
const { EventEmitter } = require('events');
const R = require('./raw');
const { Job } = require('./job');
const { sendGated, responseText } = require('./send');
const { MAX_TOKENS } = require('./randomness');

const DEFAULTS = { count: 200, delay: 100, concurrency: 1 };
const MISSES_TO_PAUSE = 10;
const clamp = (v, lo, hi, def) => { const n = Math.floor(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? def : Math.min(hi, Math.max(lo, n)); };

const bodyOf = (text) => { const i = text.indexOf('\n\n'); return i < 0 ? '' : text.slice(i + 2); };
const cookiesOf = (headers) => headers.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => {
  const pair = String(v).split(';')[0];
  const i = pair.indexOf('=');
  return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
});

// where: { from: 'cookie' | 'header', name } or { from: 'body', before, after }
function extract(where, headers, body) {
  if (where.from === 'cookie') return cookiesOf(headers).find(([k]) => k === where.name)?.[1] || '';
  if (where.from === 'header') return String(headers.find(([k]) => k.toLowerCase() === String(where.name).toLowerCase())?.[1] || '');
  const a = body.indexOf(where.before);
  if (a < 0) return '';
  const start = a + where.before.length;
  const end = where.after ? body.indexOf(where.after, start) : -1;
  const v = where.after ? (end < 0 ? '' : body.slice(start, end)) : body.slice(start).split(/\s/)[0];
  return v.length <= 4096 ? v : '';
}

function checkWhere(w) {
  if (!['cookie', 'header', 'body'].includes(w?.from)) throw new Error('Choose where the token is');
  if (w.from === 'body' ? !w.before : !w.name) throw new Error(w.from === 'body' ? 'Enter the text right before the token' : `Enter the ${w.from} name`);
  return w;
}

const HEADER_SKIP = /^(set-cookie|date|content-|cache-|expires|server|connection|keep-alive|vary|location|last-modified|strict-|x-frame|x-content|access-|transfer-|alt-svc|report|nel|link|age|via|accept)/i;
const looksLikeToken = (s) => /^[\w+/=.:~-]{8,}$/.test(s) && /[0-9]/.test(s);

// Values in one response that may be tokens
function candidates(headers, body) {
  const out = [];
  for (const [name, v] of cookiesOf(headers)) if (name && v.length >= 6) out.push({ where: { from: 'cookie', name }, label: `Cookie ${name}`, sample: v });
  for (const [name, v] of headers) if (!HEADER_SKIP.test(name) && looksLikeToken(String(v))) out.push({ where: { from: 'header', name }, label: `Header ${name}`, sample: v });
  const add = (before, after, label, sample) => {
    // Extraction uses the first match, so it has to give this very value
    if (looksLikeToken(sample) && extract({ from: 'body', before, after }, [], body) === sample) out.push({ where: { from: 'body', before, after }, label, sample });
  };
  for (const m of body.slice(0, 200000).matchAll(/"([\w.-]{1,60})"\s{0,3}:\s{0,3}"([^"\\]{8,1000})"/g)) add(m[0].slice(0, -m[2].length - 1), '"', `JSON ${m[1]}`, m[2]);
  for (const m of body.slice(0, 200000).matchAll(/name="([\w.[\]-]{1,60})"[^<>]{0,200}?value="([^"]{8,1000})"/g)) add(m[0].slice(0, -m[2].length - 1), '"', `Field ${m[1]}`, m[2]);
  return out.slice(0, 20);
}

class TokenCollector extends EventEmitter {
  constructor({ gate }) {
    super();
    this.gate = gate;
    this.slots = [];
    this.got = 0;
    this.missed = 0;
    this.count = 0;
    this.job = null;
    this.timer = null;
    this.finding = new AbortController(); // cuts find()
  }

  request(cfg) {
    const req = R.parseRawRequest(String(cfg.raw ?? ''), cfg.scheme === 'http:' ? 'http:' : 'https:');
    if (cfg.dropCookies) req.headers = req.headers.filter(([k]) => k.toLowerCase() !== 'cookie');
    return req;
  }

  // Sends the request once and lists what could be a token
  async find(cfg) {
    const signal = this.finding.signal;
    const r = await sendGated(this.gate, this.request(cfg), { signal });
    return { status: r.status, items: candidates(r.headers, bodyOf(await responseText(r))) };
  }

  start(cfg) {
    if (this.job?.active) throw new Error('Tokens are being collected already');
    const where = checkWhere(cfg.where);
    const req = this.request(cfg);
    this.gate.check(req.url, req.headers);
    this.got = 0;
    this.missed = 0;
    this.count = clamp(cfg.count, 1, MAX_TOKENS, DEFAULTS.count);
    let i = 0;
    let row = 0;
    const slots = this.slots = []; // in the order they were asked for
    const job = this.job = new Job({
      concurrency: clamp(cfg.concurrency, 1, 5, DEFAULTS.concurrency), delay: clamp(cfg.delay, 0, 60000, DEFAULTS.delay),
      next: () => (i < this.count ? i++ : undefined),
      work: async (n, signal) => {
        let why = 'no token in the response';
        try {
          const r = await sendGated(this.gate, req, { signal });
          const token = extract(where, r.headers, where.from === 'body' ? bodyOf(await responseText(r)) : '');
          if (signal.aborted) return;
          if (token) {
            slots[n] = token;
            this.got++;
            row = 0;
          } else { why += `, status ${r.status}`; this.missed++; row++; }
          if (r.status === 429 || r.status === 503) job.pause(`The server answered ${r.status}. It may be asking for fewer requests.`);
        } catch (e) {
          if (signal.aborted) return;
          if (e.fatal || e.name === 'GateError') { job.stop(e.message); return; }
          why = e.message;
          this.missed++;
          row++;
        }
        if (row >= MISSES_TO_PAUSE) { row = 0; job.pause(`${MISSES_TO_PAUSE} times in a row: ${why}`); }
        this.tell();
      },
    });
    job.on('change', () => this.tell(true));
    return this.state();
  }

  get tokens() { return this.slots.filter(Boolean); }

  state() {
    return { state: this.job?.state || 'idle', reason: this.job?.reason || '', got: this.got, missed: this.missed, count: this.count };
  }

  tell(now) {
    const run = () => { this.timer = null; this.emit('change', this.state()); };
    if (now) { clearTimeout(this.timer); run(); } else if (!this.timer) this.timer = setTimeout(run, 300);
  }

  clear() {
    this.stop();
    this.job = null;
    this.slots = [];
    this.got = this.missed = this.count = 0;
    this.tell(true);
  }

  pause() { this.job?.pause(''); }
  resume() { this.job?.resume(); }
  stop(reason = '') {
    this.job?.stop(reason);
    this.finding.abort(new Error(reason || 'Stopped'));
    this.finding = new AbortController();
  }
}

module.exports = { TokenCollector, extract, candidates, DEFAULTS };
