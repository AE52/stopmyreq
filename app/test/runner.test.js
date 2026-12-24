const test = require('node:test');
const assert = require('node:assert');
const { start, scopeOf } = require('./weak-server');
const { Runner, makePlan, parseTemplate, makeMatcher, LIMITS } = require('../runner');
const { Gate, sendGated } = require('../send');
const { Job } = require('../job');

let web; let other; let killed; let scope;
test.before(async () => { web = await start(); other = await start(); });
test.after(() => { web.close(); other.close(); });
test.beforeEach(() => { web.hits.length = 0; other.hits.length = 0; web.stats.peak = 0; killed = false; scope = scopeOf(web.host); });

const gate = new Gate({ scope: () => scope, killed: () => killed });
const list = (...items) => ({ type: 'list', text: items.join('\n') });
const cfg = (path, o = {}) => ({ raw: `GET ${path} HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:', delay: 0, ...o });
const all = (c) => { const p = makePlan(c); return Array.from({ length: p.count }, (_, i) => p.values(i)); };
const urls = (c) => { const p = makePlan(c); return Array.from({ length: p.count }, (_, i) => p.raw(i).split(' ')[1]); };
async function run(c) {
  const r = new Runner({ gate });
  r.start(c);
  await r.job.ended;
  return r;
}

test('positions and modes', () => {
  assert.deepEqual(parseTemplate('GET /⟦a⟧?x=⟦⟧ HTTP/1.1\nA: ⟦b⟧').inUrl, [true, true, false]);
  for (const bad of ['a⟦b', 'a⟧b', '⟦a⟦b⟧⟧', '⟧⟦']) assert.throws(() => parseTemplate(bad), /without/, bad);
  assert.throws(() => makePlan(cfg('/')), /Mark at least one/);
  const two = '/⟦a⟧/⟦b⟧';
  assert.deepEqual(all(cfg(two, { mode: 'each', lists: [list('1', '2')] })), [['1', 'b'], ['2', 'b'], ['a', '1'], ['a', '2']]);
  assert.deepEqual(all(cfg(two, { mode: 'together', lists: [list('1', '2')] })), [['1', '1'], ['2', '2']]);
  assert.deepEqual(all(cfg(two, { mode: 'paired', lists: [list('1', '2', '3'), list('x', 'y')] })), [['1', 'x'], ['2', 'y']]);
  assert.deepEqual(all(cfg(two, { mode: 'combinations', lists: [list('1', '2'), list('x', 'y')] })), [['1', 'x'], ['1', 'y'], ['2', 'x'], ['2', 'y']]);
  assert.throws(() => makePlan(cfg(two, { mode: 'paired', lists: [list('1')] })), /Position 2/);
});

test('payload sources and steps', () => {
  const range = (o) => urls(cfg('/⟦⟧', { lists: [{ type: 'range', ...o }] }));
  assert.deepEqual(range({ from: 1, to: 5, step: 2 }), ['/1', '/3', '/5']);
  assert.deepEqual(range({ from: 2, to: 0, pad: 3 }), ['/002', '/001', '/000']);
  assert.throws(() => range({ from: '', to: 4 }), /whole numbers/);
  assert.throws(() => range({ from: 0, to: 1e9 }), /at most/);
  const steps = [{ op: 'upper' }, { op: 'suffix', arg: '!' }, { op: 'base64-encode' }, { op: 'prefix', arg: 'v-' }];
  assert.deepEqual(urls(cfg('/⟦⟧', { lists: [{ ...list('ab'), steps }] })), [`/v-${Buffer.from('AB!').toString('base64')}`]);
  // Characters that would break the request line are escaped there, but not in the body
  assert.deepEqual(urls(cfg('/⟦⟧', { lists: [list('a b#ü%20')] })), ['/a%20b%23%C3%BC%20']);
  const p = makePlan({ raw: 'POST / HTTP/1.1\nHost: x\n\nq=⟦⟧', lists: [list('a b')] });
  assert.match(p.raw(0), /q=a b$/);
  const r = new Runner({ gate });
  const f = r.addFile('words.txt', 'one\r\ntwo\n');
  assert.equal(f.count, 2);
  assert.deepEqual(makePlan(cfg('/⟦⟧', { lists: [{ type: 'file', file: f.id }] }), r.files).values(1), ['two']);
});

test('limits: safe defaults and hard caps', () => {
  const lists = [{ type: 'range', from: 1, to: 100000 }];
  const d = makePlan({ raw: 'GET /⟦⟧ HTTP/1.1\nHost: x\n\n', lists });
  assert.deepEqual([d.concurrency, d.delay, d.count, d.total], [2, 200, 500, 100000]);
  const h = makePlan(cfg('/⟦⟧', { lists, concurrency: 999, max: 1e9, delay: -5 }));
  assert.deepEqual([h.concurrency, h.count, h.delay], [LIMITS.concurrency, LIMITS.max, 0]);
});

test('sends, records status, length and match', async () => {
  const r = await run(cfg('/status?code=⟦200⟧&len=⟦0⟧', { mode: 'paired', lists: [list('200', '404', '500'), list('1', '20', '300')], match: { text: 'x{20}', regex: true } }));
  const rows = r.rows.sort((a, b) => a.n - b.n);
  assert.deepEqual(rows.map((x) => [x.status, x.size, x.match]), [[200, 1, false], [404, 20, true], [500, 300, true]]);
  assert.equal(r.state().state, 'done');
  assert.match(r.detail(2).response, /^HTTP\/1.1 404/);
  assert.match(r.detail(2).request, /code=404&len=20/);
});

test('never sends outside the scope', async () => {
  const lists = [list('1')];
  scope = scopeOf();
  assert.throws(() => new Runner({ gate }).start(cfg('/⟦⟧', { lists })), /scope is empty/);
  scope = scopeOf(other.host);
  assert.throws(() => new Runner({ gate }).start(cfg('/⟦⟧', { lists })), /not in scope/);
  scope = scopeOf(web.host);
  // A payload that changes the host, in the Host header, a second Host header or the address itself
  const hosts = await run({ raw: 'GET / HTTP/1.1\nHost: ⟦⟧\n\n', scheme: 'http:', delay: 0, lists: [list(web.host, other.host)] });
  const second = await run({ raw: `GET / HTTP/1.1\nHost: ${web.host}\nX: ⟦⟧\nhost: ${web.host}\n\n`.replace('X: ⟦⟧\nhost', 'hOst: ⟦⟧\nX'), scheme: 'http:', delay: 0, lists: [list(web.host, other.host)] });
  const abs = await run({ raw: `GET http://⟦⟧/ HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:', delay: 0, lists: [list(web.host, other.host)] });
  for (const r of [hosts, second, abs]) {
    assert.equal(r.rows.find((x) => x.n === 1).status, 200);
    assert.match(r.rows.find((x) => x.n === 2).error, /not in scope/);
  }
  assert.equal(other.hits.length, 0);
});

