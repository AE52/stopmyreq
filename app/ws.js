// WebSocket messages: read, hold, change and add frames while they pass through (RFC 6455, compression RFC 7692).
//
// Bytes are passed on exactly as they came as long as nobody holds, edits or drops a message.
// Compressed messages can refer to earlier ones (context takeover). After an edit or a drop the other side is missing
// one of those, so from then on compressed messages of that direction are sent uncompressed, which is always allowed.
const crypto = require('crypto');
const zlib = require('zlib');

const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const TYPES = { 1: 'text', 2: 'binary', 8: 'close', 9: 'ping', 10: 'pong' };
const TAIL = Buffer.from([0, 0, 0xff, 0xff]);
const WINDOW = 32768;
const MAX_MESSAGE = 32 * 1024 * 1024; // unpacked; bigger ones pass through unread
const MAX_SHOWN = 1024 * 1024;         // kept for history
const MAX_HELD = 16 * 1024 * 1024;    // per direction, then the sender has to wait
const MAX_HELD_COUNT = 500;

function xor(buf, mask, offset) {
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ mask[(offset + i) & 3];
  return out;
}

// One complete, uncompressed frame
function encodeFrame(opcode, payload, masked) {
  const n = payload.length;
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  head[1] = (masked ? 0x80 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
  if (head.length === 4) head.writeUInt16BE(n, 2);
  else if (head.length === 10) head.writeBigUInt64BE(BigInt(n), 2);
  if (!masked) return Buffer.concat([head, payload]);
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, xor(payload, mask, 0)]);
}

// Splits a byte stream into frames. Calls header(frame, raw), data(frame, raw, offset) and end(frame).
class FrameReader {
  constructor(on) {
    this.on = on;
    this.head = Buffer.alloc(0);
    this.frame = null;
    this.left = 0;
  }

  push(chunk) {
    let pos = 0;
    while (pos < chunk.length) {
      if (!this.frame) {
        const need = this.headerSize() - this.head.length;
        this.head = Buffer.concat([this.head, chunk.subarray(pos, pos + need)]);
        pos += need;
        if (this.head.length < this.headerSize()) continue; // the length byte asked for more
        this.start();
      } else {
        const part = chunk.subarray(pos, pos + this.left);
        this.on.data(this.frame, part, this.frame.length - this.left);
        pos += part.length;
        this.left -= part.length;
      }
      if (this.frame && !this.left) { const f = this.frame; this.frame = null; this.on.end(f); }
    }
  }

  headerSize() {
    const h = this.head;
    if (h.length < 2) return 2;
    const n = h[1] & 0x7f;
    return 2 + (n === 126 ? 2 : n === 127 ? 8 : 0) + (h[1] & 0x80 ? 4 : 0);
  }

  start() {
    const h = this.head;
    const n = h[1] & 0x7f;
    const length = n === 126 ? h.readUInt16BE(2) : n === 127 ? Number(h.readBigUInt64BE(2)) : n;
    this.head = Buffer.alloc(0);
    this.left = length;
    this.frame = { fin: !!(h[0] & 0x80), rsv1: !!(h[0] & 0x40), rsv: h[0] & 0x30, opcode: h[0] & 0x0f, length,
      mask: h[1] & 0x80 ? Buffer.from(h.subarray(h.length - 4)) : null };
    this.on.header(this.frame, h);
  }
}

// What the server agreed to in Sec-WebSocket-Extensions. Returns { deflate, keepOut, keepIn } (keep: context takeover)
function readExtensions(headers) {
  const all = headers.filter(([k]) => k.toLowerCase() === 'sec-websocket-extensions').map(([, v]) => v).join(',').toLowerCase();
  const pmd = all.split(',').map((s) => s.split(';').map((p) => p.trim())).find(([name]) => name === 'permessage-deflate');
  return { deflate: !!pmd, keepOut: !!pmd && !pmd.includes('client_no_context_takeover'), keepIn: !!pmd && !pmd.includes('server_no_context_takeover') };
}

// One direction of a connection
class Side {
  constructor(conn, dir, src, dst, { deflate, keep }) {
    Object.assign(this, { conn, dir, src, dst, deflate, keep });
    this.masked = dir === 'out';
    this.window = Buffer.alloc(0); // last unpacked bytes, null when they are not known any more
    this.changed = false;          // compressed messages can't be passed on as they are
    this.cur = null;               // message being received
    this.ctl = null;               // control frame being received
    this.pending = [];             // held messages
    this.tail = [];                // frames that wait for the held ones (close)
    this.later = [];               // own messages that wait for the end of the current one
    this.closing = false;
    this.ended = false;
    this.stops = new Set();        // reasons why reading is paused
    this.reader = new FrameReader({
      header: (f, raw) => this.header(f, raw),
      data: (f, raw, offset) => this.data(f, raw, offset),
      end: (f) => this.end(f),
    });
  }

