// WebSocket messages through the proxy, with a small client and server written for the test.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const crypto = require('crypto');
const { InterceptProxy } = require('../proxy');
const { FrameReader, encodeFrame, readExtensions, toHex, fromHex } = require('../ws');

const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const DEFLATE = 'permessage-deflate';

// One end of a connection: sends frames (with real context takeover) and decodes what comes in
class Peer {
  constructor(sock, masked) {
    this.sock = sock;
    this.masked = masked;
    this.sent = [];
    this.got = [];
    this.messages = [];
    this.closed = new Promise((r) => sock.on('close', r));
    sock.on('error', () => {}).on('end', () => sock.end());
    this.deflate = zlib.createDeflateRaw();
    this.inflate = zlib.createInflateRaw();
    this.chain = Promise.resolve();
    let cur = null;
    this.reader = new FrameReader({
      header: (f) => { if (!(f.opcode & 8)) cur ??= { opcode: f.opcode, packed: f.rsv1, parts: [] }; else cur ??= null; this.ctl = []; },
      data: (f, raw, at) => {
        const plain = Buffer.from(raw.map((b, i) => (f.mask ? b ^ f.mask[(at + i) & 3] : b)));
        (f.opcode & 8 ? this.ctl : cur.parts).push(plain);
      },
      end: (f) => {
        if (f.opcode & 8) { this.messages.push([f.opcode, Buffer.concat(this.ctl).toString()]); return; }
        if (!f.fin) return;
        const m = cur;
        cur = null;
        const slot = [m.opcode, null];
        this.messages.push(slot);
        const body = Buffer.concat(m.parts);
        if (!m.packed) slot[1] = body.toString();
        else this.chain = this.chain.then(async () => { slot[1] = (await this.zip(this.inflate, Buffer.concat([body, Buffer.from([0, 0, 255, 255])]))).toString(); });
      },
    });
    sock.on('data', (c) => { this.got.push(c); this.reader.push(c); });
  }

  zip(stream, buf) {
    return new Promise((resolve, reject) => {
      const out = [];
      const onData = (c) => out.push(c);
      stream.on('data', onData);
      stream.once('error', reject);
      stream.write(buf);
      stream.flush(zlib.constants.Z_SYNC_FLUSH, () => { stream.off('data', onData).off('error', reject); resolve(Buffer.concat(out)); });
    });
  }

  raw(buf) { this.sent.push(buf); this.sock.write(buf); }

  frame(opcode, payload, { fin = true, rsv1 = false } = {}) {
    const f = encodeFrame(opcode, payload, this.masked);
    f[0] = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | opcode;
    return f;
  }

  text(s) { this.raw(this.frame(1, Buffer.from(s))); }

  async packed(s, pieces = 1) {
    const body = (await this.zip(this.deflate, Buffer.from(s))).subarray(0, -4);
    const step = Math.ceil(body.length / pieces);
    const frames = [];
    for (let i = 0; i < pieces; i++) frames.push(this.frame(i ? 0 : 1, body.subarray(i * step, (i + 1) * step), { fin: i === pieces - 1, rsv1: !i }));
    return frames;
  }

  async list() { await this.chain; return this.messages.map(([, t]) => t); }
}

let proxy, settings, server, port, accept;

