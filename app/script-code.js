// The code that runs inside the script process, see script-window.js. Nothing here runs in the app itself.
//
// host:    in the page. Starts one worker per script and passes strings between it and the app.
// prelude: in the worker, before the user's code. Takes away everything a script does not need.
// The real walls are around the process (sandbox, no network, no Node). What prelude removes gives clear errors on top of that,
// and leaves a script no way to go on working after its call is done.

function host(maxResult) {
  const workers = new Map(); // id -> { worker, done }
  const stop = (id) => { workers.get(id)?.worker.terminate(); workers.delete(id); };
  const answer = (x, text) => { const { done } = x; x.done = null; done?.(text); };
  globalThis.smrHost = {
    stop,
    // Both resolve with a JSON text. A script can send whatever it wants, so only strings of a sane size get through.
    start: (id, source) => new Promise((done) => {
      stop(id);
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const x = { worker: new Worker(url), done };
      workers.set(id, x);
      x.worker.onmessage = ({ data }) => {
        if (typeof data !== 'string') answer(x, JSON.stringify({ error: 'The script gave a wrong answer' }));
        else answer(x, data.length > maxResult ? JSON.stringify({ error: 'The result is too big' }) : data);
      };
      x.worker.onerror = (e) => { e.preventDefault(); answer(x, JSON.stringify({ error: String(e.message || 'The script could not be loaded'), line: e.lineno })); };
    }),
    call: (id, text) => new Promise((done) => {
      const x = workers.get(id);
      if (!x) return done(JSON.stringify({ error: 'The script is not loaded' }));
      x.done = done;
      x.worker.postMessage(text);
    }),
  };
}

function prelude(self, codeStart, limits) {
  const KEEP = new Set(['Object', 'Function', 'Array', 'Number', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'undefined', 'Boolean', 'String',
    'Symbol', 'Date', 'Promise', 'RegExp', 'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
    'globalThis', 'JSON', 'Math', 'Intl', 'ArrayBuffer', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array',
    'Uint8ClampedArray', 'Float32Array', 'Float64Array', 'BigUint64Array', 'BigInt64Array', 'DataView', 'Map', 'BigInt', 'Set', 'WeakMap', 'WeakSet',
    'Proxy', 'Reflect', 'Iterator', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape', 'isFinite', 'isNaN',
    'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'crypto', 'Crypto', 'CryptoKey', 'SubtleCrypto', 'structuredClone']);
  const post = self.postMessage.bind(self);
  const listen = self.addEventListener.bind(self);
  const { parse, stringify } = JSON;
  for (let o = self; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) if (!KEEP.has(k)) delete o[k];
  }

  const show = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    try { return stringify(v) ?? String(v); } catch { return String(v); }
  };
  let logs = [];
  const log = (...list) => { if (logs.length < limits.logs) logs.push(list.map(show).join(' ').slice(0, limits.logText)); };
  self.log = log;
  self.console = { log, info: log, warn: log, error: log, debug: log };

  // Line of the user's code where an error happened
  const lineOf = (e) => {
    for (const m of String(e?.stack || '').matchAll(/:(\d+):\d+\)?$/gm)) if (Number(m[1]) >= codeStart) return Number(m[1]);
    return undefined;
  };
  const answer = (o) => {
    let text;
    try { text = stringify({ ...o, logs }); } catch (e) { text = stringify({ error: `The result can't be read: ${show(e)}`, logs }); }
    logs = [];
    post(text);
  };

  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  class Message {
    constructor(data) { Object.assign(this, data); }
    header(name) { return this.headers.find(([k]) => same(k, name))?.[1] ?? null; }
    addHeader(name, value) { this.headers.push([String(name), String(value)]); }
    removeHeader(name) { this.headers = this.headers.filter(([k]) => !same(k, name)); }
    setHeader(name, value) {
      const at = this.headers.findIndex(([k]) => same(k, name));
      if (at < 0) return this.addHeader(name, value);
      this.headers = this.headers.filter(([k], i) => i === at || !same(k, name));
      this.headers[at] = [this.headers[at][0], String(value)];
    }
    drop() { this.dropped = true; }
  }
  const HOOKS = {
    async onRequest(fn, [data]) {
      const req = new Message(data);
      await fn(req);
      return { method: req.method, url: req.url, headers: req.headers, body: req.body, dropped: req.dropped === true };
    },
    async onResponse(fn, [data, request]) {
      const res = new Message(data);
      await fn(res, new Message(request));
      return { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body, dropped: res.dropped === true };
    },
    async onFinding(fn, [data]) {
      const notes = [];
      const added = [];
      await fn({ ...data, note: (text) => { notes.push(show(text)); }, add: (f) => { added.push(f); } });
      return { notes, added };
    },
  };

  self.smrRegister = (found) => {
    delete self.smrRegister;
    listen('message', async ({ data }) => {
      const { hook, args } = parse(data);
      if (!found[hook]) return answer({ missing: true });
      try { answer({ value: await HOOKS[hook](found[hook], args) }); } catch (e) { answer({ error: show(e), line: lineOf(e) }); }
    });
    answer({ hooks: Object.keys(found).filter((k) => found[k]) });
  };
}

const HOOK_NAMES = ['onRequest', 'onResponse', 'onFinding'];
const LIMITS = { logs: 20, logText: 2000 };
const before = (codeStart) => `(${prelude})(self, ${codeStart}, ${JSON.stringify(LIMITS)});\n`;
const CODE_START = before(1).split('\n').length; // first line of the user's code in the worker

const workerSource = (code) => `${before(CODE_START)}${code}\n;smrRegister({ ${HOOK_NAMES.map((h) => `${h}: typeof ${h} === 'function' ? ${h} : null`).join(', ')} });`;
const hostSource = (maxResult) => `(${host})(${Number(maxResult)}); true`;

module.exports = { workerSource, hostSource, CODE_START, HOOK_NAMES };
