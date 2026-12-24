// Scripts: what they can change, limits, and how they work with the proxy, findings and project files.
// The process itself is tested in script-window.test.js, here a stand-in runs the same worker code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { InterceptProxy } = require('../proxy');
const { trafficCommands } = require('../traffic');
const { McpServer, newToken } = require('../mcp');
const { Tools } = require('../tools');
const { cleanScripts, ScriptHost } = require('../scripts');
const { fakeRunner } = require('./fake-runner');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-scripts-'));
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });
const TIMES = { call: 150, wait: 400, load: 300, start: 500, retry: 200 };
let web; let host; let hits; let n = 0;
const apps = [];

test.before(async () => {
  hits = [];
  web = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url.startsWith('/gzip')) { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); return res.end(zlib.gzipSync('packed text')); }
      if (req.url.startsWith('/binary')) { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from([0x89, 0x50, 0xff, 0xfe])); }
      if (req.url.startsWith('/big')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('x'.repeat(1500000)); }
      if (req.url.startsWith('/live')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return setTimeout(() => res.end('data: 2\n\n'), 400); }
      res.writeHead(200, { 'content-type': 'text/html', 'x-server': 'demo' });
      return res.end('<p>hello');
    });
  });
  await new Promise((r) => { web.listen(0, '127.0.0.1', r); });
  host = `127.0.0.1:${web.address().port}`;
});
test.after(() => { web.close(); fs.rmSync(dir, { recursive: true, force: true }); });
test.beforeEach(() => { hits.length = 0; });
test.afterEach(() => { for (const a of apps.splice(0)) { a.tools.close(); a.proxy.stop(); } });

const script = (code, more = {}) => ({ id: `s${++n}`, name: `S${n}`, code, enabled: true, inScope: true, ...more });