  write(buf) {
    if (this.dst.destroyed || this.dst.writableEnded) return;
    if (!this.dst.write(buf) && !this.stops.has('slow')) {
      this.stop('slow');
      this.dst.once('drain', () => this.go('slow'));
    }
  }

  stop(why) { this.stops.add(why); this.src.pause(); }
  go(why) { if (this.stops.delete(why) && !this.stops.size) this.src.resume(); }

  push(chunk) {
    this.reader.push(chunk);
    this.checkHeld();
  }

  header(f, raw) {
    if (f.opcode & 8) { this.ctl = { raw: [raw], data: [] }; return; }
    if (!this.cur) {
      const packed = f.rsv1 && this.deflate;
      const mode = this.pending.length || this.conn.shouldHold() ? 'hold' : packed && this.keep && this.changed ? 'rewrite' : 'pass';
      this.cur = { opcode: f.opcode || BINARY, packed, odd: !!f.rsv || (f.rsv1 && !packed), mode, raw: [], rawSize: 0, chunks: [], size: 0, frames: 0 };
    }
    this.cur.frames++;
    this.pass(raw);
  }

  // Bytes of the current message: on to the other side, or kept until it is complete
  pass(raw) {
    const m = this.cur;
    if (m.mode === 'pass') return this.write(raw);
    m.rawSize += raw.length;
    if (m.mode === 'hold') m.raw.push(Buffer.from(raw));
  }

  data(f, raw, offset) {
    const plain = () => (f.mask ? xor(raw, f.mask, offset) : Buffer.from(raw));
    if (f.opcode & 8) { this.ctl.raw.push(raw); this.ctl.data.push(plain()); return; }
    const m = this.cur;
    m.size += raw.length;
    if (!m.cut) m.chunks.push(plain());
    // Enough for history, or too big to unpack
    if (m.mode === 'pass' && m.size > (m.packed ? MAX_MESSAGE : MAX_SHOWN)) { m.cut = true; if (m.packed) m.chunks = []; }
    this.pass(raw);
  }

  end(f) {
    if (f.opcode & 8) return this.endControl(f);
    if (!f.fin) return;
    const m = this.cur;
    this.cur = null;
    this.unpack(m);
    if (m.mode === 'pass') this.conn.record(this.dir, m);
    else if (m.mode === 'rewrite') {
      if (!m.data) return this.conn.fail('A message could not be unpacked after an earlier one was changed');
      this.conn.record(this.dir, m);
      this.write(encodeFrame(m.opcode, m.data, this.masked));
    } else this.hold(m);
    for (const fn of this.later.splice(0)) fn();
  }

  endControl(f) {
    const { raw, data } = this.ctl;
    this.ctl = null;
    this.conn.record(this.dir, { opcode: f.opcode, data: Buffer.concat(data), frames: 1 });
    if (f.opcode === CLOSE) this.closing = true;
    // Ping and pong go on right away or the connection would time out, close comes after the held messages
    if (f.opcode === CLOSE && this.pending.length) this.tail.push(...raw.map((b) => Buffer.from(b)));
    else for (const b of raw) this.write(b);
  }