test('redirects are only followed inside the scope', async () => {
  const lists = [list(`http://${web.host}/ok`, `http://${other.host}/bad`)];
  const r = await run(cfg('/away?to=⟦⟧', { lists, follow: true }));
  const [a, b] = r.rows.sort((x, y) => x.n - y.n);
  assert.equal(a.status, 200);
  assert.equal(b.status, 302);
  assert.match(b.note, /Redirect not followed/);
  assert.equal(other.hits.length, 0);
  web.hits.length = 0;
  await run(cfg('/away?to=⟦⟧', { lists }));
  assert.ok(web.paths().every((p) => p.startsWith('/away')));
});

test('credentials stay home on a redirect to another host in scope', async () => {
  scope = scopeOf(web.host, other.host);
  await sendGated(gate, { method: 'GET', url: `http://${web.host}/away?to=http://${other.host}/x`, headers: [['Host', web.host], ['Cookie', 'a=1'], ['X-Ok', '1']], body: '' }, { follow: true });
  assert.equal(other.hits[0].headers.cookie, undefined);
  assert.equal(other.hits[0].headers['x-ok'], '1');
  assert.equal(other.hits[0].headers.host, other.host);
});

test('the kill switch and a scope change end a run', async () => {
  const c = cfg('/slow?ms=40&n=⟦⟧', { lists: [{ type: 'range', from: 1, to: 200 }], delay: 5 });
  for (const [change, why] of [[() => { killed = true; }, /kill switch/], [() => { scope = scopeOf(); }, /scope is empty/]]) {
    killed = false;
    scope = scopeOf(web.host);
    web.hits.length = 0;
    const r = new Runner({ gate });
    r.start(c);
    await new Promise((x) => { setTimeout(x, 120); });
    change();
    const at = web.hits.length;
    await r.job.ended;
    assert.equal(r.state().state, 'stopped');
    assert.match(r.state().reason, why);
    assert.ok(web.hits.length <= at + 1);
  }
});