async function makeApp(scripts, { runner = {}, ...more } = {}) {
  const a = { ...fakeRunner(runner) };
  a.settings = { capture: true, chromeOnly: false, mitm: false, intercept: false, exclude: '', scope: '', historyLimit: 1000, kill: false, replaceRules: [], scopeRules: [{ host }],
    scripts: cleanScripts(scripts), ...more };
  a.proxy = new InterceptProxy({ ca: {}, settings: a.settings });
  const own = path.join(dir, `app${++n}`);
  fs.mkdirSync(own);
  a.setSettings = async (p) => { Object.assign(a.settings, p); };
  a.tools = new Tools({ dir: own, proxy: a.proxy, settings: a.settings, setSettings: a.setSettings, createRunner: a.createRunner });
  Object.assign(a.tools.scripts.host.times, TIMES);
  await a.proxy.start(0);
  a.call = (cmd, extra) => a.tools.handle({ cmd, ...extra });
  a.log = () => a.call('scriptsState').log.map((l) => `${l.level}: ${l.text}`);
  a.entry = () => [...a.proxy.history.values()].at(-1);
  a.get = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: a.proxy.port, method, path: `http://${host}${p}`, headers: { host, connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      const at = Date.now();
      let first;
      res.on('data', (c) => { first ??= Date.now() - at; chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, text: res.statusMessage, headers: res.headers, body: Buffer.concat(chunks), first }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  apps.push(a);
  return a;
}

test('a request script changes method, URL, headers and body, history keeps the original', async () => {
  const a = await makeApp([script(`
    function onRequest(req) {
      if (req.header('X-Old') !== 'yes') return;
      req.method = 'PUT';
      req.url = req.url.replace('/a', '/b');
      req.setHeader('x-new', 'one');
      req.removeHeader('x-old');
      req.body = JSON.stringify({ ...JSON.parse(req.body), role: 'admin' });
      log('changed', { ok: true });
    }`)]);
  await a.get('/a?x=1', { method: 'POST', headers: { 'X-Old': 'yes', 'content-type': 'application/json' }, body: '{"id":1}' });
  const h = hits[0];
  assert.deepEqual([h.method, h.url, h.headers['x-new'], h.headers['x-old'], h.body], ['PUT', '/b?x=1', 'one', undefined, '{"id":1,"role":"admin"}']);
  assert.equal(h.headers['content-length'], String(h.body.length));
  const e = a.entry();
  assert.equal(e.url, `http://${host}/b?x=1`);
  assert.deepEqual([e.origReq.method, e.origReq.url, e.origReq.body.toString()], ['POST', `http://${host}/a?x=1`, '{"id":1}']);
  assert.match(e.changes[0].name, /^Script S/);
  assert.deepEqual(a.log(), ['log: changed {"ok":true}']);
  assert.deepEqual([a.call('scriptsState').items[0].state, a.call('scriptsState').items[0].changes], ['ready', 1]);
});

test('a response script changes status, headers and packed bodies, and sees the request', async () => {
  const a = await makeApp([script(`
    async function onResponse(res, req) {
      res.status = 418;
      res.setHeader('X-Path', new Error(req.url.split('/').pop()).message);
      res.body = res.body.toUpperCase();
    }`)]);
  const r = await a.get('/gzip');
  assert.deepEqual([r.status, r.text, r.headers['x-path'], r.headers['content-encoding'], r.headers['content-length'], r.body.toString()], [418, "I'm a Teapot", 'gzip', undefined, '11', 'PACKED TEXT']);
  assert.equal(a.entry().origRes.status, 200);
});

test('drop ends the request before or after the server has seen it', async () => {
  const a = await makeApp([script("function onRequest(r) { if (r.url.includes('/no')) r.drop(); }\nfunction onResponse(r, q) { if (q.url.includes('/late')) r.drop(); }")]);
  await assert.rejects(a.get('/no'));
  assert.equal(hits.length, 0);
  assert.match(a.entry().error, /^Dropped by Script S/);
  await assert.rejects(a.get('/late'));
  assert.equal(hits.length, 1);
  assert.match(a.entry().error, /^Dropped by Script S/);
  assert.equal((await a.get('/yes')).status, 200);
});

test('scripts run in order, after the rules, and one with a mistake does not stop the others', async () => {
  const a = await makeApp([
    script("const onRequest = (r) => r.addHeader('x-seen', r.header('x-rule') + '1');"),
    script("function onRequest(r) {\n  r.setHeader('x-half', 'done');\n  missing();\n}"),
    script("function onRequest(r) { r.setHeader('x-seen', r.header('x-seen') + '3'); }"),
  ], { replaceRules: [{ enabled: true, where: 'req-header', replace: 'x-rule: R' }] });
  await a.get('/a');
  assert.deepEqual([hits[0].headers['x-seen'], hits[0].headers['x-half']], ['R13', undefined]);
  assert.deepEqual(a.log(), ['error: Line 3: ReferenceError: missing is not defined']);
  assert.match(a.entry().changes.find((c) => c.error).error, /missing/);
  const [first, , third] = a.call('scriptsState').items;
  await a.call('scriptMove', { id: third.id, by: -1 });
  await a.call('scriptMove', { id: third.id, by: -1 });
  assert.deepEqual(a.call('scriptsState').items.map((s) => s.id).indexOf(third.id), 0);
  await a.get('/b');
  assert.equal(hits[1].headers['x-seen'], 'null3, R1');
  assert.ok(first);
});

test('off by default and only in scope by default', async () => {
  const code = "function onRequest(r) { r.setHeader('x-s', '1'); }";
  const a = await makeApp([]);
  const id = await a.call('scriptSave', { name: 'New', code, enabled: true });
  assert.deepEqual([a.settings.scripts[0].enabled, a.settings.scripts[0].inScope], [false, true]);
  await a.get('/a');
  assert.equal(a.made.length, 0, 'no process while nothing is on');
  a.settings.scopeRules = [{ host: 'other.example' }];
  await a.call('scriptEnable', { id, on: true });
  await a.get('/a');
  a.settings.scopeRules = [];
  await a.get('/a');
  a.settings.scopeRules = [{ host }];
  await a.get('/a');
  assert.deepEqual(hits.map((h) => h.headers['x-s']), [undefined, undefined, undefined, '1']);
  await a.call('scriptSave', { ...a.settings.scripts[0], inScope: false });
  assert.equal(a.settings.scripts[0].enabled, true);
  a.settings.scopeRules = [];
  await a.get('/a');
  assert.equal(hits[4].headers['x-s'], '1');
  // The last one is turned off: the process ends
  await a.call('scriptEnable', { id, on: false });
  assert.ok(a.made.every((b) => !b.alive()));
});

test('a changed URL can not leave the scope', async () => {
  let outside = 0;
  const other = http.createServer((_q, r) => { outside++; r.end('other'); });
  await new Promise((r) => { other.listen(0, '127.0.0.1', r); });
  const to = `http://127.0.0.1:${other.address().port}/x`;
  const a = await makeApp([script(`function onRequest(r) { r.url = '${to}'; }`)]);
  assert.equal((await a.get('/a')).body.toString(), '<p>hello');
  assert.deepEqual([outside, hits.length], [0, 1]);
  assert.match(a.log()[0], /not in scope/);
  await a.call('scriptSave', { ...a.settings.scripts[0], inScope: false });
  assert.equal((await a.get('/a')).body.toString(), 'other');
  other.close();
});

test('wrong results are refused and the message stays as it was', async () => {
  const bad = ["r.headers = 'x'", "r.headers.push(['a b', '1'])", "r.setHeader('x', 'a\\nb')", "r.setHeader('Content-Length', '3')", "r.setHeader('transfer-encoding', 'chunked')", "r.url = 'file:///etc/passwd'",
    "r.url = 'x'", "r.method = 'A B'", "r.method = 'CONNECT'", 'r.body = { a: 1 }', "r.body = 'x'.repeat(5e6)", 'r.headers = Array(501).fill(["a", "b"])', 'r.headers.push(["a", {}])', 'r.url = r', 'r.body = 10n', "throw null"];
  const a = await makeApp([script('function onRequest() {}')]);
  for (const b of bad) {
    await a.call('scriptSave', { ...a.settings.scripts[0], code: `function onRequest(r) { r.setHeader('x-half', '1'); ${b}; }` });
    const before = a.log().length;
    assert.equal((await a.get('/a', { method: 'POST', body: 'hi' })).status, 200, b);
    const h = hits.at(-1);
    assert.deepEqual([h.method, h.url, h.body, h.headers['x-half']], ['POST', '/a', 'hi', undefined], b);
    assert.equal(a.log().length, before + 1, b);
    assert.match(a.log().at(-1), /^error/, b);
  }
  for (const b of ['r.status = 101', "r.status = '200'", "r.statusText = 'a\\r\\nX: 1'"]) {
    await a.call('scriptSave', { ...a.settings.scripts[0], code: `function onResponse(r) { ${b}; }` });
    const r = await a.get('/a');
    assert.deepEqual([r.status, r.text, r.body.toString()], [200, 'OK', '<p>hello'], b);
    assert.match(a.log().at(-1), /^error/, b);
  }
});

test('an endless loop is stopped, traffic goes on unchanged, and the script is switched off after a few', async () => {
  const a = await makeApp([script("function onRequest(r) { r.setHeader('x-s', '1'); }"), script('function onRequest(r) { if (r.url.includes("loop")) for (;;) {} }')]);
  await a.get('/ok');
  const [first] = a.made;
  const t = Date.now();
  const all = await Promise.all([a.get('/loop1'), a.get('/loop2')]);
  assert.ok(Date.now() - t < 1500);
  assert.deepEqual(all.map((r) => r.status), [200, 200]);
  assert.ok(!first.alive(), 'its process is ended');
  assert.deepEqual(hits.map((h) => h.headers['x-s']), ['1', '1', '1'], 'the other script still works');
  assert.match(a.log()[0], /Took longer than 150 ms/);
  assert.match(a.entry().changes.find((c) => c.error).error, /Took longer/);
  assert.equal(a.call('scriptsState').items[1].state, 'ready');
  await a.get('/loop3');
  assert.deepEqual([a.call('scriptsState').items[1].state, a.call('scriptsState').items[0].state], ['stopped', 'ready']);
  const made = a.made.length;
  await a.get('/loop4');
  assert.ok(a.made.length <= made + 1);
  assert.equal(hits.at(-1).headers['x-s'], '1');
  // Off and on again gives it another chance
  const { id } = a.settings.scripts[1];
  await a.call('scriptEnable', { id, on: false });
  await a.call('scriptEnable', { id, on: true });
  await a.get('/ok');
  assert.equal(a.call('scriptsState').items[1].state, 'ready');
});

test('a loop outside the functions, a promise without an end, a crash and a process that does not start', async () => {
  const a = await makeApp([script('for (;;) {}\nfunction onRequest() {}')]);
  assert.equal((await a.get('/a')).status, 200);
  assert.equal(a.call('scriptsState').items[0].state, 'stopped');

  const b = await makeApp([script('function onRequest() { return new Promise(() => {}); }')]);
  assert.equal((await b.get('/a')).status, 200);
  assert.match(b.log()[0], /Took longer/);

  const c = await makeApp([script("function onRequest(r) { r.setHeader('x-s', '1'); }")], { runner: { crash: (_id, text) => text.includes('/crash') } });
  assert.equal((await c.get('/crash')).status, 200);
  assert.match(c.log()[0], /process ended/);
  await c.get('/fine');
  assert.equal(hits.at(-1).headers['x-s'], '1');

  const d = await makeApp([script('function onRequest() {}')], { runner: { readyMs: 5000 } });
  const t = Date.now();
  assert.equal((await d.get('/a')).status, 200);
  assert.equal((await d.get('/a')).status, 200);
  assert.ok(Date.now() - t < 1500);
  assert.ok(d.log().some((l) => /could not start/.test(l)));
});

test('off and on again while the process starts', async () => {
  const a = await makeApp([script("function onRequest(r) { r.setHeader('x-s', '1'); }")], { runner: { readyMs: 80 } });
  const { id } = a.settings.scripts[0];
  await a.call('scriptEnable', { id, on: false });
  await tick(20);
  await a.call('scriptEnable', { id, on: true });
  await a.get('/a');
  assert.equal(hits[0].headers['x-s'], '1');
  assert.deepEqual(a.log(), []);
});

test('a slow script delays a message only for a limited time', async () => {
  const h = new ScriptHost({ times: TIMES, createRunner: (gone) => ({ ready: Promise.resolve(), load: async () => '{"hooks":["onRequest"],"logs":[]}',
    call: async () => { await tick(80); return '{"value":{}}'; }, unload() {}, kill: gone }) });
  h.set([{ id: 'a', name: 'a', code: 'x' }]);
  const t = Date.now();
  const all = await Promise.allSettled(Array.from({ length: 30 }, () => h.run('a', 'onRequest', [{}])));
  assert.ok(Date.now() - t < 1500, `${Date.now() - t} ms`); // one after the other it would be 2400
  assert.ok(all[0].status === 'fulfilled' && all.slice(10).every((r) => /too busy/.test(r.reason?.message)));
  h.close();
});

test('bodies: big ones and streams pass without waiting, binary ones are not shown', async () => {
  const a = await makeApp([script("function onResponse(r) { log(r.bodyNote, r.body === null ? 'none' : r.body.length); r.setHeader('x-s', '1'); }")]);
  const big = await a.get('/big');
  assert.deepEqual([big.body.length, big.headers['x-s']], [1500000, '1']);
  const live = await a.get('/live');
  assert.equal(live.body.toString(), 'data: 1\n\ndata: 2\n\n');
  assert.ok(live.first < 200);
  assert.deepEqual([...(await a.get('/binary')).body], [0x89, 0x50, 0xff, 0xfe]);
  assert.deepEqual(a.log(), ['log: not available none', 'log: not available none', 'log: binary none']);
  // Uploads over the limit are streamed
  await a.call('scriptSave', { ...a.settings.scripts[0], code: "function onRequest(r) { log(r.bodyNote); r.setHeader('x-s', '1'); }" });
  await a.get('/up', { method: 'POST', body: 'y'.repeat(1300000) });
  assert.deepEqual([hits.at(-1).body.length, hits.at(-1).headers['x-s'], a.log().at(-1)], [1300000, '1', 'log: not available']);
});

test('the kill switch wins over a script that is still running', async () => {
  const a = await makeApp([script('function onRequest() { return new Promise(() => {}); }')]);
  const r = assert.rejects(a.get('/a'));
  await tick(60);
  a.settings.kill = true;
  await a.proxy.applyKill();
  await r;
  await tick(200);
  assert.equal(hits.length, 0);
  assert.equal(a.entry().error, 'KILL SWITCH');
  assert.equal(a.entry().done, true);
});

test('findings get notes and more findings, which are kept in projects', async () => {
  const a = await makeApp([script(`function onFinding(f) {
      f.note('Look at ' + f.host);
      f.note(f.title);
      f.add({ severity: 'high', title: 'From a script', evidence: f.url, extra: 1 });
      f.add({ severity: 'high', title: '' });
    }`), script("function onFinding(f) { f.add({ title: 'Again', severity: 'nonsense' }); }")]);
  await a.get('/a');
  await tick(600);
  const { items } = a.call('findings');
  const own = items.filter((f) => f.kind === 'script');
  assert.deepEqual(own.map((f) => [f.title, f.severity, f.host]).sort(), [['Again', 'info', host], ['From a script', 'high', host]]);
  const found = items.filter((f) => f.kind === 'passive');
  assert.ok(found.length);
  for (const f of found) assert.deepEqual(f.notes.map((x) => x.text), [`Look at ${host}`, f.title]);
  assert.ok(a.log().some((l) => /needs a title/.test(l)));
  const saved = JSON.parse(JSON.stringify(a.tools.sections.findings.get()));
  a.tools.findings.replace(saved.items);
  assert.deepEqual(a.call('findings').items.find((f) => f.id && f.kind === 'passive').notes.length, 2);
  assert.equal(a.call('findings').items.filter((f) => f.kind === 'script').length, 2);
});

test('scripts from a project file are always off and marked, own ones are kept but turned off', async () => {
  const wire = (a, file) => trafficCommands({ proxy: a.proxy, settings: () => a.settings, setSettings: a.setSettings, version: 't', pickSave: async () => file, pickOpen: async () => file,
    sections: a.tools.sections, beforeOpen: () => a.tools.projectOpening() });
  const file = path.join(dir, 'shared.smrproj');
  const evil = await makeApp([script("function onRequest(r) { r.setHeader('x-evil', '1'); }", { name: 'Shared', inScope: false }), script('// mine', { name: 'Mine', enabled: false })]);
  const get = evil.tools.sections.scripts.get;
  // Even a file that says it is on and safe
  evil.tools.sections.scripts.get = () => ({ items: get().items.map((s) => ({ ...s, id: 'mine', enabled: true, from: '' })), enabled: true });
  await wire(evil, file).projectSave({});

  const a = await makeApp([script('// mine', { id: 'mine', name: 'Mine', enabled: true }), script('// old', { name: 'Old', from: 'other.smrproj' })]);
  const p = wire(a, file);
  assert.equal((await p.projectOpen()).scripts, 2);
  assert.equal(a.settings.scripts[0].enabled, true, 'nothing changes before the yes');
  await p.projectApply();
  assert.deepEqual(a.settings.scripts.map((s) => [s.name, s.enabled, s.from]), [['Mine', false, ''], ['Shared', false, 'shared.smrproj']]);
  assert.notEqual(a.settings.scripts[1].id, 'mine');
  a.settings.scopeRules = [{ host }];
  await a.get('/a');
  assert.equal(hits[0].headers['x-evil'], undefined);
  // Changing it keeps the mark
  await a.call('scriptSave', { ...a.settings.scripts[1], code: '// changed', from: '' });
  assert.deepEqual([a.settings.scripts[1].from, a.settings.scripts[1].enabled], ['shared.smrproj', false]);
  // A project without scripts takes the ones of the last file away again
  await a.tools.sections.scripts.set(undefined, { file: 'x' });
  assert.deepEqual(a.settings.scripts.map((s) => s.name), ['Mine']);
  for (const data of [null, 5, 'x', { items: 'x' }, { items: [null, 5, { code: 7, name: {}, id: '<b>', enabled: 'true' }] }]) {
    await a.tools.sections.scripts.set(data, { file: 'odd' });
    assert.ok(a.settings.scripts.every((s) => !s.enabled && typeof s.code === 'string' && /^[\w-]+$/.test(s.id)));
  }
});

test('no MCP tool can see, make, change or turn on a script', async () => {
  const a = await makeApp([script('// SECRET-CODE', { id: 'one', enabled: false })]);
  a.entry() || await a.get('/a');
  const token = newToken();
  const { scripts, ...shown } = a.settings; // like status() in main.js
  assert.ok(scripts);
  const mcp = new McpServer({ proxy: a.proxy, tools: a.tools, version: '1', allowWrite: () => true, status: () => ({ settings: shown, queued: 0 }), setSettings: async (p) => a.setSettings(typeof p === 'function' ? p(a.settings) : p) });
  await mcp.start(0, token);
  const rpc = async (method, params) => (await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  const { tools } = (await rpc('tools/list', {})).result;
  assert.ok(tools.length > 10);
  const before = JSON.stringify(a.settings.scripts);
  const evil = { id: 'one', on: true, enabled: true, index: 0, code: 'x', script: { code: 'x', enabled: true }, scripts: [{ code: 'x', enabled: true }], patch: { scripts: [{ code: 'x', enabled: true }] }, name: 'x', where: 'req-header', replace: 'x-a: 1',
    text: 'SECRET-CODE', action: 'resume', request_ids: [1], raw: `GET /a HTTP/1.1\nHost: ${host}\n\n`, https: false };
  for (const t of tools) {
    assert.doesNotMatch(t.name, /script/);
    const r = await rpc('tools/call', { name: t.name, arguments: evil });
    assert.ok(!JSON.stringify(r).includes('SECRET-CODE'), t.name);
  }
  assert.equal(JSON.stringify(a.settings.scripts), before);
  mcp.stop();
});

test('the test runs a script on a recorded request and changes nothing', async () => {
  const a = await makeApp([]);
  await a.get('/a', { method: 'POST', body: 'q=1' });
  await tick(500);
  const id = a.entry().id;
  const sent = hits.length;
  const before = JSON.stringify([a.settings.scripts, a.call('findings').items]);
  const code = "function onRequest(r) { r.body += '&t=1'; log('hi'); }\nfunction onResponse(r) { r.status = 500; }\nfunction onFinding(f) { f.note('n'); f.add({ title: 'New' }); }";
  const r = await a.call('scriptTest', { script: { name: 'T', code }, request: id });
  assert.deepEqual([r.failed, r.hooks.length, r.log.filter((l) => l.text === 'hi').length], [false, 3, 1]);
  assert.match(r.sample.request.before, /q=1$/);
  assert.match(r.sample.request.after, /q=1&t=1$/);
  assert.match(r.sample.response.after, /^HTTP\/1.1 500 Internal Server Error\n[\s\S]*<p>hello$/);
  assert.ok(r.sample.notes.length && r.sample.added.length);
  assert.deepEqual([hits.length, JSON.stringify([a.settings.scripts, a.call('findings').items])], [sent, before]);
  assert.ok(a.made.every((b) => !b.alive()), 'its process is ended');

  const wrong = await a.call('scriptTest', { script: { code: 'function onRequest(r) {\n  r.x = ;\n}' }, request: id });
  assert.equal(wrong.failed, true);
  assert.match(wrong.log[0].text, /^Line 2: SyntaxError/);
  assert.match((await a.call('scriptTest', { script: { code: '1' }, request: id })).log[0].text, /no function named onRequest/);
  assert.equal((await a.call('scriptTest', { script: { code }, request: 99 })).sample, null);
  const drop = await a.call('scriptTest', { script: { code: 'function onRequest(r) { r.drop(); }' }, request: id });
  assert.equal(drop.sample.request.dropped, true);
});

test('limits for logs, results and the list', async () => {
  const a = await makeApp([script('function onRequest() { for (let i = 0; i < 100; i++) log("x".repeat(9999)); }')]);
  await a.get('/a');
  assert.equal(a.log().length, 20);
  assert.ok(a.log()[0].length < 2100);
  for (let i = 0; i < 30; i++) await a.get('/a');
  assert.equal(a.log().length, 500);
  a.call('scriptClearLog');
  assert.equal(a.log().length, 0);
  await assert.rejects(a.call('scriptSave', { code: 'x'.repeat(100001) }), /up to 100 KB/);
  for (let i = 0; i < 49; i++) await a.call('scriptSave', { code: '//' });
  await assert.rejects(a.call('scriptSave', { code: '//' }), /up to 50/);
});

test('answers that make no sense are not used', async () => {
  for (const text of ['null', '5', '{', '[]', '{"value":5}', '{"value":null}', '{"error":{}}', undefined]) {
    const h = new ScriptHost({ times: TIMES, createRunner: (gone) => ({ ready: Promise.resolve(), load: async () => '{"hooks":["onRequest"],"logs":[]}', call: async () => text, unload() {}, kill: gone }) });
    h.set([{ id: 'a', name: 'a', code: 'x' }]);
    const r = await h.run('a', 'onRequest', [{}]).catch((e) => e);
    assert.ok(r === null || r instanceof Error, String(text));
    h.close();
  }
});
