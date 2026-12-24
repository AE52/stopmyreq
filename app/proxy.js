// MITM proxy: intercept, kill switch, HTTP history, repeater.
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');
const R = require('./raw');
const X = require('./export');
const { Scope } = require('./scope');
const { Replacer, MAX_REPLACE_BODY } = require('./rules');
const { MAX_SCRIPT_BODY } = require('./scripts');
const W = require('./ws');
const { COLORS } = require('./project');
const { processForPort } = require('./system');

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'transfer-encoding',
  'te', 'trailer', 'upgrade']);
const MAX_STORE = 2 * 1024 * 1024;       // per body
const SMALL_BODY = 64 * 1024;            // uploads up to this size are read before they are sent on
const MAX_MESSAGES = 5000;                // per WebSocket connection
const MESSAGE_BYTES = 32 * 1024 * 1024;
const HISTORY_BYTES = 256 * 1024 * 1024;  // all stored bodies together
const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 64 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 64 }),
};

function toHeaderObject(pairs, { dropHop = true } = {}) {
  const obj = {};
  const names = new Map(); // "X-A" and "x-a" are the same header
  for (const [k, v] of pairs) {
    const lk = k.toLowerCase();
    if (dropHop && HOP.has(lk)) continue;
    if (lk === 'content-length') continue;
    const name = names.get(lk) || k;
    names.set(lk, name);
    if (obj[name] === undefined) obj[name] = v;
    else obj[name] = [].concat(obj[name], v);
  }
  return obj;
}

// First 2 MB of a body. Cut bodies are copied, or the whole original would stay in memory.
const keep = (body) => (body.length > MAX_STORE ? Buffer.from(body.subarray(0, MAX_STORE)) : body);

function storedReqBody(body) {
  return { reqBody: keep(body), reqTruncated: body.length > MAX_STORE };
}

// "[::1]" in a URL is the address ::1. TLS server names can't be IP addresses.
const connectHost = (hostname) => hostname.replace(/^\[(.*)\]$/, '$1');
const serverName = (hostname) => (net.isIP(connectHost(hostname)) ? '' : hostname);

const bodyBytes = (e) => (e.reqBody?.length || 0) + (e.resBody?.length || 0)
  + (e.origReq && e.origReq.body !== e.reqBody ? e.origReq.body?.length || 0 : 0) + (e.origRes?.body?.length || 0) + (e.messageBytes || 0);

function withLength(headers, body) {
  const at = headers.findIndex(([k]) => k.toLowerCase() === 'content-length');
  const out = headers.filter(([k]) => k.toLowerCase() !== 'content-length');
  out.splice(at < 0 ? out.length : at, 0, [at < 0 ? 'Content-Length' : headers[at][0], String(body.length)]);
  return out;
}

function flatPairs(pairs) {
  const out = [];
  for (const [k, v] of pairs) out.push(k, v);
  return out;
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('close', () => reject(new Error('Connection closed')));
  });
}

// Reads a whole body, but gives up after max bytes: { body } or { head } with the chunks so far, the stream is paused then
function readUpTo(stream, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const done = (fn, v) => {
      stream.off('data', onData).off('end', onEnd).off('error', reject).off('close', onClose);
      fn(v);
    };
    const onData = (c) => {
      chunks.push(c);
      size += c.length;
      if (size > max) { stream.pause(); done(resolve, { head: chunks }); }
    };
    const onEnd = () => done(resolve, { body: Buffer.concat(chunks) });
    const onClose = () => reject(new Error('Connection closed'));
    stream.on('data', onData).on('end', onEnd).on('error', reject).on('close', onClose);
  });
}

// What the client sends first in a tunnel. Empty if it waits for the server to speak.
function firstBytes(sock) {
  return new Promise((resolve) => {
    const done = (data) => { clearTimeout(timer); sock.off('data', done).off('close', done).pause(); resolve(Buffer.isBuffer(data) ? data : Buffer.alloc(0)); };
    const timer = setTimeout(done, 1500);
    sock.on('data', done).on('close', done);
  });
}

// Reads the head of an HTTP response from a raw socket: { raw, rest, status, statusText, headers }, null if it is not one
function readHead(sock) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const done = (v) => { sock.off('data', onData).off('close', onClose).pause(); resolve(v); };
    const onClose = () => done({ raw: buf, rest: Buffer.alloc(0) });
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) { if (buf.length > 64 * 1024) done({ raw: buf, rest: Buffer.alloc(0) }); return; }
      const raw = buf.subarray(0, i + 4);
      let head = {};
      try { head = R.parseRawResponse(raw.toString('latin1')); } catch { /* passed on unread */ }
      done({ ...head, raw, rest: buf.subarray(i + 4) });
    };
    sock.on('data', onData).on('close', onClose);
  });
}

// Keeps the first 2 MB of a passing stream for history. head: chunks that were read before.
class Tee {
  constructor(stream, head = []) {
    this.chunks = [];
    this.size = 0;
    for (const c of head) this.add(c);
    stream.on('data', (c) => this.add(c));
  }

  add(c) {
    if (this.size < MAX_STORE) this.chunks.push(c);
    this.size += c.length;
  }

  get body() { return keep(Buffer.concat(this.chunks)); }
  get truncated() { return this.size > MAX_STORE; }
}

// Row of the message list, with the start of the text
function messageSummary(m) {
  const start = m.data.subarray(0, 240);
  let text = '';
  if (m.type === 'close') text = m.data.length >= 2 ? `${m.data.readUInt16BE(0)} ${m.data.subarray(2).toString('utf8')}`.trim() : '';
  else if (m.unread) text = '(could not be unpacked)';
  else text = m.type === 'binary' ? W.toHex(start.subarray(0, 48)).replace('\n', ' ') : start.toString('utf8');
  return { n: m.n, ts: m.ts, dir: m.dir, type: m.type, size: m.size, preview: text, truncated: m.truncated, packed: m.packed, frames: m.frames, state: m.state };
}

