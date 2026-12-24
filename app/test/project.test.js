const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { InterceptProxy } = require('../proxy');
const { trafficCommands } = require('../traffic');
const { toHar } = require('../export');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-project-'));
test.after(() => fs.rmSync(dir, { recursive: true }));

// An app without a window: the file dialogs return this.file
function makeApp(more = {}) {
  const a = { file: path.join(dir, 'a.smrproj') };
  a.settings = { capture: true, historyLimit: 1000, scopeRules: [], replaceRules: [], ...more };
  a.proxy = new InterceptProxy({ ca: {}, settings: a.settings });
  a.cmd = trafficCommands({ proxy: a.proxy, settings: () => a.settings, setSettings: async (p) => { Object.assign(a.settings, p); },
    version: 'test', pickSave: async () => a.file, pickOpen: async () => a.file, sections: more.sections });
  a.list = () => [...a.proxy.history.values()];
  a.open = async (file) => { a.file = file; const info = await a.cmd.projectOpen(); return { info, ...await a.cmd.projectApply() }; };
  return a;
}

function fill(a) {
  a.proxy.addHistory({ method: 'POST', url: 'https://a.com/login', reqHeaders: [['Host', 'a.com'], ['Cookie', 'sid=ş']], reqBody: Buffer.from([0, 255, 10]),
    status: 200, statusText: 'OK', resHeaders: [['Content-Type', 'text/plain']], resBody: Buffer.from('new'), size: 3, ms: 12, note: 'the login', color: 'red', edited: true,
    origRes: { status: 500, statusText: 'No', headers: [['A', 'b']], body: Buffer.from('old') }, changes: [{ index: 0, name: 'r', count: 1 }] }, true);
  a.proxy.addHistory({ method: 'GET', url: 'https://a.com/slow' });
  const ws = a.proxy.addHistory({ method: 'GET', url: 'wss://a.com/ws', kind: 'ws', status: 101, resHeaders: [['Upgrade', 'websocket']], messages: [], messageBytes: 0, messageSeq: 0 }, true);
  a.proxy.addMessage(ws, 'out', { opcode: 1, data: Buffer.from('hi ş') }, '');
  a.proxy.addMessage(ws, 'in', { opcode: 2, data: Buffer.from([1, 2]) }, 'dropped');
}

