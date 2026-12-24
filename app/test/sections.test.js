// Project files together with the tool screens, wired like in main.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InterceptProxy } = require('../proxy');
const { trafficCommands } = require('../traffic');
const { saveProject } = require('../project');
const { Tools } = require('../tools');
const { start } = require('./weak-server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-sections-'));
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });
let web;
let n = 0;
test.before(async () => { web = await start(); });
test.after(() => { web.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function makeApp(more = {}) {
  const a = { settings: { capture: true, historyLimit: 20000, scopeRules: [], replaceRules: [], ...more }, events: [], file: path.join(dir, `${++n}.smrproj`) };
  const own = path.join(dir, `app${n}`);
  fs.mkdirSync(own);
  a.proxy = new InterceptProxy({ ca: {}, settings: a.settings });
  a.tools = new Tools({ dir: own, proxy: a.proxy, settings: a.settings, send: (m) => a.events.push(m) });
  a.project = trafficCommands({ proxy: a.proxy, settings: () => a.settings, setSettings: async (p) => { Object.assign(a.settings, p); }, version: 'test',
    pickSave: async () => a.file, pickOpen: async () => a.file, sections: a.tools.sections, beforeOpen: () => a.tools.projectOpening() });
  a.call = (cmd, extra) => a.tools.handle({ cmd, ...extra });
  a.add = (p, o = {}) => a.proxy.addHistory({ method: 'GET', url: `http://${web.host}${p}`, reqHeaders: [['Host', web.host]], status: 200, statusText: 'OK',
    resHeaders: [['Content-Type', 'text/html'], ['Server', 'demo/1.2']], resBody: Buffer.from('<p>'), ...o }, true);
  a.open = async (file) => { a.file = file; await a.project.projectOpen(); return a.project.projectApply(); };
  return a;
}
const titles = (a) => a.call('findings').items.map((f) => [f.title, f.count, f.urls, f.entries]);

test('Repeater tabs and findings come back, checked responses are not counted twice', async () => {
  const a = makeApp();
  a.add('/one');
  a.add('/two');
  await tick(250);
  const tab = a.call('rtState').tab.id;
  a.call('rtUpdate', { id: tab, patch: { name: 'Login', raw: `GET /echo?q=1 HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:' } });
  await a.call('rtSend', { id: tab, raw: `GET /echo?q=1 HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:' });
  a.call('rtAdd', {});
  assert.ok(titles(a).length >= 4);
  a.add('/late', { resHeaders: [['X-Powered-By', 'demo/3.4']] }); // not looked at before the project is saved
  await a.project.projectSave({ ui: { repeater: a.call('rtData') } });

  const b = makeApp();
  b.add('/old');
  const sent = web.hits.length;
  const { ui } = await b.open(a.file);
  const state = b.call('rtReplace', { data: ui.repeater });
  assert.deepEqual(state.tabs.map((t) => t.name), ['Login', '']);
  assert.equal(state.active, state.tabs[1].id);
  const login = b.call('rtSelect', { id: state.tabs[0].id }).tab;
  assert.equal(login.count, 1);
  assert.match(login.current.response, /200 OK/);
  await tick(400);
  const now = titles(b);
  assert.deepEqual(now.filter(([t]) => !/x-powered-by/.test(t)), titles(a).filter(([t]) => !/x-powered-by/.test(t)));
  assert.ok(now.some(([t, count]) => /x-powered-by/.test(t) && count === 1), 'the response that was not checked yet is checked now');
  assert.ok(!JSON.stringify(now).includes('/old'));
  assert.equal(web.hits.length, sent, 'opening a project sends nothing');
  a.tools.close();
  b.tools.close();
});

test('opening a project stops runs, turns active checks off and forgets confirmed hosts', async () => {
  const from = makeApp({ scopeRules: [{ host: web.host }] });
  from.add('/echo?q=1');
  from.call('activeEnable', { on: true });
  from.call('activeConfirm', { host: web.host, allowed: true });
  // Even a file that was made to look like it holds a permission must not give one
  await from.project.projectSave({ ui: { active: { enabled: true, hosts: [web.host] }, checks: { enabled: true, hosts: [web.host] }, runner: { raw: 'x', autostart: true } } });
  assert.ok(!JSON.stringify(from.tools.sections.findings.get()).includes('hosts'));

  const a = makeApp({ scopeRules: [{ host: web.host }] });
  const id = a.add('/slow?ms=30&q=1').id;
  a.call('activeEnable', { on: true });
  a.call('activeConfirm', { host: web.host, allowed: true });
  a.call('activeStart', { opts: { ids: [id] } });
  a.call('runnerStart', { cfg: { raw: `GET /slow?ms=30&n=⟦⟧ HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:', delay: 0, lists: [{ type: 'range', from: 1, to: 500 }] } });
  a.call('tokenStart', { cfg: { raw: `GET /token HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:', delay: 0, where: { from: 'cookie', name: 'sid' } } });
  await tick(150);
  await a.open(from.file);
  await tick(60);
  const sent = web.hits.length;
  await tick(400);
  assert.equal(web.hits.length, sent);
  const active = a.call('activeState');
  assert.deepEqual([active.enabled, active.hosts], [false, []]);
  assert.throws(() => a.call('activeStart', { opts: { ids: [1] } }), /off/);
  assert.deepEqual([a.call('runnerState').state, a.call('runnerState').rows, a.call('tokenState').state, a.call('tokenList')], ['idle', [], 'idle', []]);
  // Turned on again, the host has to be confirmed again
  a.call('activeEnable', { on: true });
  assert.throws(() => a.call('activeStart', { opts: { ids: [1] } }), /Confirm first/);
  from.tools.close();
  a.tools.close();
});

test('wrong data in the sections is cleaned', async () => {
  const a = makeApp();
  a.file = path.join(dir, 'odd.smrproj');
  const good = { kind: 'zip', check: 'x', severity: 'high', title: '<img src=x>', host: 'a.com', count: -4, urls: ['u', 5, 'c', 'd', 'e', 'f'], entries: ['1', 2], first: 'x', last: 1e99, evidence: 'e'.repeat(9999), extra: 1 };
  await saveProject(a.file, { app: '1', entries: [], sections: { findings: { items: [null, 5, {}, { ...good, severity: 'bad' }, { ...good, host: 7 }, good, good], pending: 'x' } } });
  await a.open(a.file);
  const { items } = a.call('findings');
  assert.equal(items.length, 1);
  const [f] = items;
  assert.deepEqual([f.kind, f.count, f.urls.length, f.entries, f.evidence.length, f.extra], ['passive', 1, 5, [0, 2], 501, undefined]);
  assert.ok(Number.isFinite(f.last) && !Number.isNaN(new Date(f.last).getTime()));
  for (const data of [undefined, null, 5, 'x', [], { tabs: 'x' }, { tabs: [null, { raw: 5 }] }]) {
    const s = a.call('rtReplace', { data });
    assert.deepEqual([s.tabs.length, s.tab.count], [1, 0]);
  }
  const s = a.call('rtReplace', { data: { active: 99, tabs: [{ raw: 'GET /', scheme: 'ftp:', name: {}, pos: 7, sends: [{ raw: 'a', response: 'b', status: '<b>', ms: 'x', ts: 'y' }, { raw: 1 }] }] } });
  assert.deepEqual([s.tab.scheme, s.tab.name, s.tab.count, s.tab.pos], ['https:', '', 1, 1]);
  assert.equal(a.call('rtStep', { id: s.active, dir: -1 }).current.status, null);
  a.tools.close();
});

test('an answer to an old Repeater tab does not end up in the opened project', async () => {
  const a = makeApp();
  const old = a.call('rtState').active;
  const slow = a.call('rtSend', { id: old, raw: `GET /slow?ms=150 HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:' });
  await tick(30);
  a.call('rtReplace', { data: { tabs: [{ raw: 'GET /new' }] } });
  await assert.rejects(slow, /closed/);
  assert.equal(a.call('rtState').tab.count, 0);
  a.tools.close();
});

test('a section that is too big stops the save and keeps the old file', async () => {
  const file = path.join(dir, 'keep.smrproj');
  fs.writeFileSync(file, 'old');
  await assert.rejects(saveProject(file, { app: '1', entries: [], sections: { runner: 'x'.repeat(101 * 1024 * 1024) } }), /"runner" is too big/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
});

test('a large project is checked in small steps', { timeout: 60000 }, async () => {
  const a = makeApp();
  const body = Buffer.from(`<!doctype html>${'<p class="row">some text <a href="http://x.example/">link</a></p>'.repeat(600)}`); // about 40 KB
  for (let i = 0; i < 5000; i++) a.proxy.addHistory({ method: 'GET', url: `https://site${i % 40}.example/${i}`, status: 200, resHeaders: [['Content-Type', 'text/html']], resBody: body }, true);
  a.settings.passiveChecks = false;
  await a.project.projectSave({});
  const b = makeApp();
  await b.open(a.file);
  assert.equal(b.proxy.history.size, 5000);
  let last = Date.now();
  let worst = 0;
  const timer = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 5);
  for (let i = 0; i < 500 && b.call('findings').checked < 5000; i++) await tick(100);
  clearInterval(timer);
  const r = b.call('findings');
  assert.deepEqual([r.checked, r.skipped], [5000, 0]);
  assert.ok(worst < 500, `blocked for ${worst} ms`);
  a.tools.close();
  b.tools.close();
});
