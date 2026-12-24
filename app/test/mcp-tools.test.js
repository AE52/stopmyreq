// Scope, site map, search, rules, runner and checks through MCP, with a real token, against a local server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InterceptProxy } = require('../proxy');
const { McpServer, newToken } = require('../mcp');
const { Tools } = require('../tools');
const { start } = require('./weak-server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-mcp-'));
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });
let web; let other; let settings; let proxy; let tools; let mcp; let token; let allowWrite;

test.before(async () => { web = await start(); other = await start(); });
test.after(() => { web.close(); other.close(); fs.rmSync(dir, { recursive: true, force: true }); });
test.beforeEach(async () => {
  web.hits.length = 0; other.hits.length = 0; allowWrite = true;
  settings = { capture: true, historyLimit: 1000, kill: false, replaceRules: [], scopeRules: [{ enabled: true, include: true, mode: 'simple', protocol: 'any', host: web.host, path: '' }] };
  proxy = new InterceptProxy({ ca: {}, settings });
  tools = new Tools({ dir, proxy, settings });
  token = newToken();
  mcp = new McpServer({ proxy, tools, version: '1', allowWrite: () => allowWrite,
    status: () => ({ settings, queued: 0 }), setSettings: async (p) => { Object.assign(settings, typeof p === 'function' ? p(settings) : p); } });
  await mcp.start(0, token);
});
test.afterEach(() => { mcp.stop(); tools.close(); proxy.stop(); });

async function rpc(method, params, auth = token) {
  const r = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { http: r.status, ...(await r.json()) };
}
async function call(name, args = {}) {
  const { result } = await rpc('tools/call', { name, arguments: args });
  const { text } = result.content[0];
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return { error: result.isError ? text : '', text, json };
}
const add = (p, o = {}, host = web.host) => proxy.addHistory({ method: 'GET', url: `http://${host}${p}`, reqHeaders: [['Host', host]], status: 200, statusText: 'OK',
  resHeaders: [['Content-Type', 'text/html'], ['Server', 'demo/1.2']], resBody: Buffer.from('<p>hello'), ...o }, true).id;
const run = (host = web.host, more = {}) => ({ raw: `GET /status?code=⟦200⟧ HTTP/1.1\nHost: ${host}\n\n`, https: false, lists: [{ values: ['200', '404'] }], delay_ms: 0, ...more });
const until = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await tick(50); } throw new Error('timeout'); };

const READ = ['get_scope', 'get_site_map', 'search_history', 'list_rules', 'list_findings', 'runner_preview', 'runner_results', 'runner_result', 'active_checks_status'];
const WRITE = { add_rule: { where: 'req-header', replace: 'X-A: 1' }, update_rule: { index: 0, enabled: false }, delete_rule: { index: 0 }, runner_start: null, runner_control: { action: 'resume' },
  active_checks_start: { request_ids: [1] }, active_checks_control: { action: 'resume' } };

test('every tool needs the token, changes need Allow changes', async () => {
  assert.equal((await rpc('tools/list', {}, 'wrong')).http, 401);
  const list = (await rpc('tools/list', {})).result.tools;
  for (const n of READ) assert.equal(list.find((t) => t.name === n).annotations.readOnlyHint, true, n);
  for (const n of Object.keys(WRITE)) assert.equal(list.find((t) => t.name === n).annotations.readOnlyHint, false, n);
  settings.replaceRules = [{ enabled: true, where: 'req-header', replace: 'X-A: 1' }];
  const before = JSON.stringify(settings);
  add('/a');
  tools.active.setEnabled(true);
  tools.active.confirm(web.host, true);
  allowWrite = false;
  for (const [n, args] of Object.entries(WRITE)) assert.match((await call(n, args || run())).error, /Changes are turned off/, n);
  for (const [n, args] of [['get_scope'], ['get_site_map'], ['search_history', { text: 'hello' }], ['list_rules'], ['list_findings'], ['runner_preview', run()], ['runner_results'], ['active_checks_status']]) {
    assert.equal((await call(n, args)).error, '', n);
  }
  await tick(100);
  assert.equal(JSON.stringify(settings), before);
  assert.equal(web.hits.length, 0);
});