test('everything comes back', async () => {
  const a = makeApp();
  fill(a);
  a.settings.scopeRules = [{ enabled: true, include: true, mode: 'simple', protocol: 'any', host: 'a.com', path: '' }];
  a.settings.replaceRules = [{ enabled: true, name: 'r', where: 'res-body', mode: 'text', ignoreCase: false, find: 'old', replace: 'new', inScope: false }];
  const saved = await a.cmd.projectSave({ ui: { repeater: { tabs: [{ raw: 'GET /' }] }, findings: [{ id: 1 }] } });
  assert.equal(saved.count, 3);
  if (process.platform !== 'win32') assert.equal(fs.statSync(a.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['a.smrproj'], 'no temporary file is left');

  const b = makeApp({ scopeRules: [{ host: 'other.com' }] });
  b.proxy.addHistory({ method: 'GET', url: 'https://old.com/' }, true);
  b.file = a.file;
  const info = await b.cmd.projectOpen();
  assert.deepEqual([info.count, info.scope, info.rules, info.current, info.left], [3, 1, 1, 1, 0]);
  assert.equal(b.list()[0].url, 'https://old.com/', 'nothing changes before the yes');
  const events = [];
  b.proxy.on('history-clear', () => events.push('clear')).on('history', (l) => events.push(l.length));
  const { ui } = await b.cmd.projectApply();
  assert.deepEqual(ui, { repeater: { tabs: [{ raw: 'GET /' }] }, findings: [{ id: 1 }] });
  assert.deepEqual(b.settings.scopeRules, a.settings.scopeRules);
  assert.deepEqual(b.settings.replaceRules, a.settings.replaceRules);
  for (const e of a.list()) assert.equal(b.proxy.detail(e.id).request, a.proxy.detail(e.id).request);
  const [x, slow, ws] = b.list();
  assert.deepEqual([x.note, x.color, x.ms, x.edited], ['the login', 'red', 12, true]);
  assert.ok(x.reqBody.equals(Buffer.from([0, 255, 10])));
  assert.match(b.proxy.detail(x.id).originalResponse, /500 No[^]*old$/);
  assert.match(slow.error, /Not finished/);
  assert.deepEqual(b.proxy.messages(ws.id).items.map((m) => [m.dir, m.type, m.preview, m.state]), [['out', 'text', 'hi ş', ''], ['in', 'binary', '01 02', 'dropped']]);
  assert.equal(b.proxy.histBytes, a.proxy.histBytes);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(events, ['clear', 3]);
  assert.equal(b.proxy.addHistory({ url: 'https://next.com/' }).id, 4);

  // Sections nobody knows are kept when the project is saved again
  b.file = path.join(dir, 'b.smrproj');
  await b.cmd.projectSave({ ui: { repeater: { tabs: [] } }, saveAs: true });
  const c = makeApp();
  assert.deepEqual((await c.open(b.file)).ui, { repeater: { tabs: [] }, findings: [{ id: 1 }] });
});

test('sections of other features in this process', async () => {
  let data = [1];
  const sections = { findings: { get: () => data, set: (v) => { data = v; } } };
  const a = makeApp({ sections });
  a.file = path.join(dir, 's.smrproj');
  await a.cmd.projectSave({});
  data = [2];
  assert.deepEqual((await a.open(a.file)).ui, {});
  assert.deepEqual(data, [1]);
});

test('damaged, foreign and newer files change nothing', async () => {
  const a = makeApp();
  fill(a);
  const good = fs.readFileSync(path.join(dir, 'a.smrproj'));
  const text = zlib.gunzipSync(good).toString();
  const cases = [
    [good.subarray(0, good.length - 40), /damaged|complete/],
    [zlib.gzipSync(text.split('\n').slice(0, 4).join('\n')), /not complete/],
    [zlib.gzipSync(text.replace('"version":1', '"version":2')), /newer version/],
    [zlib.gzipSync('{"a":1}\n'), /not a StopMyReq project/],
    [Buffer.from('hello'), /not a StopMyReq project/],
    [Buffer.alloc(0), /not a StopMyReq project|complete/],
  ];
  a.file = path.join(dir, 'bad.smrproj');
  for (const [bytes, error] of cases) {
    fs.writeFileSync(a.file, bytes);
    await assert.rejects(a.cmd.projectOpen(), error);
    await assert.rejects(a.cmd.projectApply(), /No project/);
  }
  assert.equal(a.list().length, 3);
});

test('wrong types in a file are cleaned', async () => {
  const lines = [{ format: 'stopmyreq-project', version: 1 }, { section: '__proto__', data: { x: 1 } }, { section: 'scope', data: 'x' }, { entry: 5 }, { entry: { url: 7 } },
    { entry: { id: 'x', url: 'https://a.com/', method: {}, status: '200', reqHeaders: [['A', 1], 'x', ['B', 'c']], resHeaders: null, color: 'red;evil', kind: 'zip', done: true } },
    { entry: { id: 1, url: 'wss://a.com/', kind: 'ws', done: true } }, { message: { type: 5, data: 9 } }, { end: true }];
  const file = path.join(dir, 'odd.smrproj');
  fs.writeFileSync(file, zlib.gzipSync(lines.map((l) => JSON.stringify(l)).join('\n')));
  const a = makeApp();
  await a.open(file);
  const [e, ws] = a.list();
  assert.deepEqual([e.id, e.method, e.status, e.reqHeaders, e.resHeaders, e.color, e.kind], [1, 'GET', null, [['B', 'c']], [], '', 'http']);
  assert.equal(ws.id, 2);
  assert.equal(ws.messages[0].type, 'text');
  assert.equal({}.x, undefined);
  for (const x of a.list()) { a.proxy.detail(x.id); a.proxy.histSummary(x); }
});

test('a big history is written and read in small steps', { timeout: 60000 }, async () => {
  const a = makeApp({ historyLimit: 100000 });
  a.file = path.join(dir, 'big.smrproj');
  const body = require('crypto').randomBytes(1024 * 1024);
  for (let i = 0; i < 150; i++) a.proxy.addHistory({ method: 'GET', url: `https://a.com/${i}`, resBody: body, status: 200 }, true);
  let peak = 0;
  const start = process.memoryUsage().rss;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss - start); }, 5);
  await a.cmd.projectSave({});
  clearInterval(timer);
  assert.ok(fs.statSync(a.file).size > 150e6);
  assert.ok(peak < 150e6, `saving took ${Math.round(peak / 1e6)} MB`);
  const b = makeApp({ historyLimit: 10 });
  const { info } = await b.open(a.file);
  assert.deepEqual([info.count, info.left], [10, 140]);
  assert.equal(b.list()[0].url, 'https://a.com/140');
  assert.equal(b.proxy.histBytes, 10 * body.length);
});