// Entries read from a project file, with the same limits as the live history
class HistoryStore {
  constructor(settings) {
    this.S = settings;
    this.entries = new Map();
    this.bytes = 0;
    this.left = 0; // entries dropped because of the limits
  }

  add(e) { this.entries.set(e.id, e); this.bytes += bodyBytes(e); this.trim(); }

  // A message was added to the newest entry
  grow(e, n) {
    e.messageBytes += n;
    this.bytes += n;
    while (e.messages.length > MAX_MESSAGES || (e.messages.length > 1 && e.messageBytes > MESSAGE_BYTES)) {
      const old = e.messages.shift();
      const size = old.data.length + (old.original?.length || 0);
      e.messageBytes -= size;
      this.bytes -= size;
      e.messagesLost++;
    }
    this.trim();
  }

  trim() {
    const limit = this.S.historyLimit || 5000;
    while (this.entries.size > 1 && (this.entries.size > limit || this.bytes > HISTORY_BYTES)) {
      const [id, e] = this.entries.entries().next().value;
      this.bytes -= bodyBytes(e);
      this.entries.delete(id);
      this.left++;
    }
  }
}

class InterceptProxy extends EventEmitter {
  constructor({ ca, settings }) {
    super();
    this.ca = ca;
    this.S = settings;
    this.caTrusted = false;
    this.queue = new Map();
    this.history = new Map();
    this.portProc = new Map();     // client port -> Promise<process info>
    this.clientSockets = new Set();
    this.upstreams = new Set();
    this.repeats = new Set(); // Repeater requests on their way
    this.authority = new Map();    // client port -> host:port it asked for with CONNECT
    this.sockets = new Map();      // history id or symbol -> open WebSocket connection
    this.wsDirty = new Map();      // history id -> changed messages
    this.seq = 0;
    this.histSeq = 0;
    this.histBytes = 0;
    this.dirty = new Set();
    this.timer = null;
    this.scripts = null; // set by tools.js, see scripts.js
  }

  // ---------- start ----------

