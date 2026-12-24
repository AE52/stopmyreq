// Active checks against the weak test server on 127.0.0.1, never against anything else.
const test = require('node:test');
const assert = require('node:assert');
const { start, scopeOf } = require('./weak-server');
const { ActiveChecks, riskOf, paramsOf, LIMITS } = require('../active');
const { FindingStore } = require('../findings');
const { Gate } = require('../send');

let web; let other; let killed; let scope; let store; let hist; let act;
test.before(async () => { web = await start(); other = await start(); });
test.after(() => { web.close(); other.close(); });
test.beforeEach(() => {
  web.hits.length = 0; other.hits.length = 0; killed = false; scope = scopeOf(web.host);
  store = new FindingStore();
  hist = new Map();
  act = new ActiveChecks({ gate: new Gate({ scope: () => scope, killed: () => killed }), store, lookup: (id) => hist.get(id), entries: () => hist.values() });
});

function entry(path, { method = 'GET', headers = [], body = '', host = web.host } = {}) {
  const id = hist.size + 1;
  hist.set(id, { id, kind: 'http', done: true, error: '', status: 200, method, url: `http://${host}${path}`, reqHeaders: [['Host', host], ...headers], reqBody: Buffer.from(body) });
  return id;
}
// Tests do not wait for the real delay between requests
async function run(ids, o = {}) {
  act.setEnabled(true);
  act.confirm(web.host, true);
  act.start({ ids, ...o });
  act.job.delay = 0;
  await act.job.ended;
  return store.list().map((f) => `${f.check}:${f.severity}`);
}

test('off by default, needs a confirmation for every host', () => {
  const id = entry('/echo?q=1');
  assert.throws(() => act.start({ ids: [id] }), /are off/);
  assert.throws(() => act.confirm(web.host, true), /Turn on/);
  act.setEnabled(true);
  assert.throws(() => act.start({ ids: [id] }), /allowed to test 127/);
  act.confirm(web.host, 'yes');
  assert.throws(() => act.start({ ids: [id] }), /allowed to test 127/);
  scope = scopeOf(web.host, other.host);
  act.confirm(web.host, true);
  assert.throws(() => act.start({ ids: [id, entry('/', { host: other.host })] }), new RegExp(`allowed to test ${other.host}`));
  act.setEnabled(false);
  assert.deepEqual(act.state().hosts, []);
  assert.equal(web.hits.length + other.hits.length, 0);
});

test('only in scope', () => {
  act.setEnabled(true);
  act.confirm(other.host, true);
  assert.throws(() => act.start({ ids: [entry('/echo?q=1', { host: other.host })] }), /not in scope/);
  scope = scopeOf();
  assert.throws(() => act.start({ ids: [entry('/echo?q=1')] }), /scope is empty/);
  assert.equal(act.targets().empty, true);
  assert.equal(web.hits.length + other.hits.length, 0);
});

test('finds each weakness, and not its safe twin', async () => {
  const cases = [
    ['/echo?q=hi', ['reflected-input:medium']], ['/safe-echo?q=hi', []],
    ['/item?id=4', ['db-error:high']], ['/always-error?id=4', []],
    ['/go?next=/home', ['open-redirect:medium']], ['/safe-go?next=/home', []],
    ['/file?name=readme.txt', ['path-parent:medium']], ['/safe-file?name=readme.txt', []],
    ['/cors', ['cors-reflect:high', 'cors-reflect:high']], ['/safe-cors', []],
    ['/plain?name=readme.txt', []],
  ];
  for (const [path, want] of cases) {
    store.clear();
    assert.deepEqual(await run([entry(path)]), want, path);
  }
  assert.equal(other.hits.length, 0);
  // Nothing but reads, and nothing that asks for a real file outside
  assert.ok(web.hits.every((h) => h.method === 'GET' && !/etc|passwd|script/i.test(h.url)));
});

