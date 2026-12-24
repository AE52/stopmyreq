// Runs the proxy in process against a local server. No system proxy, no CA, no browser.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InterceptProxy } = require('../proxy');

let origin, originPort, proxy, settings;
const seen = [];

test.before(async () => {
  origin = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url === '/big') { res.end(Buffer.alloc(3 * 1024 * 1024, 97)); return; }
      res.setHeader('content-type', 'text/plain');
      res.end(`hello ${req.url}`);
    });
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  originPort = origin.address().port;

  settings = { chromeOnly: false, capture: true, intercept: false, interceptResponses: false, kill: false,
    mitm: false, scope: '', exclude: '', historyLimit: 100 };
  proxy = new InterceptProxy({ ca: {}, settings });
  await proxy.start(0);
});

test.after(() => { proxy.stop(); origin.close(); });

// http.request through the proxy with an absolute URL
function viaProxy(target, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.server.address().port, method,
      path: `http://127.0.0.1:${originPort}${target}`, headers: { host: `127.0.0.1:${originPort}`, connection: 'close' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const tick = (ms = 200) => new Promise((r) => setTimeout(r, ms));

test('forwards and records', async () => {
  const r = await viaProxy('/a?x=1');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'hello /a?x=1');
  await tick();
  const e = [...proxy.history.values()].pop();
  assert.equal(e.status, 200);
  assert.equal(e.method, 'GET');
  assert.ok(e.done);
});

// Raw request to the proxy for a server given by port, resolves with everything that came back
function rawVia(port, text, onData) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxy.server.address().port, '127.0.0.1', () => s.write(text));
    let buf = '';
    s.on('data', (d) => { buf += d.toString('latin1'); onData?.(buf, s); });
    s.on('close', () => resolve(buf));
    s.on('error', reject);
  });
}

async function withServer(handler, fn) {
  const srv = handler instanceof http.Server || handler instanceof net.Server ? handler : http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.closeAllConnections?.(); srv.close(); }
}

test('uploads are streamed while they arrive', async () => {
  // The server answers each chunk, the client sends the next one only after that
  await withServer((req, res) => {
    assert.equal(req.headers['transfer-encoding'], 'chunked');
    req.on('data', (c) => res.write(`got ${c};`));
    req.on('end', () => res.end('bye'));
  }, async (port) => {
    let step = 0;
    const reply = await rawVia(port, `POST http://127.0.0.1:${port}/s HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n`, (buf, s) => {
      if (step === 0 && buf.includes('got a;')) { step = 1; s.write('1\r\nb\r\n'); }
      if (step === 1 && buf.includes('got b;')) { step = 2; s.write('0\r\n\r\n'); }
    });
    assert.match(reply, /bye/);
    await tick();
    const e = [...proxy.history.values()].pop();
    assert.equal(e.reqBody.toString(), 'ab');
    assert.ok(e.done);
  });
});

test('an early answer to a big upload gets through', async () => {
  await withServer((req, res) => { res.writeHead(413, { connection: 'close' }); res.end('too big'); req.resume(); }, async (port) => {
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${port}/up`,
        headers: { host: `127.0.0.1:${port}`, 'content-length': 1e6 } }, (res) => { resolve(res.statusCode); res.resume(); req.end(Buffer.alloc(1e6 - 10)); });
      req.on('error', reject);
      req.write('0123456789');
    });
    assert.equal(r, 413);
  });
});

test('a request the client gives up on is cancelled at the server too', async () => {
  for (const early of [false, true]) {
    let gone;
    const closed = new Promise((r) => { gone = r; });
    await withServer((req, res) => { res.on('close', gone); if (early) res.write('part'); }, async (port) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${port}/slow`, headers: { host: `127.0.0.1:${port}` } });
      req.on('error', () => {});
      if (early) req.on('response', (r) => r.on('data', () => req.destroy())); else setTimeout(() => req.destroy(), 60);
      req.end();
      await closed;
      await tick();
      const e = [...proxy.history.values()].pop();
      assert.ok(e.done);
      assert.equal(e.error, 'Closed by the browser');
      assert.equal(e.resBody?.toString() || '', early ? 'part' : '');
    });
  }
});