test('an open connection of the old history does not mix with the new one', async () => {
  const a = makeApp();
  const old = a.proxy.addHistory({ url: 'wss://live.com/', kind: 'ws', status: 101 });
  const conn = { key: old.id, client: {}, server: {} };
  a.proxy.sockets.set(old.id, conn);
  await a.open(path.join(dir, 'a.smrproj'));
  assert.throws(() => a.proxy.sendMessage(old.id, { dir: 'out', text: 'x' }), /closed/);
  a.proxy.patchHistory(old, { resBody: Buffer.alloc(1000) });
  assert.notEqual(a.proxy.history.get(old.id), old);
  assert.equal(a.proxy.histBytes, a.list().reduce((n, e) => n + (e.reqBody?.length || 0) + (e.resBody?.length || 0) + (e.origRes?.body.length || 0) + (e.messageBytes || 0), 0));
});

test('HAR: own export comes back', async () => {
  const a = makeApp();
  fill(a);
  const b = makeApp();
  b.file = path.join(dir, 'own.har');
  fs.writeFileSync(b.file, JSON.stringify(toHar(a.list(), '1'), null, 2));
  b.proxy.addHistory({ url: 'https://stays.com/' }, true);
  assert.deepEqual(await b.cmd.harImport(), { count: 3, skipped: 0, cut: false, left: 0 });
  const [stays, x, , ws] = b.list();
  assert.equal(stays.url, 'https://stays.com/');
  assert.deepEqual([x.method, x.url, x.status, x.note, x.color, x.resBody.toString()], ['POST', 'https://a.com/login', 200, 'the login', 'red', 'new']);
  assert.ok(x.reqBody.equals(Buffer.from([0, 255, 10])));
  assert.deepEqual(ws.messages.map((m) => [m.dir, m.data.toString()]), [['out', 'hi ş']]);
});

test('HAR: files of browsers', async () => {
  const a = makeApp();
  a.file = path.join(dir, 'chrome.har');
  const entries = [
    { startedDateTime: '2026-01-02T03:04:05.000Z', time: 12.6, _resourceType: 'fetch', comment: 'from the browser',
      request: { method: 'POST', url: 'https://a.com/x?y=1#z', headers: [{ name: ':authority', value: 'a.com' }, { name: 'x', value: '"}],{ \\" ş' }], postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'a', value: 'b c' }] } },
      response: { status: 200, statusText: '', headers: [{ name: 'content-encoding', value: 'br' }], content: { size: 4, text: 'cGxhaW4=', encoding: 'base64' } } },
    { startedDateTime: 'x', request: { method: 'GET', url: 'https://a.com/blocked', headers: [] }, response: { status: 0, headers: [], content: {}, _error: 'net::ERR_FAILED' } },
    { request: { method: 'GET', url: 'data:text/plain,x' } }, 7, null,
    { request: { method: 'GET', url: 'wss://a.com/s' }, response: { status: 101 }, _webSocketMessages: [{ type: 'receive', time: 1.5, opcode: 1, data: '{"entries":[{}]}' }] },
  ];
  // "entries" in other places must not confuse the reader
  fs.writeFileSync(a.file, `\ufeff${JSON.stringify({ entries: [{ request: {} }], log: { creator: { entries: [{}], name: 'log' }, pages: [{ id: 'entries' }], entries, version: '1.2' }, z: { entries: [{}] } }, null, 1)}`);
  const r = await a.cmd.harImport();
  assert.equal(r.count, 3);
  assert.equal(r.cut, false);
  const [x, blocked, ws] = a.list();
  assert.deepEqual([x.url, x.ms, x.reqBody.toString(), x.resBody.toString(), x.note, x.resHeaders], ['https://a.com/x?y=1', 13, 'a=b+c', 'plain', 'from the browser', []]);
  assert.deepEqual(x.reqHeaders, [['Host', 'a.com'], ['x', '"}],{ \\" ş']]);
  assert.deepEqual([blocked.status, blocked.error], [null, 'net::ERR_FAILED']);
  assert.equal(ws.messages[0].data.toString(), '{"entries":[{}]}');

  fs.truncateSync(a.file, fs.statSync(a.file).size - 200);
  assert.equal((await a.cmd.harImport()).cut, true);
  for (const bad of ['', 'hello', '{"log":{}}', '[]']) { fs.writeFileSync(a.file, bad); await assert.rejects(a.cmd.harImport(), /not a HAR/); }
});