test('stop cuts open requests, pause holds new ones', async () => {
  const r = new Runner({ gate });
  r.start(cfg('/slow?ms=60&n=⟦⟧', { lists: [{ type: 'range', from: 1, to: 50 }] }));
  await new Promise((x) => { setTimeout(x, 100); });
  r.pause();
  await new Promise((x) => { setTimeout(x, 100); });
  const held = web.hits.length;
  await new Promise((x) => { setTimeout(x, 150); });
  assert.equal(web.hits.length, held);
  r.resume();
  await new Promise((x) => { setTimeout(x, 100); });
  assert.ok(web.hits.length > held);
  const t0 = Date.now();
  r.stop();
  await r.job.ended;
  assert.ok(Date.now() - t0 < 50);
  assert.equal(r.state().state, 'stopped');
  assert.throws(() => { r.job.state = 'running'; r.clear(); }, /Stop the run/);
});

test('keeps to the concurrency and the delay', async () => {
  await run(cfg('/slow?ms=60&n=⟦⟧', { lists: [{ type: 'range', from: 1, to: 9 }], concurrency: 3 }));
  assert.equal(web.stats.peak, 3);
  web.hits.length = 0;
  await run(cfg('/⟦⟧', { lists: [{ type: 'range', from: 1, to: 5 }], concurrency: 5, delay: 50 }));
  const at = web.hits.map((h) => h.at);
  assert.ok(at.at(-1) - at[0] >= 180, `${at.at(-1) - at[0]} ms`);
});

test('pauses when the server asks for less or is gone', async () => {
  const r = new Runner({ gate });
  r.start(cfg('/status?code=429&n=⟦⟧', { lists: [{ type: 'range', from: 1, to: 50 }], concurrency: 1 }));
  await new Promise((x) => { setTimeout(x, 150); });
  assert.equal(r.state().state, 'paused');
  assert.equal(web.hits.length, 1);
  r.stop();
  const gone = await start();
  gone.close();
  scope = scopeOf(gone.host);
  const f = new Runner({ gate });
  f.start({ ...cfg('/⟦⟧', { lists: [{ type: 'range', from: 1, to: 50 }], concurrency: 1 }), raw: `GET /⟦⟧ HTTP/1.1\nHost: ${gone.host}\n\n` });
  await new Promise((x) => { setTimeout(x, 200); });
  assert.equal(f.state().state, 'paused');
  assert.equal(f.rows.length, 10);
  f.stop();
});

test('a slow match pattern cannot freeze the app', async () => {
  const m = makeMatcher({ text: '(x+)+$', regex: true });
  const t0 = Date.now();
  assert.throws(() => m(`${'x'.repeat(60)}y`), /too slow/);
  assert.ok(Date.now() - t0 < 1000);
  assert.ok(m('xx'));
  assert.throws(() => makeMatcher({ text: '(', regex: true }), /Match:/);
});

test('stored responses stay within the memory limit', () => {
  const r = new Runner({ gate });
  for (let i = 1; i <= 1000; i++) r.keep(i, 'y'.repeat(70000));
  assert.ok(r.kept <= 48 * 1024 * 1024);
  assert.ok(!r.texts.has(1) && r.texts.has(1000));
  assert.equal(r.kept, [...r.texts.values()].reduce((n, t) => n + t.length, 0));
});

test('a job survives a failing task by stopping', async () => {
  let i = 0;
  const j = new Job({ next: () => i++, work: async () => { throw new Error('boom'); }, concurrency: 2 });
  await j.ended;
  assert.equal(j.state, 'stopped');
  assert.equal(j.reason, 'boom');
});