test('form and JSON values are tested when the user picks a POST', async () => {
  const form = [['Content-Type', 'application/x-www-form-urlencoded']];
  assert.deepEqual(paramsOf({ url: 'http://x/?a=1&token=2&csrf=3', headers: form, body: 'b=2&c=3' }).map((p) => p.name), ['a', 'b', 'c']);
  const json = paramsOf({ url: 'http://x/', headers: [['content-type', 'application/json']], body: '{"a":"1","n":5,"o":{}}' });
  assert.deepEqual(json.map((p) => p.build('z').body), ['{"a":"z","n":5,"o":{}}']);
  const id = entry('/form', { method: 'POST', headers: form, body: 'b=2' });
  await assert.rejects(run([id]), /POST can change data/);
  assert.equal(web.hits.length, 0);
  await run([id], { careful: [id] });
  assert.ok(web.hits.length > 2 && web.hits.every((h) => h.method === 'POST'));
});

test('skips requests that could do harm', async () => {
  for (const p of ['/logout', '/account/sign-out', '/user/signOut', '/api/deleteItem?id=1', '/cart?action=remove', '/checkout', '/payment/start', '/%6Cogout', '/hesap/%C3%A7%C4%B1k%C4%B1%C5%9F', '/items/4/sil', '/log_off']) {
    assert.ok(riskOf({ method: 'GET', url: `http://x${p}` }), p);
  }
  for (const p of ['/', '/search?q=shoes', '/blog/login-tips', '/paypal-info', '/silver', '/orderly', '/droplet']) assert.equal(riskOf({ method: 'GET', url: `http://x${p}` }), '', p);
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.ok(riskOf({ method: m, url: 'http://x/' }));
  await run([entry('/logout?q=1'), entry('/echo?q=1'), entry('/echo', { method: 'DELETE' })]);
  assert.ok(web.paths().length > 0 && web.paths().every((p) => p.startsWith('/echo')) && web.hits.every((h) => h.method === 'GET'));
  assert.equal(act.state().skipped.length, 2);
});

test('redirects are not followed', async () => {
  await run([entry(`/away?to=${encodeURIComponent(`http://${other.host}/private`)}`)]);
  assert.equal(other.hits.length, 0);
  assert.ok(web.paths().every((p) => p.startsWith('/away')));
});

test('keeps to the delay and the request limit', async () => {
  act.setEnabled(true);
  act.confirm(web.host, true);
  act.start({ ids: [entry('/echo?a=1&b=2&c=3')], delay: 0, max: 4 });
  assert.equal(act.job.delay, LIMITS.minDelay);
  await act.job.ended;
  assert.equal(web.hits.length, 4);
  assert.ok(web.hits.at(-1).at - web.hits[0].at >= 3 * LIMITS.minDelay - 30);
  assert.match(act.state().reason, /limit of 4/);
});

test('kill switch, scope change, turning off and stop all end it', async () => {
  const ends = [[() => { killed = true; }, /kill switch/], [() => { scope = scopeOf(); }, /scope is empty/], [() => act.setEnabled(false), /turned off/], [() => act.stop('Stopped'), /Stopped/]];
  for (const [end, why] of ends) {
    killed = false;
    scope = scopeOf(web.host);
    web.hits.length = 0;
    act.setEnabled(true);
    act.confirm(web.host, true);
    act.start({ ids: [entry('/slow?ms=30&a=1&b=2&c=3')] });
    act.job.delay = 5;
    await new Promise((r) => { setTimeout(r, 80); });
    end();
    const at = web.hits.length;
    await act.job.ended;
    assert.match(act.state().reason, why);
    assert.ok(web.hits.length <= at + 1);
  }
});

test('lists in-scope requests once, newest first', () => {
  entry('/a?x=1'); entry('/a?x=2'); entry('/a?y=1'); entry('/logout'); entry('/b', { host: other.host });
  const t = act.targets();
  assert.deepEqual(t.items.map((i) => new URL(i.url).pathname + new URL(i.url).search), ['/logout', '/a?y=1', '/a?x=2']);
  assert.ok(t.items[0].risk && !t.items[1].risk);
});
