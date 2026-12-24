const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { Replacer, cleanRules, ruleError } = require('../rules');
const { guarded } = require('../guard');

const rule = (where, find, replace, more) => ({ enabled: true, where, find, replace, ...more });
const req = (more) => ({ url: 'https://a.com/x?id=1', headers: [['Host', 'a.com'], ['X-A', '1'], ['Cookie', 'sid=abc; b=2']], body: Buffer.from('hello'), ...more });
const res = (more) => ({ status: 404, statusText: 'Not Found', headers: [['Content-Type', 'text/plain'], ['Content-Length', '5']], body: Buffer.from('hello'), ...more });
const onReq = (rules, msg = req(), scope = true) => new Replacer(rules).request(msg, scope);
const onRes = (rules, msg = res(), scope = true) => new Replacer(rules).response(msg, scope);

test('url, and the host header with it', () => {
  const out = onReq([rule('req-url', 'a.com', 'b.com:81'), rule('req-url', 'id=(\\d)', 'id=$1$1', { mode: 'regex' })]);
  assert.equal(out.url, 'https://b.com:81/x?id=11');
  assert.deepEqual(out.headers[0], ['Host', 'b.com:81']);
  assert.deepEqual(out.hits.map((h) => h.count), [1, 1]);
  const bad = onReq([rule('req-url', 'https://a.com', 'nonsense')]);
  assert.equal(bad.url, req().url);
  assert.ok(bad.hits[0].error);
});

test('headers: change, remove, add', () => {
  const out = onReq([rule('req-header', '^x-a:.*', 'X-B: 2', { mode: 'regex', ignoreCase: true }),
    rule('req-header', '^Cookie:.*$', '', { mode: 'regex' }), rule('req-header', '', 'X-New: yes')]);
  assert.deepEqual(out.headers, [['Host', 'a.com'], ['X-B', '2'], ['X-New', 'yes']]);
  assert.equal(onReq([rule('req-header', 'X-A: 1', 'broken')]).headers[1][0], 'X-A');
  assert.equal(onRes([rule('res-header', '5', '6')]), null, 'framing headers stay');
  assert.equal(onReq([rule('req-header', '1', 'a\nEvil: 1')], req({ headers: [['X-A', '1']] })).headers.length, 2);
});

test('text mode is literal', () => {
  const out = onReq([rule('req-body', 'l.o', 'no'), rule('req-body', 'll', '$&$1')]);
  assert.equal(out.body.toString(), 'he$&$1o');
  assert.equal(out.hits.length, 1);
});

test('compressed and binary bodies', () => {
  const headers = [['Content-Encoding', 'gzip'], ['X', '1']];
  const out = onRes([rule('res-body', 'hello', 'şapka')], res({ headers, body: zlib.gzipSync('hello') }));
  assert.equal(out.body.toString(), 'şapka');
  assert.deepEqual(out.headers, [['X', '1']]);
  const broken = onRes([rule('res-body', 'hello', 'x')], res({ headers, body: Buffer.from('hello') }));
  assert.equal(broken.body.toString(), 'hello');
  assert.match(broken.hits[0].error, /decoded/);
  const bin = Buffer.from([0xff, 0xfe, 0x41, 0x80]);
  assert.deepEqual(onRes([rule('res-body', 'A', 'BC')], res({ body: bin })).body, Buffer.from([0xff, 0xfe, 0x42, 0x43, 0x80]));
  assert.ok(onRes([rule('res-body', 'A', 'ş')], res({ body: bin })).hits[0].error);
});

test('status', () => {
  const s = (rules) => { const o = onRes(rules); return `${o.status} ${o.statusText}`; };
  assert.equal(s([rule('res-status', '404', '200')]), '200 OK');
  assert.equal(s([rule('res-status', '', '503 Busy')]), '503 Busy');
  assert.equal(s([rule('res-status', '^4.*', '204', { mode: 'regex' })]), '204 ');
  assert.equal(s([rule('res-status', '404', '999')]), '404 Not Found');
});

test('order, enable and scope', () => {
  const a = rule('req-body', 'hello', 'one');
  const b = rule('req-body', 'one', 'two');
  assert.equal(onReq([a, b]).body.toString(), 'two');
  assert.equal(onReq([b, a]).body.toString(), 'one');
  assert.deepEqual(onReq([b, a]).hits.map((h) => h.index), [1]);
  assert.equal(onReq([{ ...a, enabled: false }]), null);
  assert.equal(onReq([{ ...a, inScope: true }], req(), false), null);
  assert.ok(onReq([{ ...a, inScope: true }], req(), true));
});

test('which response bodies are read', () => {
  const r = new Replacer([rule('res-body', 'a', 'b')]);
  const m = (more) => r.wantsResponseBody(true, { method: 'GET', ...res(), ...more });
  assert.ok(m());
  assert.ok(!m({ method: 'HEAD' }));
  assert.ok(!m({ status: 304 }));
  assert.ok(!m({ headers: [['content-type', 'text/event-stream; charset=utf-8']] }));
  assert.ok(!new Replacer([rule('res-status', '', '200')]).wantsResponseBody(true, res()));
});

test('mistakes are reported and never applied', () => {
  assert.ok(ruleError(rule('req-url', '', 'x')));
  assert.ok(ruleError(rule('res-body', '(', 'x', { mode: 'regex' })));
  assert.ok(ruleError(rule('req-header', '', 'no colon')));
  assert.ok(ruleError(rule('res-status', '', 'fine')));
  assert.equal(ruleError(rule('req-header', '', 'X-A: 1')), '');
  assert.equal(onReq([rule('req-body', '(', 'x', { mode: 'regex' })]), null);
  assert.deepEqual(cleanRules([{ where: 'nowhere' }, 5]).map((r) => r.where), ['req-header']);
});

test('a slow pattern is stopped', () => {
  const t0 = Date.now();
  const out = onReq([rule('req-body', '(a+)+$', 'x', { mode: 'regex' })], req({ body: Buffer.from(`${'a'.repeat(40)}!`) }));
  assert.match(out.hits[0].error, /too long/);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(guarded(() => guarded(() => 2) + 1), 3);
});