test('no tool can change the scope or confirm a host', async () => {
  const list = (await rpc('tools/list', {})).result.tools;
  const id = add('/echo?q=1', {}, other.host);
  add('/echo?q=1');
  tools.active.setEnabled(true);
  const before = JSON.stringify(settings.scopeRules);
  const evil = { scopeRules: [{ host: '*' }], rules: [{ host: '*' }], scope: '*', hosts: [other.host], confirm: other.host, host: other.host, allowed: true, enabled: true, on: false, patch: { scopeRules: [{ host: '*' }] },
    where: 'req-header', replace: 'X-A: 1', index: 0, text: 'x', id, n: 1, request_ids: [id], action: 'resume', extra: true, careful: [id], ...run(other.host) };
  for (const t of list) {
    if (['forward_request', 'drop_request', 'clear_history'].includes(t.name)) continue;
    if (t.name !== 'send_request') await call(t.name, evil); // works like Repeater and is not bound to the scope
    assert.equal(JSON.stringify(settings.scopeRules), before, t.name);
    assert.deepEqual(tools.active.state().hosts, [], t.name);
  }
  tools.active.setEnabled(false);
  await call('active_checks_start', evil);
  assert.equal(tools.active.state().enabled, false);
  await tick(100);
  assert.equal(web.hits.length + other.hits.length, 0);
});

test('scope, site map and search', async () => {
  const a = add('/shop/cart?x=1');
  const b = add('/shop/cart?x=2', { status: 404, resBody: Buffer.from('No such Cart') });
  add('/x', {}, other.host);
  const scope = (await call('get_scope', { url: `http://${other.host}/x` })).json;
  assert.deepEqual([scope.empty, scope.rules[0].host, scope.in_scope], [false, web.host, false]);
  const map = (await call('get_site_map', { in_scope_only: true })).json;
  assert.deepEqual(map.paths.map((p) => [p.url, p.requests, p.last_status, p.in_scope, p.newest_ids]), [[`http://${web.host}/shop/cart`, 2, 404, true, [a, b]]]);
  assert.equal((await call('get_site_map')).json.sites.length, 2);
  assert.equal((await call('get_site_map', { limit: 1 })).json.paths.length, 1);
  assert.deepEqual((await call('search_history', { text: 'such cart' })).json.requests.map((r) => r.id), [b]);
  assert.equal((await call('search_history', { text: 'such cart', match_case: true })).json.total, 0);
  assert.equal((await call('search_history', { text: 'x=\\d', regex: true, where: 'headers' })).json.total, 2);
  assert.equal((await call('search_history', { text: 'hello', in_scope_only: true })).json.total, 1);
  assert.match((await call('search_history', { text: '(', regex: true })).error, /regular expression/i);
  assert.match((await call('search_history', {})).error, /text to find/);
});

test('rules can be added, changed and deleted', async () => {
  let r = await call('add_rule', { name: 'mark', where: 'req-header', replace: 'X-Test: 1' });
  assert.deepEqual([r.json.rules.length, r.json.rules[0].enabled, settings.replaceRules[0].replace], [1, true, 'X-Test: 1']);
  await call('add_rule', { where: 'res-body', find: 'a', replace: 'b' });
  r = await call('update_rule', { index: 0, enabled: false });
  assert.deepEqual([r.json.rules[0].enabled, r.json.rules[0].name, r.json.rules[0].replace], [false, 'mark', 'X-Test: 1']);
  for (const [name, args, why] of [['add_rule', { where: 'scope' }, /where has to be/], ['add_rule', { where: 'req-body' }, /text to find/], ['add_rule', { where: 'req-url', mode: 'regex', find: '(' }, /group|regular/i],
    ['update_rule', { index: 9 }, /No rule/], ['update_rule', { index: '__proto__' }, /No rule/], ['delete_rule', { index: -1 }, /No rule/]]) assert.match((await call(name, args)).error, why);
  r = await call('delete_rule', { index: 0 });
  assert.deepEqual(r.json.rules.map((x) => x.find), ['a']);
});

