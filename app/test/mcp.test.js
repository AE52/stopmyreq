const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { InterceptProxy } = require('../proxy');
const { McpServer, newToken } = require('../mcp');

let origin, originPort, proxy, settings, mcp, token, allowWrite = true;

test.before(async () => {
  origin = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: req.url, method: req.method }));
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  originPort = origin.address().port;
  settings = { chromeOnly: false, capture: true, intercept: false, interceptResponses: false, kill: false,
    mitm: false, scope: '', exclude: '', historyLimit: 100 };
  proxy = new InterceptProxy({ ca: {}, settings });
  await proxy.start(0);
  token = newToken();
  mcp = new McpServer({
    proxy, version: '9.9.9',
    status: () => ({ settings, caTrusted: false, systemProxy: false, port: proxy.port, queued: proxy.queue.size }),
    setSettings: async (patch) => {
      const wasKill = settings.kill;
      Object.assign(settings, patch);
      if (settings.kill && !wasKill) await proxy.applyKill();
    },
    allowWrite: () => allowWrite,
  });
  assert.ok(await mcp.start(0, token));
});

test.after(() => { mcp.stop(); proxy.stop(); origin.close(); });

function post(body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: mcp.port, path: '/mcp', method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

let rid = 0;
const rpc = (method, params) => post({ jsonrpc: '2.0', id: ++rid, method, params });
const callTool = async (name, args = {}) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const res = r.body.result;
  return { isError: !!res.isError, text: res.content[0].text, json: (() => { try { return JSON.parse(res.content[0].text); } catch { return null; } })() };
};

function viaProxy(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${originPort}${path}`,
      headers: { host: `127.0.0.1:${originPort}`, connection: 'close' } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}
const tick = (ms = 200) => new Promise((r) => setTimeout(r, ms));

test('rejects missing token, browsers and bad hosts', async () => {
  assert.equal((await post({}, { authorization: '' })).status, 401);
  assert.equal((await post({}, { authorization: 'Bearer nope' })).status, 401);
  assert.equal((await post({}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({}, { host: 'evil.example:80' })).status, 403);
});

test('initialize, notifications and tools/list', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.equal(init.body.result.serverInfo.version, '9.9.9');
  assert.ok(init.body.result.capabilities.tools);
  const unknownVersion = await rpc('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknownVersion.body.result.protocolVersion, '2025-11-25');

  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const list = await rpc('tools/list', {});
  const names = list.body.result.tools.map((t) => t.name);
  for (const n of ['get_status', 'list_requests', 'get_request', 'set_kill_switch', 'send_request', 'forward_request']) assert.ok(names.includes(n), n);
  for (const t of list.body.result.tools) assert.equal(t.inputSchema.type, 'object');
  assert.equal((await rpc('nope/method', {})).body.error.code, -32601);
});

test('list_requests and get_request', async () => {
  await viaProxy('/api/users?x=1');
  await viaProxy('/logo.png');
  await tick();
  const l = await callTool('list_requests', { host: '127.0.0.1' });
  assert.equal(l.json.total, 1); // png is hidden by default
  const id = l.json.requests[0].id;
  assert.match(l.json.requests[0].url, /\/api\/users\?x=1$/);
  assert.equal((await callTool('list_requests', { include_static: true })).json.total, 2);
  assert.equal((await callTool('list_requests', { status: '2xx', since_id: id, include_static: true })).json.total, 1);
  const d = await callTool('get_request', { id });
  assert.match(d.text, /--- request ---\nGET \/api\/users\?x=1 HTTP\/1.1/);
  assert.match(d.text, /"path":"\/api\/users\?x=1"/);
  const missing = await callTool('get_request', { id: 99999 });
  assert.ok(missing.isError);
  assert.match((await callTool('get_curl', { id })).text, /^curl 'http:\/\/127\.0\.0\.1:\d+\/api\/users\?x=1'/);
});

test('kill switch from MCP blocks traffic and still answers', async () => {
  const on = await callTool('set_kill_switch', { on: true });
  assert.deepEqual(on.json, { killSwitch: true });
  assert.equal((await viaProxy('/x')).status, 503);
  assert.equal((await callTool('get_status')).json.killSwitch, true);
  await callTool('set_kill_switch', { on: false });
  assert.equal((await viaProxy('/x')).status, 200);
});

test('intercept, list and forward with an edit', async () => {
  await callTool('set_intercept', { on: true });
  const pending = viaProxy('/held');
  let q;
  for (let i = 0; i < 20 && !(q = (await callTool('list_intercepted')).json).length; i++) await tick(50);
  assert.equal(q.length, 1);
  const raw = q[0].raw.replace('/held', '/changed');
  assert.equal((await callTool('forward_request', { id: q[0].id, raw })).json.edited, true);
  assert.match((await pending).body, /"path":"\/changed"/);
  await callTool('set_intercept', { on: false });
});

test('send_request works like the repeater', async () => {
  const r = await callTool('send_request', { raw: `POST /rep HTTP/1.1\nHost: 127.0.0.1:${originPort}\n\nhi`, https: false });
  assert.match(r.text, /HTTP\/1.1 200 OK/);
  assert.match(r.text, /"method":"POST"/);
});

test('read only mode blocks changes', async () => {
  allowWrite = false;
  try {
    const r = await callTool('set_kill_switch', { on: true });
    assert.ok(r.isError);
    assert.equal(settings.kill, false);
    assert.ok(!(await callTool('get_status')).isError);
  } finally { allowWrite = true; }
});