  start(port) {
    this.server = http.createServer();
    this.server.on('connection', (sock) => this.trackClient(sock));
    this.server.on('request', (req, res) => this.onRequest(req, res, 'http:'));
    this.server.on('connect', (req, sock, head) => this.onConnect(req, sock, head));
    this.server.on('upgrade', (req, sock, head) => this.onUpgrade(req, sock, head, 'http:'));
    this.server.on('clientError', (_e, sock) => sock.destroy());

    // ws:// pages and some http ones come through a tunnel without TLS
    this.plain = http.createServer();
    this.plain.on('request', (req, res) => this.onRequest(req, res, 'http:', true));
    this.plain.on('upgrade', (req, sock, head) => this.onUpgrade(req, sock, head, 'http:', true));
    this.plain.on('clientError', (_e, sock) => sock.destroy());

    this.mitm = https.createServer({
      SNICallback: (name, cb) => { try { cb(null, this.ca.contextFor(name)); } catch (e) { cb(e); } },
      ALPNProtocols: ['http/1.1'],
    });
    this.mitm.on('request', (req, res) => this.onRequest(req, res, 'https:'));
    this.mitm.on('upgrade', (req, sock, head) => this.onUpgrade(req, sock, head, 'https:'));
    this.mitm.on('tlsClientError', () => {});
    this.mitm.on('clientError', (_e, sock) => sock.destroy());

    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(); });
    });
  }

  stop() {
    this.server?.close();
    for (const s of this.clientSockets) s.destroy();
  }

  trackClient(sock) {
    const port = sock.remotePort;
    sock.proc = this.S.chromeOnly ? processForPort(port).catch(() => null) : Promise.resolve(null);
    this.portProc.set(port, sock.proc);
    this.clientSockets.add(sock);
    sock.on('close', () => { this.clientSockets.delete(sock); this.portProc.delete(port); this.authority.delete(port); });
    sock.on('error', () => {});
  }

  // Is this connection from one of the selected browsers? If the process is unknown, play safe and treat it as a target.
  async isTarget(port) {
    if (!this.S.chromeOnly) return { target: true, proc: null };
    const proc = await (this.portProc.get(port) || Promise.resolve(null));
    return { target: !proc || (!!proc.browser && (this.S.browsers || ['chrome']).includes(proc.browser)), proc };
  }

  // Compiled target scope, rebuilt when the rules change
  get scope() {
    if (!this.scopeCache || this.scopeFrom !== this.S.scopeRules) {
      this.scopeFrom = this.S.scopeRules;
      this.scopeCache = new Scope(this.scopeFrom);
    }
    return this.scopeCache;
  }

  // Compiled match and replace rules
  get replacer() {
    if (!this.replacerCache || this.replacerFrom !== this.S.replaceRules) {
      this.replacerFrom = this.S.replaceRules;
      this.replacerCache = new Replacer(this.replacerFrom);
    }
    return this.replacerCache;
  }

  records(url) { return !!this.S.capture && (!this.S.captureInScope || this.scope.matches(url)); }

  // Should this request stop in the intercept queue?
  intercepts(url) {
    if (this.S.interceptInScope && !this.scope.matches(url)) return false;
    try {
      if (this.S.scope && !new RegExp(this.S.scope, 'i').test(url)) return false;
      if (this.S.exclude && new RegExp(this.S.exclude, 'i').test(url)) return false;
    } catch { /* invalid regex */ }
    return true;
  }

  // ---------- kill switch ----------

  async applyKill() {
    if (!this.S.kill) return;
    for (const id of [...this.queue.keys()]) this.decide(id, { action: 'drop' });
    const jobs = [];
    for (const s of this.clientSockets) {
      jobs.push(this.isTarget(s.remotePort).then(({ target }) => { if (target) s.destroy(); }));
    }
    for (const u of this.upstreams) if (u.target) u.destroy();
    for (const c of this.sockets.values()) if (c.target) c.destroy();
    for (const r of this.repeats) r.destroy(new Error('The kill switch was turned on'));
    await Promise.all(jobs);
  }

  // ---------- CONNECT (HTTPS / WSS tunnels) ----------

  async onConnect(req, sock, head) {
    const [name, portStr] = req.url.split(/:(?=\d+$)/);
    const host = connectHost(name);
    const port = Number(portStr) || 443;
    const { target, proc } = await this.isTarget(sock.remotePort);
    if (sock.destroyed) return;

    const url = `https://${req.url}/`;
    if (target && this.S.kill) {
      if (this.records(url)) this.addHistory({ method: 'CONNECT', url, kind: 'tunnel', proc, error: 'KILL SWITCH' }, true);
      sock.end('HTTP/1.1 503 StopMyReq Kill Switch\r\n\r\n');
      return;
    }

    // Look inside: TLS is decrypted, plain HTTP is read as it is, anything else goes on as a blind tunnel
    let open = false;
    if (target && this.S.mitm && (this.caTrusted || port !== 443)) {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      open = true;
      if (!head?.length) head = await firstBytes(sock);
      if (sock.destroyed) return;
      const tls1 = head[0] === 0x16;
      const plain = /^[A-Z]{3,20} \S/.test(head.toString('latin1', 0, 40));
      if ((tls1 && this.caTrusted) || plain) {
        sock.unshift(head);
        this.authority.set(sock.remotePort, req.url);
        if (plain) { this.plain.emit('connection', sock); return sock.resume(); } // TLS reads the socket itself
        if (!net.isIP(host)) return this.mitm.emit('connection', sock);
        // Browsers send no server name for IP addresses, so the certificate has to be picked here
        const secure = new tls.TLSSocket(sock, { isServer: true, secureContext: this.ca.contextFor(host), ALPNProtocols: ['http/1.1'] });
        secure.on('error', () => sock.destroy());
        this.mitm.emit('secureConnection', secure);
        return;
      }
    }

    // Blind tunnel (no MITM): only the host is visible
    const entry = target && this.records(url)
      ? this.addHistory({ method: 'CONNECT', url, kind: 'tunnel', proc }) : null;
    const up = net.connect(port, host, () => {
      if (!open) sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      sock.pipe(up).pipe(sock);
      if (entry) this.patchHistory(entry, { status: 200, statusText: 'tunnel' });
    });
    up.target = target;
    this.upstreams.add(up);
    up.on('close', () => { this.upstreams.delete(up); this.finish(sock, target); if (entry) this.patchHistory(entry, { done: true }); });
    up.on('error', (e) => { if (entry) this.patchHistory(entry, { error: e.message, done: true }); sock.destroy(); });
    sock.on('close', () => this.finish(up, target));
  }

  // Close a socket after the data still on its way is written, or at once when the kill switch is on
  finish(sock, target) {
    if (target && this.S.kill) sock.destroy();
    else sock.destroySoon();
  }

  endEntry(entry, target) {
    if (entry && !entry.done) this.patchHistory(entry, { done: true, ...(target && this.S.kill ? { error: 'KILL SWITCH' } : {}) });
  }

  // ---------- WebSocket ----------

  async onUpgrade(req, sock, head, scheme, tunnel = false) {
    sock.on('error', () => {});
    const { target, proc } = await this.isTarget(req.socket.remotePort);
    const url = scheme === 'http:' && !tunnel ? req.url : `${scheme}//${req.headers.host || this.authority.get(req.socket.remotePort)}${req.url}`;
    let u;
    try { u = new URL(url); } catch { return sock.destroy(); }
    const isWs = /\bwebsocket\b/i.test(req.headers.upgrade || '');
    const asWs = (s) => (isWs ? s.replace(/^http/, 'ws') : s);
    if (target && this.S.kill) {
      if (this.records(url)) this.addHistory({ method: req.method, url: asWs(url), kind: 'ws', proc, error: 'KILL SWITCH' }, true);
      return sock.destroy();
    }
    if (sock.destroyed) return;

    let headers = R.pairsFromRaw(req.rawHeaders).filter(([k]) => k.toLowerCase() !== 'proxy-connection');
    const entry = target && this.records(url)
      ? this.addHistory({ method: req.method, url: asWs(url), kind: 'ws', proc, reqHeaders: headers }) : null;
    const scoped = this.scope.matches(url);
    const ruled = target && this.replacer.request({ url, headers, body: null }, scoped);
    if (ruled) {
      this.keepOriginal(entry, 'origReq', { method: req.method, url: asWs(url), headers }, ruled.hits);
      u = new URL(ruled.url);
      headers = ruled.headers;
      if (entry) this.patchHistory(entry, { url: asWs(ruled.url), reqHeaders: headers });
    }

    const secure = u.protocol === 'https:';
    const port = Number(u.port) || (secure ? 443 : 80);
    const up = secure
      ? tls.connect({ host: connectHost(u.hostname), port, servername: serverName(u.hostname), ALPNProtocols: ['http/1.1'] })
      : net.connect(port, connectHost(u.hostname));
    up.target = target;
    this.upstreams.add(up);
    let conn = null;
    const t0 = Date.now();
    up.on('error', (e) => {
      if (entry) this.patchHistory(entry, { error: e.message, done: true });
      if (entry?.status == null && !conn && !sock.destroyed) sock.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      else if (!conn) sock.destroy();
    });
    up.on('close', () => {
      this.upstreams.delete(up);
      if (!conn) this.finish(sock, target); // else the connection closes the other side when it is ready
      this.endEntry(entry, target);
    });
    sock.on('close', () => { if (!conn) this.finish(up, target); });

    await new Promise((resolve) => { up.once(secure ? 'secureConnect' : 'connect', resolve); up.once('close', resolve); });
    if (up.destroyed || sock.destroyed) return up.destroy();
    up.write(Buffer.from([`${req.method} ${u.pathname}${u.search} HTTP/1.1`, ...headers.map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n', 'latin1'));
    if (!isWs) { // e.g. h2c: not read, the request may have a body the server waits for
      if (head?.length) up.write(head);
      sock.pipe(up);
    }
    const answer = await readHead(up);
    if (sock.destroyed) return up.destroy();
    let { raw } = answer;
    let resHeaders = answer.headers || [];
    if (entry && answer.status) this.patchHistory(entry, { status: answer.status, statusText: answer.statusText, resHeaders, ms: Date.now() - t0 });
    const changed = target && answer.status && this.replacer.response({ status: answer.status, statusText: answer.statusText, headers: resHeaders, body: null }, scoped);
    if (changed) {
      this.keepOriginal(entry, 'origRes', { status: answer.status, statusText: answer.statusText, headers: resHeaders }, changed.hits);
      resHeaders = changed.headers;
      const first = answer.status === 101 ? `101 ${answer.statusText}` : `${changed.status} ${changed.statusText}`;
      raw = Buffer.from([`HTTP/1.1 ${first}`, ...resHeaders.map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n', 'latin1');
      if (entry) this.patchHistory(entry, { resHeaders, ...(answer.status === 101 ? {} : { status: changed.status, statusText: changed.statusText }) });
    }
    sock.write(raw);

    if (isWs && answer.status === 101 && target) {
      conn = this.openSocket({ url, client: sock, server: up, headers: answer.headers, target, entry, proc });
      conn.start(head, answer.rest);
      return;
    }
    // Refused, or not a WebSocket: pass the rest on
    const tee = entry && new Tee(up, answer.rest.length ? [answer.rest] : []);
    if (entry) up.on('close', () => this.patchHistory(entry, { resBody: tee.body, resTruncated: tee.truncated, size: tee.size }));
    if (answer.rest.length) sock.write(answer.rest);
    up.pipe(sock);
    if (isWs) { if (head?.length) up.write(head); sock.pipe(up); }
  }

  // Record and hold the messages of an accepted WebSocket
  openSocket({ url, client, server, headers, target, entry, proc }) {
    const queued = new Map(); // message -> queue id
    if (entry) Object.assign(entry, { messages: [], messageBytes: 0, messageSeq: 0 });
    const conn = new W.WsConnection({ client, server, headers, hooks: {
      shouldHold: () => !!(this.S.intercept && this.S.interceptMessages && !this.S.kill && this.intercepts(url)),
      ask: async (dir, m) => {
        const binary = m.opcode !== W.TEXT || !m.data || R.bufToText(m.data) == null;
        const big = !m.data || (binary && m.data.length > 1024 * 1024);
        const raw = big ? R.BINARY_PLACEHOLDER : binary ? W.toHex(m.data) : R.bufToText(m.data);
        const read = (d) => {
          const text = d.raw == null || big ? null : R.editedText(d.raw, raw);
          return text == null ? null : binary ? W.fromHex(text) : Buffer.from(text, 'utf8');
        };
        const d = await this.enqueue({ stage: 'message', method: 'WS', url: url.replace(/^http/, 'ws'), raw, proc, entry, dir, binary,
          check: (x) => { if (x.action === 'forward') read(x); }, onId: (id) => queued.set(m, id) });
        queued.delete(m);
        return { action: d.action, opcode: m.opcode, data: read(d) };
      },
      forget: (list) => { for (const m of list) if (queued.has(m)) this.decide(queued.get(m), { action: 'drop' }); },
      record: (dir, m, state) => (entry ? this.addMessage(entry, dir, m, state) : null),
      mark: (note, patch) => { if (note) this.markMessage(entry, note, patch); },
      error: (text) => { if (entry) this.patchHistory(entry, { error: text }); },
      closed: () => { this.sockets.delete(conn.key); this.endEntry(entry, target); },
    } });
    conn.target = target;
    conn.key = entry?.id ?? Symbol('ws');
    this.sockets.set(conn.key, conn);
    return conn;
  }

  // ---------- WebSocket messages in history ----------

  addMessage(entry, dir, m, state) {
    const data = m.data || Buffer.alloc(0);
    const cut = data.length > W.MAX_SHOWN;
    const size = m.cut ? m.size : m.data ? data.length : m.size || 0;
    const note = { n: ++entry.messageSeq, ts: Date.now(), dir, type: W.TYPES[m.opcode] || 'unknown', size,
      data: cut ? Buffer.from(data.subarray(0, W.MAX_SHOWN)) : data, truncated: cut || !!m.cut, unread: m.data === null,
      packed: !!m.packed, frames: m.frames || 1, state };
    entry.messages.push(note);
    let bytes = note.data.length;
    while (entry.messages.length > 1 && (entry.messages.length > MAX_MESSAGES || entry.messageBytes + bytes > MESSAGE_BYTES)) {
      const old = entry.messages.shift();
      bytes -= old.data.length + (old.original?.length || 0);
      entry.messagesLost = (entry.messagesLost || 0) + 1;
    }
    this.patchHistory(entry, { messageBytes: entry.messageBytes + bytes, size: entry.size + size });
    this.messageChanged(entry, note);
    return note;
  }

  markMessage(entry, note, { data, original, opcode, state }) {
    note.state = state;
    if (data) {
      const cut = (b) => (b.length > W.MAX_SHOWN ? Buffer.from(b.subarray(0, W.MAX_SHOWN)) : b);
      const before = note.data.length;
      Object.assign(note, { original: original && cut(original), data: cut(data), size: data.length, truncated: data.length > W.MAX_SHOWN, type: W.TYPES[opcode] });
      if (entry.messages.includes(note)) this.patchHistory(entry, { edited: true, messageBytes: entry.messageBytes + note.data.length + (note.original?.length || 0) - before });
    }
    this.messageChanged(entry, note);
  }

  messageChanged(entry, note) {
    if (this.history.get(entry.id) !== entry) return;
    let list = this.wsDirty.get(entry.id);
    if (!list) this.wsDirty.set(entry.id, list = new Set());
    list.add(note);
    this.wsTimer ??= setTimeout(() => {
      this.wsTimer = null;
      for (const [id, notes] of this.wsDirty) this.emit('messages', { id, items: [...notes].slice(-1000).map(messageSummary) });
      this.wsDirty.clear();
    }, 100);
  }

  messages(id) {
    const e = this.history.get(id);
    if (!e) throw new Error('Entry not found');
    return { open: this.sockets.has(id), lost: e.messagesLost || 0, items: (e.messages || []).map(messageSummary) };
  }

  message(id, n) {
    const m = this.history.get(id)?.messages?.find((x) => x.n === n);
    if (!m) throw new Error('Message not found');
    const show = (b) => {
      const text = m.type === 'binary' ? null : R.bufToText(b);
      return text == null ? { text: W.toHex(b.subarray(0, 256 * 1024)), binary: true } : { text, binary: false };
    };
    return { ...messageSummary(m), ...show(m.data), original: m.original ? show(m.original).text : null };
  }

  // Send an own message on an open connection
  sendMessage(id, { dir, binary, text }) {
    const conn = this.sockets.get(id);
    if (!conn) throw new Error('The connection is closed');
    if (this.S.kill) throw new Error('The kill switch is on');
    conn.send(dir === 'in' ? 'in' : 'out', binary ? W.BINARY : W.TEXT, binary ? W.fromHex(text) : Buffer.from(text, 'utf8'));
  }

  // ---------- HTTP requests ----------

  async onRequest(req, res, scheme, tunnel = false) {
    // Direct request to the proxy itself (e.g. http://127.0.0.1:8899/ca.pem)
    if (scheme === 'http:' && !tunnel && !/^https?:\/\//i.test(req.url)) return this.serveLocal(req, res);

    const url = scheme === 'http:' && !tunnel ? req.url : `${scheme}//${req.headers.host || this.authority.get(req.socket.remotePort)}${req.url}`;
    const { target, proc } = await this.isTarget(req.socket.remotePort);
    res.on('error', () => {});

    if (target && this.S.kill) {
      if (this.records(url)) this.addHistory({ method: req.method, url, proc, error: 'KILL SWITCH' }, true);
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      return res.end('StopMyReq: kill switch is on, request blocked.');
    }

    const intercepted = target && this.S.intercept && this.intercepts(url);
    // Big and open-ended uploads are streamed (body stays null) unless something here needs all of it
    const length = req.headers['content-length'];
    const scoped = this.scope.matches(url);
    const scripted = target && !!this.scripts?.wants('request', url);
    const ruledBody = target && this.replacer.wantsRequestBody(scoped);
    let body = null;
    let head = [];
    try {
      if (length == null && !req.headers['transfer-encoding']) body = Buffer.alloc(0);
      else if (intercepted || Number(length) <= SMALL_BODY) body = await collect(req);
      else if (ruledBody || scripted) ({ body = null, head = [] } = await readUpTo(req, ruledBody ? MAX_REPLACE_BODY : MAX_SCRIPT_BODY));
    } catch { return; }
    let headers = R.pairsFromRaw(req.rawHeaders).filter(([k]) => k.toLowerCase() !== 'proxy-connection');
    let method = req.method;
    let reqUrl = url;
    const entry = target && this.records(url)
      ? this.addHistory({ method, url, proc, reqHeaders: headers, ...(body ? storedReqBody(body) : {}) }) : null;

    const ruled = target && this.replacer.request({ url, headers, body }, scoped);
    if (ruled) {
      this.keepOriginal(entry, 'origReq', { method, url, headers, body }, ruled.hits);
      ({ url: reqUrl, headers, body } = ruled);
      if (entry) this.patchHistory(entry, { url: reqUrl, reqHeaders: headers, ...(body ? storedReqBody(body) : {}) });
    }

    const ran = scripted && await this.scripts.request({ method, url: reqUrl, headers, body });
    if (ran) {
      this.keepOriginal(entry, 'origReq', { method, url: reqUrl, headers, body }, ran.hits);
      ({ method, url: reqUrl, headers, body } = ran);
      if (entry) this.patchHistory(entry, { method, url: reqUrl, reqHeaders: headers, ...(body ? storedReqBody(body) : {}) });
    }
    // The script took a moment: the kill switch may be on now, or the browser gone
    if (scripted && (ran?.dropped || this.S.kill || req.socket.destroyed)) {
      if (entry) this.patchHistory(entry, { error: this.S.kill ? 'KILL SWITCH' : ran?.dropped ? `Dropped by ${ran.dropped}` : 'Closed by the browser', done: true });
      return req.socket.destroy();
    }

    // Intercept (request stage)
    if (intercepted) {
      const raw = R.buildRawRequest({ method, url: reqUrl, headers, body: R.bodyForDisplay(body, headers) });
      const d = await this.enqueue({ stage: 'request', method, url: reqUrl, raw, proc, entry });
      if (d.action === 'drop') {
        if (entry) this.patchHistory(entry, { error: 'Dropped', done: true });
        return req.socket.destroy();
      }
      const text = R.bodyForDisplay(body, headers);
      if (d.raw != null && R.editedText(d.raw, raw) != null) {
        try {
          const p = R.parseRawRequest(d.raw, new URL(reqUrl).protocol);
          p.body = R.editedText(p.body, text) ?? text;
          this.keepOriginal(entry, 'origReq', { method, url: reqUrl, headers, body });
          method = p.method; reqUrl = p.url; headers = p.headers;
          if (p.body !== text) {
            if (body.length) headers = headers.filter(([k]) => k.toLowerCase() !== 'content-encoding'); // the text was unpacked
            body = Buffer.from(p.body, 'utf8');
          }
          if (entry) this.patchHistory(entry, { method, url: reqUrl, reqHeaders: headers, ...storedReqBody(body), edited: true });
        } catch (e) {
          if (entry) this.patchHistory(entry, { error: `Edit error: ${e.message}`, done: true });
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(`StopMyReq: could not parse the edited request: ${e.message}`);
        }
      }
      if (this.S.kill) return req.socket.destroy();
    }

    if (entry?.origReq && body?.length) this.patchHistory(entry, { reqHeaders: withLength(headers, body) });
    this.forward({ method, url: reqUrl, headers, body, head, req, target, entry, res, intercepted, scoped });
  }

  // body: Buffer, or null to stream it from req (after the chunks in head)
  forward(ctx) {
    const { method, url, headers, body, head, req, target, entry, res } = ctx;
    let u;
    try { u = new URL(url); } catch (e) {
      res.writeHead(400); return res.end(e.message);
    }
    const mod = u.protocol === 'https:' ? https : http;
    const hdrs = toHeaderObject(headers);
    if (!body) {
      if (req.headers['content-length'] != null) hdrs['content-length'] = req.headers['content-length'];
      else hdrs['transfer-encoding'] = 'chunked';
    } else if (body.length || !['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(method)) hdrs['content-length'] = String(body.length);
    let up;
    try {
      up = mod.request({
        protocol: u.protocol, hostname: connectHost(u.hostname), port: u.port || undefined, path: u.pathname + u.search,
        method, headers: hdrs, servername: serverName(u.hostname),
        agent: body && !ctx.retried ? agents[u.protocol] : false, // a streamed body can't be sent twice, so don't risk an old connection
      });
    } catch (e) { // e.g. an edited header with characters that are not allowed
      if (entry) this.patchHistory(entry, { error: e.message, done: true });
      req.resume();
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`StopMyReq: could not send the request: ${e.message}`);
    }
    up.target = target;
    this.upstreams.add(up);
    // The browser went away (or the kill switch closed it): stop the request to the server too
    res.on('close', () => {
      if (res.writableFinished) return;
      if (entry && !entry.done) this.patchHistory(entry, { error: this.S.kill && target ? 'KILL SWITCH' : 'Closed by the browser', done: true });
      up.destroy();
    });
    const t0 = Date.now();
    let answered = false;
    up.on('error', (e) => {
      this.upstreams.delete(up);
      if (answered || res.destroyed) return; // early answer (the rest of the upload is not wanted) or nobody is waiting
      // The server closed an idle connection just as we used it again: send it once more on a new one, as browsers do
      if (body && up.reusedSocket && !ctx.retried && ['ECONNRESET', 'EPIPE'].includes(e.code) && !(target && this.S.kill)) {
        return this.forward({ ...ctx, retried: true });
      }
      if (entry) this.patchHistory(entry, { error: e.message, done: true });
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`StopMyReq: ${e.message}`); }
      else res.destroy();
    });
    up.on('response', (ur) => {
      this.upstreams.delete(up);
      answered = true;
      this.onResponse(ctx, ur, Date.now() - t0).catch((e) => {
        if (entry) this.patchHistory(entry, { error: e.message, done: true });
        res.destroy();
      });
    });
    if (body) return up.end(body);
    const tee = entry && new Tee(req, head);
    for (const c of head) up.write(c);
    req.pipe(up);
    up.on('close', () => { req.unpipe(up); req.resume(); }); // read the rest so the client gets the answer
    req.on('close', () => {
      if (entry) this.patchHistory(entry, { reqBody: tee.body, reqTruncated: tee.truncated });
      if (!req.complete) up.destroy();
    });
  }

  async onResponse({ method, url, headers: reqHeaders, target, entry, res, intercepted, scoped }, ur, ms) {
    let status = ur.statusCode;
    let statusText = ur.statusMessage;
    let headers = R.pairsFromRaw(ur.rawHeaders);
    if (entry) this.patchHistory(entry, { status, statusText, resHeaders: headers, ms });

    const hold = intercepted && this.S.intercept && this.S.interceptResponses && !this.S.kill;
    const rules = target ? this.replacer : null;
    let body = null; // null: streamed
    let head = [];
    const scripted = target && !!this.scripts?.wants('response', url);
    const ruledBody = rules?.wantsResponseBody(scoped, { method, status, headers });
    if (hold || ruledBody || (scripted && this.scripts.readsResponse({ method, status, headers }))) {
      ({ body = null, head = [] } = await readUpTo(ur, hold ? Infinity : ruledBody ? MAX_REPLACE_BODY : MAX_SCRIPT_BODY));
    }
    let resized = hold;

    const ruled = rules?.response({ status, statusText, headers, body }, scoped);
    if (ruled) {
      this.keepOriginal(entry, 'origRes', { status, statusText, headers, body }, ruled.hits);
      resized ||= ruled.body !== body;
      ({ status, statusText, headers, body } = ruled);
      if (entry) this.patchHistory(entry, { status, statusText, resHeaders: headers });
    }

    const ran = scripted && await this.scripts.response({ status, statusText, headers, body }, { method, url, headers: reqHeaders });
    if (ran) {
      this.keepOriginal(entry, 'origRes', { status, statusText, headers, body }, ran.hits);
      resized ||= ran.body !== body;
      ({ status, statusText, headers, body } = ran);
      if (entry) this.patchHistory(entry, { status, statusText, resHeaders: headers, ...(ran.dropped ? { error: `Dropped by ${ran.dropped}`, done: true } : {}) });
    }
    if (scripted) {
      if (res.destroyed) return; // its close handler has done the rest
      if (ran?.dropped || (!body && ur.destroyed && !ur.complete)) {
        if (entry && !entry.done) this.patchHistory(entry, { error: 'The server closed the connection', done: true });
        ur.destroy();
        return res.destroy();
      }
    }

    if (hold) {
      const raw = R.buildRawResponse({ status, statusText, headers: headers.filter(([k]) => !HOP.has(k.toLowerCase())), body: R.bodyForDisplay(body, headers) });
      const d = await this.enqueue({ stage: 'response', method, url, raw, status, entry });
      if (d.action === 'drop') { if (entry) this.patchHistory(entry, { error: 'Response dropped', done: true }); return res.destroy(); }
      if (d.raw != null && R.editedText(d.raw, raw) != null) {
        let p;
        const text = R.bodyForDisplay(body, headers);
        try { p = R.parseRawResponse(d.raw); p.body = R.editedText(p.body, text) ?? text; } catch (e) {
          if (entry) this.patchHistory(entry, { error: `Edit error: ${e.message}`, done: true });
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end(`StopMyReq: could not parse the edited response: ${e.message}`);
        }
        this.keepOriginal(entry, 'origRes', { status, statusText, headers, body });
        const enc = headers.find(([k]) => k.toLowerCase() === 'content-encoding');
        ({ status, statusText } = p);
        headers = p.headers.filter(([k]) => k.toLowerCase() !== 'content-encoding');
        if (p.body !== text) body = Buffer.from(p.body, 'utf8');
        else if (enc) headers.push(enc);
        if (entry) this.patchHistory(entry, { status, statusText, resHeaders: headers, edited: true });
      }
    }

    // Answers without a body keep the length the server gave
    const noBody = method === 'HEAD' || status === 204 || status === 304;
    if (body && resized && !noBody) {
      headers = withLength(headers, body);
      if (entry?.origRes) this.patchHistory(entry, { resHeaders: headers });
    }
    const h = headers.filter(([k]) => !HOP.has(k.toLowerCase()));
    try {
      // Checked first: after writeHead has failed the response can't be used properly any more
      for (const [k, v] of h) { http.validateHeaderName(k); http.validateHeaderValue(k, v); }
      res.writeHead(status, statusText, flatPairs(h));
    } catch (e) {
      if (entry) this.patchHistory(entry, { error: `Could not send the response: ${e.message}`, done: true });
      ur.destroy();
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`StopMyReq: could not send the edited response: ${e.message}`);
    }
    if (body) {
      if (entry) this.patchHistory(entry, { resBody: keep(body), resTruncated: body.length > MAX_STORE, size: body.length, done: true });
      return res.end(noBody ? undefined : body);
    }

    // Stream it through, keep the first 2 MB for history
    const tee = entry && new Tee(ur, head);
    for (const c of head) res.write(c);
    ur.pipe(res);
    ur.on('end', () => {
      if (entry) this.patchHistory(entry, { resBody: tee.body, resTruncated: tee.truncated, size: tee.size, done: true });
    });
    ur.on('error', (e) => { if (entry && !entry.done) this.patchHistory(entry, { error: e.message, done: true }); res.destroy(); });
    res.on('close', () => { // keep what came through before the browser closed it
      if (entry && !ur.complete) this.patchHistory(entry, { resBody: tee.body, resTruncated: tee.truncated, size: tee.size });
    });
  }

  serveLocal(req, res) {
    if (req.url === '/ca.pem') {
      res.writeHead(200, { 'content-type': 'application/x-pem-file', 'content-disposition': 'attachment; filename="stopmyreq-ca.pem"' });
      return res.end(require('fs').readFileSync(this.ca.certPath));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<h1>StopMyReq proxy</h1><p><a href="/ca.pem">CA certificate</a></p>');
  }

  // ---------- intercept queue ----------

  // check: throws if a decision can't be used, onId: gets the id of the queue item
  enqueue({ stage, method, url, raw, proc, status, entry, dir, binary, check, onId }) {
    return new Promise((resolve) => {
      const id = ++this.seq;
      const item = { id, stage, method, url, raw, status, ts: Date.now(), process: proc?.name || '', entryId: entry?.id, dir, binary, check, resolve };
      this.queue.set(id, item);
      onId?.(id);
      this.emit('queue-add', this.queueSummary(item));
      this.emit('status');
    });
  }

  queueSummary(it) {
    const { resolve, check, ...rest } = it;
    return rest;
  }

  decide(id, decision) {
    const it = this.queue.get(id);
    if (!it) return false;
    it.check?.(decision);
    this.queue.delete(id);
    this.emit('queue-remove', id);
    this.emit('status');
    it.resolve(decision);
    return true;
  }

  // ---------- history ----------

  addHistory(fields, done = false) {
    const id = ++this.histSeq;
    const e = { id, ts: Date.now(), kind: 'http', status: null, statusText: '', reqHeaders: [], reqBody: null,
      resHeaders: [], resBody: null, size: 0, error: '', done, ...fields, process: fields.proc?.name || '' };
    delete e.proc;
    this.history.set(id, e);
    this.histBytes += bodyBytes(e);
    this.trimHistory();
    this.markDirty(id);
    return e;
  }

  patchHistory(e, patch) {
    const before = bodyBytes(e);
    Object.assign(e, patch);
    if (this.history.get(e.id) !== e) return; // cleared, or another project was opened
    this.histBytes += bodyBytes(e) - before;
    this.trimHistory();
    this.markDirty(e.id);
  }

  // Remember what a request (origReq) or response (origRes) looked like before the first change
  keepOriginal(entry, key, msg, hits = []) {
    if (!entry) return;
    const changed = hits.some((h) => h.count) || !hits.length;
    const patch = { changes: [...(entry.changes || []), ...hits] };
    if (changed && !entry[key]) patch[key] = { ...msg, body: msg.body && keep(msg.body), truncated: msg.body?.length > MAX_STORE };
    this.patchHistory(entry, patch);
  }

  // Drop the oldest entries past the count limit or the memory budget
  trimHistory() {
    const limit = this.S.historyLimit || 5000;
    while (this.history.size > 1 && (this.history.size > limit || this.histBytes > HISTORY_BYTES)) {
      const [oldest, e] = this.history.entries().next().value;
      this.histBytes -= bodyBytes(e);
      this.history.delete(oldest);
      this.emit('history-remove', oldest);
    }
  }

  markDirty(id) {
    this.dirty.add(id);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const items = [...this.dirty].map((i) => this.history.get(i)).filter(Boolean).map((e) => this.histSummary(e));
      this.dirty.clear();
      if (items.length) this.emit('history', items);
    }, 120);
  }

  // Scope rules changed: every row needs its scope mark again
  refreshHistory() {
    for (const id of this.history.keys()) this.dirty.add(id);
    if (this.dirty.size) this.markDirty(this.dirty.values().next().value);
  }

  histSummary(e) {
    let host = '', path = e.url;
    try { const u = new URL(e.url); host = u.host; path = u.pathname + u.search; } catch {}
    const mime = (e.resHeaders.find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '').split(';')[0];
    return { id: e.id, ts: e.ts, kind: e.kind, method: e.method, url: e.url, host, path, status: e.status,
      mime, size: e.size, error: e.error, done: e.done, edited: !!(e.edited || e.origReq || e.origRes), process: e.process, ms: e.ms, inScope: this.scope.matches(e.url),
      note: e.note || '', color: e.color || '', messages: e.messages?.length };
  }

  detail(id) {
    const e = this.history.get(id);
    if (!e) throw new Error('Entry not found');
    const request = R.buildRawRequest({ method: e.method, url: e.url, headers: e.reqHeaders,
      body: R.bodyForDisplay(e.reqBody, e.reqHeaders, e.reqTruncated) });
    let response;
    if (e.status != null && (e.kind === 'http' || (e.kind === 'ws' && e.resHeaders.length))) {
      response = R.buildRawResponse({ status: e.status, statusText: e.statusText, headers: e.resHeaders,
        body: e.done ? R.bodyForDisplay(e.resBody, e.resHeaders, e.resTruncated) : '[loading...]' });
    } else if (e.error) response = `[error] ${e.error}`;
    else if (e.kind !== 'http') response = `[${e.kind}] ${e.status ? `${e.status} ${e.statusText}` : 'connecting'}`;
    else response = '[waiting for response]';
    const o = e.origReq;
    const p = e.origRes;
    return {
      request, response, url: e.url, kind: e.kind,
      originalRequest: o ? R.buildRawRequest({ ...o, body: R.bodyForDisplay(o.body, o.headers, o.truncated) }) : null,
      originalResponse: p ? R.buildRawResponse({ ...p, body: R.bodyForDisplay(p.body, p.headers, p.truncated) }) : null,
      editedByHand: !!e.edited,
      changes: e.changes || [],
    };
  }

  curl(id) {
    const e = this.history.get(id);
    if (!e) throw new Error('Entry not found');
    return X.toCurl({ method: e.method, url: e.url, headers: e.reqHeaders, body: e.reqBody, truncated: e.reqTruncated });
  }

  har(ids, version) {
    const list = (ids ? ids.map((i) => this.history.get(i)) : [...this.history.values()]).filter(Boolean);
    return X.toHar(list, version);
  }

  // Note and colour of a request, set by the user
  annotate(id, { note, color }) {
    const e = this.history.get(id);
    if (!e) throw new Error('Entry not found');
    const patch = {};
    if (note !== undefined) patch.note = String(note).slice(0, 5000);
    if (color !== undefined) patch.color = COLORS.includes(color) ? color : '';
    this.patchHistory(e, patch);
  }

  clearHistory() {
    this.replaceHistory(new HistoryStore(this.S));
  }

  // Show the entries of a store (an opened project) instead of the current ones
  replaceHistory({ entries, bytes }) {
    this.history = entries;
    this.histBytes = bytes;
    this.histSeq = Math.max(this.histSeq, ...[...entries.keys()].slice(-1));
    this.dirty.clear();
    this.wsDirty.clear();
    // Open connections go on, but they have no place in the new history
    for (const [key, c] of [...this.sockets]) {
      if (typeof key === 'symbol') continue;
      this.sockets.delete(key);
      this.sockets.set(c.key = Symbol('ws'), c);
    }
    this.emit('history-clear');
    this.refreshHistory();
  }

  newStore() { return new HistoryStore(this.S); }

  // ---------- Repeater ----------

  async repeat(raw, scheme, follow) {
    let { method, url, headers, body } = R.parseRawRequest(raw, scheme);
    let buf = Buffer.from(body, 'utf8');
    const t0 = Date.now();
    const notes = [];
    for (let hop = 0; hop < 10; hop++) {
      const r = await this.oneShot(method, url, headers, buf);
      if (follow && [301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.find(([k]) => k.toLowerCase() === 'location')?.[1];
        if (loc) {
          const next = new URL(loc, url).toString();
          notes.push(`# ${r.status} → ${next}`);
          if (r.status === 303 || ([301, 302].includes(r.status) && method === 'POST')) { method = 'GET'; buf = Buffer.alloc(0); }
          const nu = new URL(next);
          headers = headers.map(([k, v]) => (k.toLowerCase() === 'host' ? [k, nu.host] : [k, v]));
          url = next;
          continue;
        }
      }
      const text = R.buildRawResponse({ status: r.status, statusText: r.statusText, headers: r.headers,
        body: R.bodyForDisplay(r.body, r.headers) });
      return { raw: (notes.length ? notes.join('\n') + '\n' : '') + text, ms: Date.now() - t0, size: r.body.length };
    }
    throw new Error('Too many redirects');
  }

  oneShot(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      if (this.S.kill) throw new Error('The kill switch is on. Release it to send requests.');
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const hdrs = toHeaderObject(headers);
      if (body.length || !['GET', 'HEAD'].includes(method)) hdrs['content-length'] = String(body.length);
      const req = mod.request({ hostname: connectHost(u.hostname), port: u.port || undefined, path: u.pathname + u.search,
        method, headers: hdrs, servername: serverName(u.hostname), timeout: 30000 }, async (res) => {
        try {
          resolve({ status: res.statusCode, statusText: res.statusMessage, headers: R.pairsFromRaw(res.rawHeaders), body: await collect(res) });
        } catch (e) { reject(this.S.kill ? new Error('The kill switch was turned on') : e); }
      });
      this.repeats.add(req);
      req.on('close', () => this.repeats.delete(req));
      req.on('timeout', () => req.destroy(new Error('Timed out (30 s)')));
      req.on('error', reject);
      req.end(body);
    });
  }
}

module.exports = { InterceptProxy };