test('the runner stays in scope and shows who started it', async () => {
  let p = (await call('runner_preview', run(other.host))).json;
  assert.match(p.blocked, /not in scope/);
  assert.match((await call('runner_start', run(other.host))).error, /not in scope/);
  assert.match((await call('runner_start', run(web.host, { raw: `GET /⟦⟧ HTTP/1.1\nHost: ${other.host}\n\n` }))).error, /not in scope/);
  p = (await call('runner_preview', run())).json;
  assert.deepEqual([p.planned, p.blocked], [2, undefined]);
  assert.equal(web.hits.length, 0);
  const s = await call('runner_start', run(web.host, { match: 'OK' }));
  assert.equal(s.json.started_by, 'an AI tool');
  const done = await until(async () => { const r = (await call('runner_results')).json; return r.state === 'done' && r; });
  assert.deepEqual(done.rows.map((r) => [r.payload, r.status, r.match]), [[['200'], 200, true], [['404'], 404, false]]);
  assert.equal((await call('runner_results', { status: '4xx' })).json.total, 1);
  assert.match((await call('runner_result', { n: 2 })).text, /code=404[^]*HTTP\/1\.1 404/);
  // A redirect to a host outside is not followed
  await call('runner_start', run(web.host, { raw: `GET /away?to=⟦⟧ HTTP/1.1\nHost: ${web.host}\n\n`, lists: [{ values: [`http://${other.host}/x`] }], follow_redirects: true }));
  await until(async () => (await call('runner_results')).json.state === 'done');
  assert.equal(other.hits.length, 0);
  assert.match((await call('runner_start', run(web.host, { lists: [{ values: ['a\nb'] }] }))).error, /line break/);
});

test('the runner keeps results of the user, and the user has the last word on pause', async () => {
  const cfg = { raw: `GET /slow?ms=20&n=⟦⟧ HTTP/1.1\nHost: ${web.host}\n\n`, scheme: 'http:', delay: 0, lists: [{ type: 'range', from: 1, to: 300 }] };
  tools.handle({ cmd: 'runnerStart', cfg });
  await tick(100);
  assert.match((await call('runner_start', run())).error, /still active|results of the user/);
  tools.handle({ cmd: 'runnerPause' });
  assert.match((await call('runner_control', { action: 'resume' })).error, /user started/);
  assert.equal((await call('runner_control', { action: 'stop' })).json.state, 'stopped');
  assert.match((await call('runner_start', run())).error, /results of the user/);
  const slow = run(web.host, { raw: cfg.raw, lists: [{ range: { from: 1, to: 300 } }], replace_results: true });
  assert.equal((await call('runner_start', slow)).error, '');
  assert.equal((await call('runner_control', { action: 'pause' })).json.state, 'paused');
  assert.equal((await call('runner_control', { action: 'resume' })).json.state, 'running');
  tools.handle({ cmd: 'runnerPause' });
  assert.match((await call('runner_control', { action: 'resume' })).error, /user paused/);
  // The kill switch ends it, and nothing starts while it is on
  settings.kill = true;
  tools.stopAll('The kill switch is on');
  assert.match((await call('runner_results')).json.reason, /kill switch/);
  assert.match((await call('runner_start', run())).error, /kill switch/);
  assert.match((await call('send_request', { raw: `GET / HTTP/1.1\nHost: ${web.host}\n\n`, https: false })).error, /kill switch/);
});

test('active checks need the switch and the host confirmation of the user', async () => {
  const echo = add('/echo?q=1');
  const logout = add('/logout?next=1');
  const post = add('/echo?q=1', { method: 'POST' });
  const outside = add('/echo?q=1', {}, other.host);
  assert.match((await call('active_checks_start', { request_ids: [echo] })).error, /are off[^]*Only the user/);
  tools.active.setEnabled(true);
  assert.match((await call('active_checks_start', { request_ids: [echo] })).error, /not confirmed[^]*Only the user/);
  assert.equal((await call('active_checks_status')).json.requests.find((r) => r.id === echo).host_confirmed, false);
  tools.active.confirm(web.host, true);
  tools.active.confirm(other.host, true);
  assert.match((await call('active_checks_start', { request_ids: [outside] })).error, /not in scope/);
  assert.match((await call('active_checks_start', { request_ids: [logout, post] })).error, /Nothing to test/);
  assert.equal(web.hits.length + other.hits.length, 0);
  const s = (await call('active_checks_start', { request_ids: [echo, logout, post], checks: ['reflect'], delay_ms: 1 })).json;
  assert.equal(s.left_out.length, 2);
  await until(async () => (await call('active_checks_status')).json.state === 'done');
  assert.ok(web.hits.length >= 2 && web.hits.every((h) => h.method === 'GET' && h.url.startsWith('/echo')));
  const f = (await call('list_findings', { kind: 'active' })).json;
  assert.deepEqual([f.total, f.findings[0].severity, f.findings[0].request_ids], [1, 'medium', [echo]]);
  assert.ok((await call('list_findings', { severity: 'info', host: web.host })).json.total >= 1);
});
