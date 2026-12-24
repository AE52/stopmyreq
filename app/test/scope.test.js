const test = require('node:test');
const assert = require('node:assert');
const { Scope, cleanRules, ruleError, ruleFromUrl, rulesFromOldScope, migrateScope } = require('../scope');

const inc = (host, more) => ({ enabled: true, include: true, mode: 'simple', protocol: 'any', host, path: '', ...more });
const exc = (host, more) => inc(host, { include: false, ...more });
const check = (rules, yes, no) => {
  const s = new Scope(rules);
  for (const u of yes) assert.ok(s.matches(u), `${u} should be in scope`);
  for (const u of no) assert.ok(!s.matches(u), `${u} should not be in scope`);
};

test('nothing is in scope without an include rule', () => {
  for (const rules of [undefined, [], [exc('a.com')], [inc('a.com', { enabled: false })], [inc('')], [inc('  ')]]) {
    const s = new Scope(rules);
    assert.ok(s.empty);
    assert.ok(!s.matches('https://a.com/'));
  }
  assert.ok(!new Scope([inc('a.com')]).empty);
});

test('simple hosts', () => {
  check([inc('Example.com')], ['https://example.com/', 'http://example.com:8080/x', 'https://EXAMPLE.com./', 'wss://example.com/s'],
    ['https://www.example.com/', 'https://example.com.evil.net/', 'https://evilexample.com/', 'https://example.com@evil.net/', 'https://evil.net/?u=example.com', 'nonsense']);
  check([inc('*.example.com')], ['https://a.example.com/', 'https://a.b.example.com/'], ['https://example.com/', 'https://aexample.com/']);
  check([inc('localhost:3000')], ['http://localhost:3000/'], ['http://localhost/', 'http://localhost:3001/']);
  check([inc('example.com:443')], ['https://example.com/'], ['http://example.com/']);
  check([inc('[::1]:8080')], ['http://[::1]:8080/a'], ['http://[::1]/a']);
  check([inc('münchen.de')], ['https://münchen.de/', 'https://xn--mnchen-3ya.de/'], []);
  check([inc('*')], ['http://anything.test/'], ['ftp://anything.test/', 'data:text/plain,hi']);
});

test('protocol and path', () => {
  check([inc('a.com', { protocol: 'https' })], ['https://a.com/', 'wss://a.com/'], ['http://a.com/', 'ws://a.com/']);
  check([inc('a.com', { path: '/api' })], ['https://a.com/api', 'https://a.com/api/x', 'https://a.com/api?x=1'], ['https://a.com/apis', 'https://a.com/', 'https://a.com/x/api', 'https://a.com/api/../admin']);
  check([inc('a.com', { path: 'v1/' })], ['https://a.com/v1/x'], ['https://a.com/v1']);
  check([inc('a.com', { path: '/u/*/edit' })], ['https://a.com/u/5/edit'], ['https://a.com/u/5']);
});

test('exclude rules win', () => {
  check([exc('', { path: '/logout' }), inc('a.com')], ['https://a.com/'], ['https://a.com/logout', 'https://a.com/%6Cogout', 'https://a.com/logout?next=/']);
  check([inc('*.a.com'), exc('admin.a.com')], ['https://x.a.com/'], ['https://admin.a.com/']);
});

test('regex mode matches the whole host', () => {
  const re = (host, more) => inc(host, { mode: 'regex', ...more });
  check([re('(www|api)\\.a\\.com')], ['https://api.a.com/'], ['https://api.a.com.evil.net/', 'https://xapi.a.com/']);
  check([re('localhost:30\\d\\d')], ['http://localhost:3001/'], ['http://localhost:4000/']);
  check([re('a\\.com', { path: '^/v\\d+/.*\\?debug=1' })], ['https://a.com/v2/x?debug=1'], ['https://a.com/v2/x']);
});

test('broken rules never widen the scope', () => {
  assert.match(ruleError(inc('(', { mode: 'regex' })), /^Host: /);
  assert.match(ruleError(inc('a.com', { mode: 'regex', path: '[' })), /^Path: /);
  assert.match(ruleError(inc('https://a.com/x')), /without http/);
  assert.equal(ruleError(exc('', { path: '/logout' })), '');
  assert.ok(new Scope([inc('(', { mode: 'regex' })]).empty);
  check([inc('a.com'), exc('(', { mode: 'regex' })], [], ['https://a.com/']);
  assert.deepEqual(cleanRules('x'), []);
  assert.deepEqual(cleanRules([null, { host: 5, protocol: 'gopher' }]), [inc('5')]);
});

test('rule from a captured url', () => {
  assert.deepEqual(ruleFromUrl('https://a.com/x/y?z=1'), inc('a.com'));
  assert.deepEqual(ruleFromUrl('http://a.com:81/x/y?z=1', { include: false, path: true }), exc('a.com:81', { path: '/x/y' }));
});

test('old scope regex becomes rules only when it names hosts', () => {
  assert.deepEqual(rulesFromOldScope('api\\.example\\.com'), [inc('api.example.com'), inc('*.api.example.com')]);
  assert.deepEqual(rulesFromOldScope('^https?://a\\.com/api|localhost:3000'), [inc('a.com', { path: '/api*' }), inc('localhost:3000')]);
  assert.deepEqual(rulesFromOldScope('^https:\\/\\/a\\.com'), [inc('a.com', { protocol: 'https' })]);
  assert.deepEqual(rulesFromOldScope('.*\\.example\\.com'), [inc('*.example.com')]);
  for (const s of ['', 'api', 'login\\.php', '/api/', '(a|b)\\.com', '\\d+', 'example\\.', 'a.*\\.com', '[', 'a\\.com|login']) {
    assert.equal(rulesFromOldScope(s), null, s);
  }
});

test('saved settings from older versions', () => {
  assert.deepEqual(migrateScope({ scope: 'a\\.com', port: 1 }),
    { scope: '', port: 1, interceptInScope: true, scopeRules: [inc('a.com'), inc('*.a.com')] });
  const keep = [{ scope: 'login' }, { scope: '' }, {}, { scope: 'a\\.com', scopeRules: [] }];
  for (const s of keep) assert.equal(migrateScope(s), s);
});