test('a request on a stale keep-alive connection is sent again', async () => {
  let hits = 0;
  const srv = net.createServer((s) => {
    let n = 0;
    s.on('error', () => {});
    s.on('data', () => {
      hits++;
      if (n++) return s.resetAndDestroy();
      s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    });
  });
  await withServer(srv, async (port) => {
    const get = () => rawVia(port, `GET http://127.0.0.1:${port}/k HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    assert.match(await get(), /200 OK/);
    await tick(50);
    assert.match(await get(), /200 OK/);
    assert.equal(hits, 3);
  });
});

test('IPv6 addresses work for requests and tunnels', async (t) => {
  const srv = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end(`six ${req.headers.host}`); });
  const ok = await new Promise((r) => { srv.once('error', () => r(false)); srv.listen(0, '::1', () => r(true)); });
  if (!ok) return t.skip('no IPv6 here');
  const at = `[::1]:${srv.address().port}`;
  try {
    assert.match(await rawVia(0, `GET http://${at}/ HTTP/1.1\r\nHost: ${at}\r\nConnection: close\r\n\r\n`), new RegExp(`six \\[::1\\]`));
    const tunnel = await rawVia(0, `CONNECT ${at} HTTP/1.1\r\nHost: ${at}\r\n\r\nGET / HTTP/1.1\r\nHost: ${at}\r\n\r\n`);
    assert.match(tunnel, /^HTTP\/1.1 200 Connection Established[^]*six/);
  } finally { srv.close(); }
});

test('HTTPS is decrypted for names and IP addresses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-ca-'));
  const { CertAuthority } = require('../ca');
  const ca = new CertAuthority(dir);
  const old = proxy.ca;
  proxy.ca = ca;
  proxy.caTrusted = settings.mitm = true;
  // Sends the first bytes of TLS in two parts, like a browser with a big hello message
  const relay = net.createServer((c) => {
    const up = net.connect(proxy.port, '127.0.0.1');
    let n = 0;
    c.on('data', (d) => {
      if (n++ !== 1) return up.write(d);
      up.write(d.subarray(0, 60));
      c.pause();
      setTimeout(() => { up.write(d.subarray(60)); c.resume(); }, 40);
    });
    up.pipe(c);
    for (const s of [c, up]) s.on('error', () => {});
    c.on('close', () => up.destroy());
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  try {
    for (const port of [proxy.port, relay.address().port]) {
      for (const [host, name] of [['localhost', 'DNS:localhost'], ['127.0.0.1', 'IP Address:127.0.0.1']]) {
        const sock = await new Promise((resolve) => {
          const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${host}:1 HTTP/1.1\r\nHost: ${host}:1\r\n\r\n`));
          s.once('data', () => resolve(s));
        });
        const [cert, reply] = await new Promise((resolve, reject) => {
          const s = tls.connect({ socket: sock, host, servername: host === 'localhost' ? host : '', ca: fs.readFileSync(ca.certPath) },
            () => s.write(`GET /tls HTTP/1.1\r\nHost: ${host}:1\r\nConnection: close\r\n\r\n`));
          s.on('error', reject);
          s.on('data', (d) => { resolve([s.getPeerCertificate(), String(d)]); s.destroy(); });
        });
        assert.equal(cert.subjectaltname, name);
        assert.match(reply, /^HTTP\/1.1 502/); // nothing listens on port 1
        await tick();
        assert.equal([...proxy.history.values()].pop().url, `https://${host}:1/tls`);
      }
    }
  } finally { relay.close(); proxy.ca = old; proxy.caTrusted = settings.mitm = false; fs.rmSync(dir, { recursive: true }); }
});

test('a slow client still gets the end of a tunnel', async () => {
  const size = 2e6;
  await withServer(net.createServer((s) => { s.on('error', () => {}); s.end(Buffer.alloc(size, 97)); }), async (port) => {
    const got = await new Promise((resolve) => {
      const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`));
      let n = 0;
      s.on('data', (d) => { n += d.length; s.pause(); setTimeout(() => s.resume(), 20); });
      s.on('close', () => resolve(n));
      s.on('error', () => resolve(n));
    });
    assert.ok(got > size, `${got} of ${size} bytes`);
  });
});

test('kill switch blocks requests and tunnels', async () => {
  settings.kill = true;
  try {
    const r = await viaProxy('/blocked');
    assert.equal(r.status, 503);
    assert.ok(!seen.some((s) => s.url === '/blocked'));

    const reply = await new Promise((resolve) => {
      const s = net.connect(proxy.server.address().port, '127.0.0.1', () => s.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'));
      let buf = '';
      s.on('data', (d) => { buf += d; });
      s.on('close', () => resolve(buf));
    });
    assert.match(reply, /^HTTP\/1.1 503/);
  } finally { settings.kill = false; }
});

test('intercept can edit a request before it is sent', async () => {
  settings.intercept = true;
  proxy.once('queue-add', (item) => {
    assert.equal(item.stage, 'request');
    const edited = item.raw.replace('/orig', '/edited').replace(/\n\n$/, '\nX-Test: 1\n\n');
    proxy.decide(item.id, { action: 'forward', raw: edited });
  });
  try {
    const r = await viaProxy('/orig');
    assert.equal(r.body, 'hello /edited');
    const s = seen.find((x) => x.url === '/edited');
    assert.equal(s.headers['x-test'], '1');
    await tick();
    assert.ok([...proxy.history.values()].pop().edited);
  } finally { settings.intercept = false; }
});

test('an edited header that is not allowed gives an error, not a hanging request', async () => {
  settings.intercept = true;
  settings.interceptResponses = true;
  const edit = (from, to) => proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'forward', raw: item.raw.replace(from, to) }));
  try {
    edit(/\n\n$/, '\nX-Test: ş\n\n');
    const r = await viaProxy('/badheader');
    assert.equal(r.status, 400);
    assert.match(r.body, /could not send the request/);
    await tick();
    assert.ok([...proxy.history.values()].pop().done);

    settings.interceptResponses = true;
    let n = 0;
    const onAdd = (item) => proxy.decide(item.id, { action: 'forward', raw: n++ ? item.raw.replace('\n\n', '\nX-Test: ş\n\n') : undefined });
    proxy.on('queue-add', onAdd);
    const r2 = await viaProxy('/badresponse');
    proxy.off('queue-add', onAdd);
    assert.equal(r2.status, 502);
    assert.match(r2.body, /could not send the edited response/);
  } finally { settings.intercept = false; settings.interceptResponses = false; }
});

test('header names that differ only in case are all sent', async () => {
  settings.intercept = true;
  proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'forward', raw: item.raw.replace(/\n\n$/, '\nX-Two: 1\nx-two: 2\n\n') }));
  try {
    await viaProxy('/twice');
    assert.equal(seen.find((s) => s.url === '/twice').headers['x-two'], '1, 2');
  } finally { settings.intercept = false; }
});

test('a held HEAD response keeps its length', async () => {
  settings.intercept = true;
  settings.interceptResponses = true;
  const onAdd = (item) => proxy.decide(item.id, { action: 'forward' });
  proxy.on('queue-add', onAdd);
  try {
    await withServer((req, res) => { res.setHeader('content-length', '1234'); res.end(); }, async (port) => {
      const reply = await rawVia(port, `HEAD http://127.0.0.1:${port}/h HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      assert.match(reply, /content-length: 1234/i);
    });
  } finally { proxy.off('queue-add', onAdd); settings.intercept = false; settings.interceptResponses = false; }
});

test('a multipart upload keeps its line endings when it is held', async () => {
  settings.intercept = true;
  const body = '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\none\r\n--x--\r\n';
  const editor = (text) => text.replace(/\r\n/g, '\n');
  try {
    proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'forward', raw: editor(item.raw) }));
    await viaProxy('/crlf1', { method: 'POST', body });
    assert.equal(seen.find((s) => s.url === '/crlf1').body, body);
    proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'forward', raw: editor(item.raw).replace('one', 'two') }));
    await viaProxy('/crlf2', { method: 'POST', body });
    assert.equal(seen.find((s) => s.url === '/crlf2').body, body.replace('one', 'two'));

    // A packed body stays packed when only the headers change
    const zlib = require('zlib');
    for (const [from, to, enc] of [['/gz', '/gz1', 'gzip'], ['packed', 'plain', undefined]]) {
      proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'forward', raw: item.raw.replace(from, to) }));
      let got;
      await withServer((req, res) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { got = [req.headers['content-encoding'], Buffer.concat(c)]; res.end(); }); }, async (port) => {
        await new Promise((resolve) => { http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${port}/gz`, headers: { host: `127.0.0.1:${port}`, 'content-encoding': 'gzip' } }, (res) => { res.resume(); res.on('end', resolve); }).end(zlib.gzipSync('packed')); });
      });
      assert.equal(got[0], enc);
      assert.equal((enc ? zlib.gunzipSync(got[1]) : got[1]).toString(), enc ? 'packed' : 'plain');
    }
  } finally { settings.intercept = false; }
});

test('dropped requests never reach the server', async () => {
  settings.intercept = true;
  proxy.once('queue-add', (item) => proxy.decide(item.id, { action: 'drop' }));
  try {
    await assert.rejects(viaProxy('/dropme'));
    assert.ok(!seen.some((s) => s.url === '/dropme'));
  } finally { settings.intercept = false; }
});

test('large bodies are stored truncated', async () => {
  const r = await viaProxy('/big', { method: 'POST', body: Buffer.alloc(3 * 1024 * 1024, 98) });
  assert.equal(r.body.length, 3 * 1024 * 1024);
  assert.equal(seen.find((s) => s.url === '/big').body.length, 3 * 1024 * 1024);
  await tick();
  const e = [...proxy.history.values()].pop();
  assert.equal(e.size, 3 * 1024 * 1024);
  assert.ok(e.reqTruncated && e.resTruncated);
  assert.equal(e.reqBody.length, 2 * 1024 * 1024);
  assert.equal(proxy.histBytes, [...proxy.history.values()].reduce((n, x) => n + [x.reqBody, x.resBody, x.origReq?.body === x.reqBody ? null : x.origReq?.body, x.origRes?.body].reduce((m, b) => m + (b?.length || 0), 0), 0));
});

test('history limit drops the oldest entries', async () => {
  settings.historyLimit = 3;
  try {
    for (let i = 0; i < 5; i++) await viaProxy(`/n${i}`);
    await tick();
    assert.equal(proxy.history.size, 3);
    assert.deepEqual([...proxy.history.values()].map((e) => new URL(e.url).pathname), ['/n2', '/n3', '/n4']);
  } finally { settings.historyLimit = 100; }
});

test('only the selected browsers are targets', async () => {
  settings.chromeOnly = true;
  settings.browsers = ['edge'];
  try {
    const t = (proc) => { proxy.portProc.set(1, Promise.resolve(proc)); return proxy.isTarget(1).then((r) => r.target); };
    assert.equal(await t({ name: 'Google Chrome', browser: 'chrome' }), false);
    assert.equal(await t({ name: 'Microsoft Edge', browser: 'edge' }), true);
    assert.equal(await t({ name: 'Slack', browser: null }), false);
    assert.equal(await t(null), true); // unknown process: play safe
  } finally { settings.chromeOnly = false; delete settings.browsers; proxy.portProc.delete(1); }
});

test('intercept and recording can be limited to scope', async () => {
  const last = () => [...proxy.history.values()].pop()?.url || '';
  settings.scopeRules = [{ host: `127.0.0.1:${originPort}`, path: '/in' }];
  settings.captureInScope = settings.interceptInScope = settings.intercept = true;
  const held = [];
  const onAdd = (item) => { held.push(new URL(item.url).pathname); proxy.decide(item.id, { action: 'forward' }); };
  proxy.on('queue-add', onAdd);
  try {
    await viaProxy('/in/a');
    await viaProxy('/out');
    assert.deepEqual(held, ['/in/a']);
    assert.match(last(), /\/in\/a$/);
    assert.equal(proxy.histSummary([...proxy.history.values()].pop()).inScope, true);
    settings.scopeRules = [];
    assert.equal(proxy.histSummary([...proxy.history.values()].pop()).inScope, false);
  } finally { proxy.off('queue-add', onAdd); Object.assign(settings, { scopeRules: [], captureInScope: false, interceptInScope: false, intercept: false }); }
});

test('match and replace changes traffic and keeps the original', async () => {
  const rule = (where, find, replace) => ({ enabled: true, where, find, replace, inScope: true });
  settings.scopeRules = [{ host: '127.0.0.1' }];
  settings.replaceRules = [rule('req-url', '/from', '/to'), rule('req-header', '', 'X-Rule: on'), rule('req-body', 'cat', 'horse'),
    rule('res-status', '200', '201'), rule('res-header', 'text/plain', 'text/html'), rule('res-body', 'hello', 'goodbye')];
  try {
    const r = await viaProxy('/from', { method: 'POST', body: `cat${' '.repeat(100 * 1024)}` });
    assert.equal(r.status, 201);
    assert.equal(r.body, 'goodbye /to');
    const s = seen.find((x) => x.url === '/to');
    assert.equal(s.headers['x-rule'], 'on');
    assert.ok(s.body.startsWith('horse  '));
    await tick();
    const e = [...proxy.history.values()].pop();
    const d = proxy.detail(e.id);
    assert.match(d.request, /^POST \/to [^]*X-Rule: on[^]*horse/);
    assert.match(d.originalRequest, /^POST \/from [^]*cat/);
    assert.match(d.response, /^HTTP\/1.1 201 Created[^]*text\/html[^]*goodbye/);
    const length = (text) => text.match(/^content-length: (\d+)$/im)?.[1];
    assert.equal(length(d.response), String('goodbye /to'.length));
    assert.equal(length(d.originalResponse), String('hello /to'.length));
    assert.match(d.originalResponse, /^HTTP\/1.1 200 OK[^]*text\/plain[^]*hello/);
    assert.equal(d.changes.length, 6);
    assert.ok(proxy.histSummary(e).edited);

    settings.scopeRules = [];
    assert.equal((await viaProxy('/from')).body, 'hello /from');
  } finally { settings.replaceRules = settings.scopeRules = []; }
});

test('bodies too big for a replace rule still pass in full', async () => {
  settings.replaceRules = [{ where: 'res-body', find: 'a', replace: 'b' }, { where: 'req-body', find: 'a', replace: 'b' }];
  const size = 25 * 1024 * 1024;
  try {
    await withServer((req, res) => { let n = 0; req.on('data', (c) => { n += c.length; }); req.on('end', () => { res.setHeader('x-got', n); res.end(Buffer.alloc(size, 97)); }); }, async (port) => {
      const r = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${port}/`, headers: { host: 'x', 'content-length': size } }, (res) => {
          let n = 0; let first;
          res.on('data', (c) => { first ??= c[0]; n += c.length; });
          res.on('end', () => resolve({ got: res.headers['x-got'], n, first }));
        });
        req.on('error', reject);
        req.end(Buffer.alloc(size, 97));
      });
      assert.deepEqual(r, { got: String(size), n: size, first: 97 });
    });
  } finally { settings.replaceRules = []; }
});

test('an event stream is not held back by a body rule', async () => {
  settings.replaceRules = [{ where: 'res-body', find: 'a', replace: 'b' }];
  try {
    await withServer((req, res) => { res.setHeader('content-type', 'text/event-stream'); res.write('data: a\n\n'); }, async (port) => {
      const reply = await rawVia(port, `GET http://127.0.0.1:${port}/ HTTP/1.1\r\nHost: x\r\n\r\n`, (buf, s) => { if (buf.includes('data: a')) s.destroy(); });
      assert.match(reply, /data: a/);
    });
  } finally { settings.replaceRules = []; }
});