  // Sets m.data to the unpacked message, or null if it can't be read
  unpack(m) {
    const body = Buffer.concat(m.chunks);
    m.chunks = [];
    m.data = null;
    if (m.odd) return;
    if (!m.packed) { m.data = body; return; } // cut at the limit if it was longer
    if (!m.cut && this.window) {
      try {
        m.data = zlib.inflateRawSync(Buffer.concat([body, TAIL]), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_MESSAGE,
          ...(this.keep && this.window.length ? { dictionary: this.window } : {}) });
      } catch { /* broken or too big */ }
    }
    if (!this.keep) return;
    if (!m.data) this.window = null; // later messages may refer to this one
    else this.window = m.data.length >= WINDOW ? Buffer.from(m.data.subarray(-WINDOW)) : Buffer.concat([this.window, m.data]).subarray(-WINDOW);
  }

  hold(m) {
    if (!this.pending.length && !this.conn.shouldHold()) { this.conn.record(this.dir, m); return this.release(m, m.data, false); }
    this.pending.push(m);
    m.note = this.conn.record(this.dir, m, 'held');
    this.conn.ask(this.dir, m).then((d) => {
      const i = this.pending.indexOf(m);
      if (i < 0) return; // connection is gone
      const edited = !!d.data && !(m.data && d.opcode === m.opcode && d.data.equals(m.data));
      // Compressed messages have to arrive in their order to be readable
      const early = m.packed && this.pending.slice(0, i).some((p) => p.packed);
      this.pending.splice(i, 1);
      if (d.action === 'drop') {
        if (m.packed && this.keep) this.changed = true;
        this.conn.mark(m.note, { state: 'dropped' });
      } else {
        if (edited) this.conn.mark(m.note, { state: 'edited', original: m.data, data: d.data, opcode: d.opcode });
        else this.conn.mark(m.note, { state: '' });
        this.release(edited ? { ...m, opcode: d.opcode } : m, edited ? d.data : m.data, edited || early);
      }
      this.drained();
    });
  }

  // changed: the original bytes can't be used
  release(m, data, changed) {
    const linked = m.packed && this.keep;
    if (!changed && !(linked && this.changed)) { for (const b of m.raw) this.write(b); return; }
    if (!data) return this.conn.fail('A message could not be unpacked after an earlier one was changed');
    if (linked) this.changed = true;
    this.write(encodeFrame(m.opcode, data, this.masked));
  }

  // Own message, sent between two others
  inject(opcode, data) {
    if (this.closing || this.dst.destroyed || this.dst.writableEnded) throw new Error('The connection is closed');
    const send = () => {
      if (this.dst.destroyed) return;
      this.conn.record(this.dir, { opcode, data, frames: 1 }, 'added');
      this.write(encodeFrame(opcode, data, this.masked));
    };
    if (this.cur?.mode === 'pass') this.later.push(send); else send();
  }

  // Limits what is kept while messages are held
  checkHeld() {
    const m = this.cur;
    if (m?.mode === 'hold' && m.rawSize > MAX_HELD && !this.pending.length && !(m.packed && this.keep && this.changed)) {
      for (const b of m.raw.splice(0)) this.write(b);
      m.mode = 'pass';
    } else if (m && m.mode !== 'pass' && m.size > MAX_MESSAGE && !this.pending.length) {
      return this.conn.fail('A message is too big to change');
    }
    const size = this.pending.reduce((n, p) => n + p.rawSize, m?.mode === 'hold' ? m.rawSize : 0);
    if (this.pending.length && (size > MAX_HELD || this.pending.length >= MAX_HELD_COUNT)) this.stop('held');
    else this.go('held');
  }

  drained() {
    if (!this.pending.length) {
      for (const b of this.tail.splice(0)) this.write(b);
      if (this.ended) this.conn.finish(this.dst);
    }
    this.checkHeld();
  }
}

// A WebSocket connection after the handshake.
// hooks: { shouldHold(), ask(dir, message) -> Promise<{ action, opcode, data }>, record(dir, message, state) -> note, mark(note, patch), forget(messages), error(text), closed() }
class WsConnection {
  constructor({ client, server, headers, hooks }) {
    const x = readExtensions(headers);
    this.client = client;
    this.server = server;
    this.hooks = hooks;
    this.out = new Side(this, 'out', client, server, { deflate: x.deflate, keep: x.keepOut }); // browser to server
    this.in = new Side(this, 'in', server, client, { deflate: x.deflate, keep: x.keepIn });
    this.dead = false;
  }

  // First bytes that were read together with the handshake
  start(fromClient, fromServer) {
    for (const [side, first] of [[this.out, fromClient], [this.in, fromServer]]) {
      side.src.on('data', (c) => { if (!this.dead) side.push(c); });
      side.src.on('end', () => this.over(side, false));
      side.src.on('close', () => this.over(side, true));
      if (first?.length) side.push(first);
      if (!side.stops.size) side.src.resume();
    }
  }

  // The sender is done: close the other socket once everything held is decided
  over(side, closed) {
    side.ended = true;
    this.gone(side === this.out ? this.in : this.out);
    if (side.pending.length) return; // drained() does it later
    if (closed) this.finish(side.dst); else side.dst.end();
  }

  // The receiver has closed: held messages can't be delivered any more
  gone(side) {
    if (side.pending.length) {
      const list = side.pending.splice(0);
      for (const m of list) this.mark(m.note, { state: 'dropped' });
      this.hooks.forget(list);
    }
    if (this.client.destroyed && this.server.destroyed && !this.wasClosed) { this.wasClosed = true; this.hooks.closed(); }
  }

  finish(sock) { if (this.dead) sock.destroy(); else sock.destroySoon(); }

  fail(text) { this.hooks.error(text); this.destroy(); }

  // Closes both sockets at once, nothing else is sent
  destroy() {
    this.dead = true;
    this.client.destroy();
    this.server.destroy();
  }

  send(dir, opcode, data) { (dir === 'in' ? this.in : this.out).inject(opcode, data); }

  shouldHold() { return this.hooks.shouldHold(); }
  ask(dir, m) { return this.hooks.ask(dir, m); }
  record(dir, m, state = '') { return this.hooks.record(dir, m, state); }
  mark(note, patch) { this.hooks.mark(note, patch); }
}

// ---------- text form of binary messages ----------

const toHex = (buf) => (buf.toString('hex').match(/.{1,32}/g) || []).map((l) => l.match(/../g).join(' ')).join('\n');

function fromHex(text) {
  const hex = text.replace(/\s+/g, '');
  if (hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw new Error('Binary messages are written as hex bytes, like 48 65 6c');
  return Buffer.from(hex, 'hex');
}

module.exports = { WsConnection, FrameReader, encodeFrame, readExtensions, toHex, fromHex, TYPES, TEXT, BINARY, MAX_SHOWN };
