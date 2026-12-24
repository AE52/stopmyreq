const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { analyse, pValue, limitFor, parseTokens, NEED } = require('../randomness');
const { TokenCollector, candidates, extract } = require('../tokens');
const { Gate } = require('../send');
const { start, scopeOf } = require('./weak-server');

// Looks random, but is the same on every run, so these tests never fail by chance
let block = 0;
let pool = Buffer.alloc(0);
function bytes(n) {
  while (pool.length < n) pool = Buffer.concat([pool, crypto.createHash('sha512').update(`seed ${block++}`).digest()]);
  const out = Buffer.from(pool.subarray(0, n));
  pool = pool.subarray(n);
  return out;
}
const rnd = () => bytes(6).readUIntBE(0, 6) / 2 ** 48;
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo));
const uuid = () => { const b = bytes(16); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128; return b.toString('hex').replace(/(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'); };

const make = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const hex = (n) => () => bytes(n).toString('hex');
const text = (r) => r.findings.map((f) => f.text).join('\n');

test('statistics match known values', () => {
  assert.ok(Math.abs(pValue(1.96) - 0.05) < 0.0002);
  assert.ok(Math.abs(pValue(3.29) - 0.001) < 0.00002);
  assert.ok(Math.abs(limitFor(1) - 3.2905) < 0.001);
  assert.ok(limitFor(100) > limitFor(1));
});

test('good tokens pass, and the summary does not promise too much', () => {
  for (const fn of [hex(16), () => bytes(24).toString('base64url'), () => bytes(16).toString('base64'), () => uuid()]) {
    const r = analyse(make(3000, fn));
    assert.equal(r.verdict, 'clean', `${fn()}: ${text(r)}`);
    assert.match(r.summary, /does not prove/);
    assert.match(r.summary, /3,000 tokens/);
  }
  const u = analyse(make(3000, () => uuid()));
  assert.ok(Math.abs(u.characters.entropy - 122) < 1, String(u.characters.entropy));
  assert.equal(u.characters.fixed, 5);
});

test('chance alone rarely raises an alarm', () => {
  let alarms = 0;
  for (let i = 0; i < 150; i++) if (!['clean'].includes(analyse(make(2000, hex(10))).verdict)) alarms++;
  assert.ok(alarms <= 4, `${alarms} of 150`);
});

test('says how many tokens are missing', () => {
  const few = analyse(make(NEED.any - 1, hex(16)));
  assert.equal(few.verdict, 'few');
  assert.match(few.summary, /at least 100/);
  assert.equal(few.bits, null);
  const some = analyse(make(200, hex(16)));
  assert.equal(some.verdict, 'part');
  assert.equal(some.characters.uneven, null);
  assert.match(some.summary, /More tokens are needed/);
  assert.match(some.bitsNote, /2,000/);
  const mid = analyse(make(NEED.characters, hex(16)));
  assert.equal(mid.characters.uneven, 0);
  assert.equal(mid.bits, null);
  assert.equal(analyse('').verdict, 'none');
});

test('weak tokens are found', () => {
  const counter = analyse(make(300, (i) => `user-${String(5000 + i)}`));
  assert.equal(counter.verdict, 'weak');
  assert.match(text(counter), /counter or a clock/);
  assert.match(text(analyse(make(300, (i) => (1.7e12 + i * 137).toString(16) + bytes(12).toString('hex')))), /counter or a clock/);
  assert.match(text(analyse(make(400, () => int(1000, 1200).toString()))), /repeats/);
  assert.match(text(analyse(make(600, () => int(1e7, 1e8).toString()))), /At most about 26 bits/);

  // First character prefers a few values
  const lean = analyse(make(3000, () => (rnd() < 0.3 ? '0' : bytes(1).toString('hex')[0]) + bytes(16).toString('hex')));
  assert.equal(lean.verdict, 'doubt');
  assert.match(text(lean), /1 of 33 changing characters/);

  // One bit follows the token before
  let last = 0;
  const follow = analyse(make(3000, () => { const b = bytes(16); last = rnd() < 0.8 ? last : 1 - last; b[0] = (b[0] & 0x7f) | (last << 7); return b.toString('hex'); }));
  assert.match(text(follow), /depend on the token before/);
});

test('a hash of a counter looks fine, which is why the summary warns about it', () => {
  const r = analyse(make(2500, (i) => crypto.createHash('sha256').update(String(i)).digest('hex')));
  assert.equal(r.verdict, 'clean');
  assert.match(r.summary, /hash of a counter/);
});

test('mixed lengths and large input', () => {
  const r = analyse([...make(300, hex(16)), ...make(200, hex(8))]);
  assert.equal(r.used, 300);
  assert.match(text(r), /2 different lengths/);
  assert.equal(parseTokens(make(30000, hex(4))).length, 20000);
  const t0 = Date.now();
  analyse(make(20000, hex(256)));
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('finds and extracts tokens in a response', () => {
  const headers = [['Set-Cookie', 'sid=abc123def; Path=/'], ['X-Request-Id', '9f8e7d6c5b4a'], ['Content-Type', 'text/html']];
  const body = '{"csrf": "tok3n-value-1", "name": "ada"} <input type="hidden" name="_t" value="hidden99value">';
  const found = candidates(headers, body);
  assert.deepEqual(found.map((c) => c.label), ['Cookie sid', 'Header X-Request-Id', 'JSON csrf', 'Field _t']);
  for (const c of found) assert.equal(extract(c.where, headers, body), c.sample);
  assert.equal(extract({ from: 'body', before: 'nope', after: '"' }, headers, body), '');
});

test('collects from a repeated request, only in scope, and stops with the kill switch', async () => {
  const web = await start();
  let killed = false;
  let scope = scopeOf(web.host);
  const c = new TokenCollector({ gate: new Gate({ scope: () => scope, killed: () => killed }) });
  const raw = `GET /token HTTP/1.1\nHost: ${web.host}\nCookie: sid=old\n\n`;
  const cfg = { raw, scheme: 'http:', count: 120, delay: 0, concurrency: 3, dropCookies: true };
  const found = await c.find(cfg);
  assert.deepEqual(found.items.map((x) => x.label), ['Cookie sid']);
  c.start({ ...cfg, where: found.items[0].where });
  await c.job.ended;
  assert.equal(c.tokens.length, 120);
  assert.equal(web.hits[0].headers.cookie, undefined);
  assert.equal(analyse(c.tokens).verdict, 'part');

  // The counter in the body is caught
  c.start({ ...cfg, concurrency: 1, where: { from: 'body', before: '"token":"', after: '"' } });
  await c.job.ended;
  assert.equal(analyse(c.tokens).verdict, 'weak');

  // Nothing there: pause instead of going on
  c.start({ ...cfg, concurrency: 1, where: { from: 'cookie', name: 'nope' } });
  await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(c.state().state, 'paused');
  assert.equal(c.state().missed, 10);
  c.stop();

  c.start({ ...cfg, delay: 20, concurrency: 1, where: found.items[0].where });
  await new Promise((r) => { setTimeout(r, 60); });
  killed = true;
  await c.job.ended;
  assert.match(c.state().reason, /kill switch/);
  assert.ok(c.state().got > 0 && c.state().got < 120);
  killed = false;
  scope = scopeOf();
  assert.throws(() => c.start({ ...cfg, where: found.items[0].where }), /scope is empty/);
  await assert.rejects(c.find(cfg), /scope is empty/);
  web.close();
});
