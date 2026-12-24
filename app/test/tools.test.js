// The commands as the window calls them, with fake dialogs and settings.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tools } = require('../tools');
const { InterceptProxy } = require('../proxy');
const { start } = require('./weak-server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-tools-'));
let web;
test.before(async () => { web = await start(); });
test.after(() => { web.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function make(settings = {}) {
  const proxy = Object.assign(new EventEmitter(), { history: new Map() });
  const saved = [];
  const tools = new Tools({ dir, proxy, settings, version: '9.9', saveFile: async (f) => { saved.push(f); return `/x/${f.name}.${f.ext}`; },
    openFile: async () => ({ name: 'w.txt', text: 'a\nb\n' }) });
  const call = (cmd, extra) => tools.handle({ cmd, ...extra });
  const store = (path, res = []) => {
    const id = proxy.history.size + 1;
    proxy.history.set(id, { id, kind: 'http', done: true, error: '', status: 200, method: 'GET', url: `http://${web.host}${path}`, reqHeaders: [['Host', web.host]], reqBody: null,
      resHeaders: [['Content-Type', 'text/html'], ...res], resBody: Buffer.from('<p>') });
    proxy.emit('history', [{ id, done: true }]);
    return id;
  };
  return { tools, proxy, saved, call, store };
}
const raw = () => `GET /slow?ms=50&n=⟦⟧ HTTP/1.1\nHost: ${web.host}\n\n`;
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('without scope rules nothing that sends on its own starts', async () => {
  const { tools, call, store } = make();
  const id = store('/echo?q=1');
  assert.throws(() => call('runnerStart', { cfg: { raw: raw(), scheme: 'http:', lists: [{ text: '1' }] } }), /scope is empty/);
  assert.throws(() => call('tokenStart', { cfg: { raw: raw(), scheme: 'http:', where: { from: 'cookie', name: 'a' } } }), /scope is empty/);
  await assert.rejects(call('tokenFind', { cfg: { raw: raw(), scheme: 'http:' } }), /scope is empty/);
  call('activeEnable', { on: true });
  call('activeConfirm', { host: web.host, allowed: true });
  assert.throws(() => call('activeStart', { opts: { ids: [id] } }), /scope is empty/);
  assert.equal(web.hits.length, 0);
  tools.close();
});

test('the kill switch stops every tool at once', async () => {
  const settings = { scopeRules: [{ host: web.host }] };
  const { tools, call, store } = make(settings);
  const lists = [{ type: 'range', from: 1, to: 100 }];
  call('runnerStart', { cfg: { raw: raw(), scheme: 'http:', delay: 0, lists } });
  call('tokenStart', { cfg: { raw: raw().replace('⟦⟧', ''), scheme: 'http:', delay: 0, where: { from: 'cookie', name: 'a' } } });
  const id = store('/slow?ms=50&a=1');
  call('activeEnable', { on: true });
  call('activeConfirm', { host: web.host, allowed: true });
  call('activeStart', { opts: { ids: [id] } });
  await tick(80);
  settings.kill = true;
  tools.stopAll('The kill switch is on');
  await tick(20);
  const sent = web.hits.length;
  for (const cmd of ['runnerState', 'tokenState', 'activeState']) {
    assert.equal(call(cmd).state, 'stopped', cmd);
    assert.match(call(cmd).reason, /kill switch/, cmd);
  }
  await tick(300);
  assert.equal(web.hits.length, sent);
  assert.throws(() => call('runnerStart', { cfg: { raw: raw(), scheme: 'http:', lists } }), /kill switch is on/);
  tools.close();
});

test('passive checks follow their setting, exports go through the save dialog', async () => {
  const settings = { passiveChecks: false };
  const { tools, call, store, saved } = make(settings);
  store('/a');
  await tick(30);
  assert.equal(call('findings').items.length, 0);
  settings.passiveChecks = true;
  store('/b', [['Server', 'demo/1.2']]);
  await tick(30);
  const { items } = call('findings');
  assert.ok(items.length >= 3);
  assert.deepEqual(await call('exportFindings', { format: 'json', ids: [items[0].id] }), { path: '/x/stopmyreq-findings.json', count: 1 });
  await call('exportFindings', { format: 'html' });
  assert.equal(JSON.parse(saved[0].text).version, '9.9');
  assert.match(saved[1].text, /^<!DOCTYPE html>/);
  tools.close();
});

test('payload files come from the open dialog', async () => {
  const { tools, call } = make();
  const f = await call('runnerFile');
  assert.deepEqual([f.name, f.count], ['w.txt', 2]);
  assert.equal(call('runnerPreview', { cfg: { raw: raw(), lists: [{ type: 'file', file: f.id }] } }).total, 2);
  assert.ok(!tools.has('constructor') && !tools.has('nope'));
  tools.close();
});

test('the kill switch blocks Repeater and cuts a send that is on its way', async () => {
  const settings = { kill: false, historyLimit: 10, chromeOnly: false };
  const proxy = new InterceptProxy({ ca: {}, settings });
  const tools = new Tools({ dir, proxy, settings });
  const id = tools.repeater.active;
  const send = (path) => tools.handle({ cmd: 'rtSend', id, raw: `GET ${path} HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:' });
  assert.equal((await send('/a')).current.status, 200);
  const slow = send('/slow?ms=2000');
  await tick(100);
  settings.kill = true;
  const t0 = Date.now();
  await proxy.applyKill();
  const cut = (await slow).current;
  assert.ok(cut.error && Date.now() - t0 < 500);
  assert.match(cut.response, /kill switch was turned on/);
  const hits = web.hits.length;
  await assert.rejects(send('/b'), /kill switch is on/);
  await assert.rejects(proxy.repeat(`GET /b HTTP/1.1\nHost: ${web.host}\n\n`, 'http:'), /kill switch is on/); // what the MCP tool uses
  assert.equal(web.hits.length, hits);
  assert.equal(tools.repeater.state().tab.count, 2, 'a refused send is not in the send history');
  settings.kill = false;
  assert.equal((await send('/b')).current.status, 200);
  tools.close();
});