test.before(async () => {
  server = http.createServer((req, res) => res.end('plain'));
  server.on('upgrade', (req, sock) => {
    if (req.url === '/no') return sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\n\r\nnope');
    const key = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const ext = req.headers['sec-websocket-extensions'];
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n${ext ? `Sec-WebSocket-Extensions: ${ext}\r\n` : ''}\r\n`);
    accept(new Peer(sock, false), req);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  settings = { chromeOnly: false, capture: true, intercept: false, interceptMessages: false, kill: false, mitm: true, scope: '', exclude: '', historyLimit: 100 };
  proxy = new InterceptProxy({ ca: {}, settings });
  await proxy.start(0);
});
test.after(() => { proxy.stop(); server.close(); server.closeAllConnections(); });

// Opens a WebSocket through the proxy: { client, srv, entry }
async function open({ path = '/ws', ext = '', tunnel = false } = {}) {
  const accepted = new Promise((r) => { accept = r; });
  const sock = net.connect(proxy.port, '127.0.0.1');
  const at = `127.0.0.1:${port}`;
  const read = () => new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const on = (c) => { buf = Buffer.concat([buf, c]); if (buf.includes('\r\n\r\n')) { sock.off('data', on); resolve(buf.toString()); } };
    sock.on('data', on);
  });
  if (tunnel) {
    sock.write(`CONNECT ${at} HTTP/1.1\r\nHost: ${at}\r\n\r\n`);
    assert.match(await read(), /^HTTP\/1.1 200/);
  }
  sock.write(`GET ${tunnel ? '' : `http://${at}`}${path} HTTP/1.1\r\nHost: ${at}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n${ext ? `Sec-WebSocket-Extensions: ${ext}\r\n` : ''}\r\n`);
  const reply = await read();
  if (!reply.startsWith('HTTP/1.1 101')) return { reply, sock, entry: [...proxy.history.values()].pop() };
  const client = new Peer(sock, true);
  return { client, srv: await accepted, entry: [...proxy.history.values()].pop() };
}

async function holding(fn) {
  const items = [];
  const onAdd = (it) => items.push(it);
  settings.intercept = settings.interceptMessages = true;
  proxy.on('queue-add', onAdd);
  try { await fn(items); } finally { proxy.off('queue-add', onAdd); settings.intercept = settings.interceptMessages = false; }
}

test('untouched traffic is passed on byte for byte and recorded', async () => {
  const { client, srv, entry } = await open({ ext: DEFLATE });
  const big = crypto.randomBytes(150000).toString('hex');
  const bytes = [];
  for (const [i, p] of [client, srv].entries()) {
    const side = [
      ...await p.packed(`hello ${i} hello hello`), ...await p.packed('hello again, hello', 3),
      p.frame(1, Buffer.from('split '), { fin: false }), p.frame(9, Buffer.from('beat')), p.frame(0, Buffer.from('mess'), { fin: false }), p.frame(0, Buffer.from('age')),
      p.frame(2, Buffer.from([0, 255, 1])), p.frame(1, Buffer.alloc(0)), ...await p.packed(big), ...await p.packed('hello after big'),
    ];
    const all = Buffer.concat(side);
    bytes.push(all);
    // Odd pieces, so headers and payloads are cut everywhere
    for (let at = 0, n = 1; at < all.length; at += n, n = (n * 7) % 9973 + 1) { p.sock.write(all.subarray(at, at + n)); if (at < 400) await tick(1); }
  }
  await tick(400);
  assert.ok(Buffer.concat(srv.got).equals(bytes[0]), 'browser to server');
  assert.ok(Buffer.concat(client.got).equals(bytes[1]), 'server to browser');
  const text = (dir) => entry.messages.filter((m) => m.dir === dir).map((m) => [m.type, m.type === 'binary' ? toHex(m.data) : m.data.toString()]);
  for (const [i, dir] of ['out', 'in'].entries()) {
    assert.deepEqual(text(dir), [['text', `hello ${i} hello hello`], ['text', 'hello again, hello'], ['ping', 'beat'], ['text', 'split message'],
      ['binary', '00 ff 01'], ['text', ''], ['text', big], ['text', 'hello after big']]);
  }
  assert.deepEqual(entry.messages.filter((m) => m.dir === 'out').map((m) => m.frames), [1, 3, 1, 3, 1, 1, 1, 1]);
  assert.equal(entry.status, 101);
  assert.equal(entry.messageBytes, entry.messages.reduce((n, m) => n + m.data.length, 0));
  client.sock.end();
  await srv.closed;
  await tick();
  assert.ok(entry.done);
  assert.equal(proxy.sockets.size, 0);
});

test('ws:// through a CONNECT tunnel is read too', async () => {
  const { client, srv, entry } = await open({ tunnel: true });
  client.text('in the tunnel');
  await tick();
  assert.deepEqual(await srv.list(), ['in the tunnel']);
  assert.equal(entry.url, `ws://127.0.0.1:${port}/ws`);
  assert.equal(entry.messages.length, 1);
  client.sock.destroy();
});

test('a refused handshake reaches the client', async () => {
  const { reply, entry } = await open({ path: '/no' });
  assert.match(reply, /^HTTP\/1.1 403 Forbidden[^]*nope$/);
  await tick();
  assert.equal(entry.status, 403);
  assert.equal(entry.resBody.toString(), 'nope');
});

test('hold, edit and drop, and later compressed messages stay readable', async () => {
  await holding(async (items) => {
    const { client, srv, entry } = await open({ ext: DEFLATE });
    for (const p of [client, srv]) for (const s of ['first common words', 'second common words', 'third common words', 'fourth common words']) for (const f of await p.packed(s)) p.raw(f);
    client.raw(client.frame(9, Buffer.from('still alive')));
    await tick();
    assert.equal(items.length, 8);
    assert.deepEqual(srv.messages, [[9, 'still alive']], 'only the ping passed');
    assert.ok(items.every((i) => i.stage === 'message' && !i.binary));
    for (const dir of ['out', 'in']) {
      const [a, b, c, d] = items.filter((i) => i.dir === dir);
      proxy.decide(a.id, { action: 'forward', raw: 'FIRST' });
      proxy.decide(b.id, { action: 'drop' });
      proxy.decide(d.id, { action: 'forward' }); // before the third
      proxy.decide(c.id, { action: 'forward', raw: c.raw });
    }
    await tick();
    assert.deepEqual((await srv.list()).slice(1), ['FIRST', 'fourth common words', 'third common words']);
    assert.deepEqual(await client.list(), ['FIRST', 'fourth common words', 'third common words']);
    settings.interceptMessages = false;
    for (const f of await client.packed('fifth common words', 2)) client.raw(f);
    await tick();
    assert.equal((await srv.list()).pop(), 'fifth common words');
    const out = entry.messages.filter((m) => m.dir === 'out' && m.type === 'text');
    assert.deepEqual(out.map((m) => m.state), ['edited', 'dropped', '', '', '']);
    assert.equal(out[0].original.toString(), 'first common words');
    assert.ok(entry.edited);
    client.sock.destroy();
  });
});

test('held messages that are not changed go out with their own bytes', async () => {
  await holding(async (items) => {
    const { client, srv } = await open({ ext: DEFLATE });
    for (const s of ['same same', 'same again same']) for (const f of await client.packed(s, 2)) client.raw(f);
    client.raw(client.frame(8, Buffer.from([3, 232])));
    await tick();
    assert.equal(srv.got.length, 0, 'close waits for the held messages');
    for (const i of items) proxy.decide(i.id, { action: 'forward' });
    await tick();
    assert.ok(Buffer.concat(srv.got).equals(Buffer.concat(client.sent)));
    client.sock.destroy();
  });
});

test('binary messages are edited as hex', async () => {
  await holding(async (items) => {
    const { client, srv } = await open();
    client.raw(client.frame(2, Buffer.from([1, 2, 3])));
    await tick();
    assert.equal(items[0].raw, '01 02 03');
    assert.throws(() => proxy.decide(items[0].id, { action: 'forward', raw: '01 0' }), /hex bytes/);
    assert.ok(proxy.queue.has(items[0].id), 'still held after a mistake');
    proxy.decide(items[0].id, { action: 'forward', raw: '41 42' });
    await tick();
    assert.deepEqual(srv.messages, [[2, 'AB']]);
    client.sock.destroy();
  });
});

test('the server closing does not lose held messages, the browser closing drops them', async () => {
  await holding(async (items) => {
    const a = await open();
    a.srv.text('last words');
    a.srv.sock.end();
    await tick();
    assert.equal(items.length, 1);
    proxy.decide(items[0].id, { action: 'forward' });
    await a.client.closed;
    assert.deepEqual(await a.client.list(), ['last words']);

    const b = await open();
    b.srv.text('too late');
    await tick();
    b.client.sock.destroy();
    await tick();
    assert.equal(proxy.queue.size, 0);
    assert.equal(b.entry.messages[0].state, 'dropped');
  });
});

test('own messages fit between fragments', async () => {
  const { client, srv, entry } = await open();
  client.raw(client.frame(1, Buffer.from('one '), { fin: false }));
  await tick(50);
  proxy.sendMessage(entry.id, { dir: 'out', text: 'added ş' });
  client.raw(client.frame(0, Buffer.from('message')));
  proxy.sendMessage(entry.id, { dir: 'in', text: '01 ff', binary: true });
  await tick();
  assert.deepEqual(await srv.list(), ['one message', 'added ş']);
  assert.equal(client.messages[0][0], 2);
  assert.deepEqual(entry.messages.map((m) => m.state).sort(), ['', 'added', 'added']);
  const d = proxy.message(entry.id, entry.messages.find((m) => m.type === 'binary').n);
  assert.deepEqual([d.text, d.binary, d.dir], ['01 ff', true, 'in']);
  client.sock.destroy();
  await tick();
  assert.throws(() => proxy.sendMessage(entry.id, { dir: 'out', text: 'x' }), /closed/);
});

test('the kill switch closes sockets at once, held messages included', async () => {
  await holding(async (items) => {
    const { client, srv, entry } = await open();
    client.text('held');
    await tick();
    assert.equal(items.length, 1);
    settings.kill = true;
    try {
      const t0 = Date.now();
      const done = proxy.applyKill();
      assert.equal(proxy.sockets.size === 0 || [...proxy.sockets.values()].every((c) => c.client.destroyed && c.server.destroyed), true);
      await Promise.all([done, client.closed, srv.closed]);
      assert.ok(Date.now() - t0 < 500);
      assert.deepEqual(srv.messages, []);
      assert.equal(proxy.queue.size, 0);
      await tick();
      assert.equal(entry.error, 'KILL SWITCH');
    } finally { settings.kill = false; }
  });
});

test('message rows and history size stay limited', async () => {
  const { client, entry } = await open();
  const chunk = Buffer.concat(Array.from({ length: 6000 }, (_, i) => client.frame(1, Buffer.from(`m${i}`))));
  client.sock.write(chunk);
  await tick(500);
  assert.equal(entry.messages.length, 5000);
  assert.equal(proxy.messages(entry.id).lost, 1000);
  assert.equal(entry.messageBytes, entry.messages.reduce((n, m) => n + m.data.length, 0));
  client.sock.destroy();
});

test('extension header and hex', () => {
  assert.deepEqual(readExtensions([['Sec-WebSocket-Extensions', 'x-foo, permessage-deflate; server_no_context_takeover; client_max_window_bits=12']]), { deflate: true, keepOut: true, keepIn: false });
  assert.deepEqual(readExtensions([]), { deflate: false, keepOut: false, keepIn: false });
  const b = crypto.randomBytes(40);
  assert.ok(fromHex(toHex(b)).equals(b));
});
