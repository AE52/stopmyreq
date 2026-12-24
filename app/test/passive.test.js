// Every check gets a response that must be reported and a close one that must not.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const { checkResponse, bodyStart, PassiveChecks, isSessionCookie, MAX_BODY } = require('../passive');
const { FindingStore, toHtml, toJson, safeUrl, mask } = require('../findings');
const { InterceptProxy } = require('../proxy');

const GOOD = [['Content-Type', 'text/html; charset=utf-8'], ['Strict-Transport-Security', 'max-age=31536000'],
  ['Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'"], ['X-Content-Type-Options', 'nosniff']];
const entry = (o = {}) => ({ url: 'https://shop.example/page', method: 'GET', status: 200, reqHeaders: [], ...o,
  resHeaders: [...GOOD.filter(([k]) => !(o.without || []).includes(k)), ...(o.resHeaders || [])] });
const ids = (o, body) => checkResponse(entry(o), body).map((f) => f.check);
const has = (check, o, body) => assert.ok(ids(o, body).includes(check), `${check} expected`);
const not = (check, o, body) => assert.ok(!ids(o, body).includes(check), `${check} not expected`);
const cookie = (v) => ({ resHeaders: [['Set-Cookie', v]] });

test('a well configured page gives no findings', () => {
  assert.deepEqual(ids({ resHeaders: [['Set-Cookie', 'session=abcdefghijkl; Secure; HttpOnly; SameSite=Lax'], ['Server', 'nginx'], ['Cache-Control', 'private']] },
    '<html><script src="https://cdn.example/a.js"></script><a href="http://old.example/">x</a></html>'), []);
});

test('security headers', () => {
  has('hsts', { without: ['Strict-Transport-Security'] });
  has('hsts', { without: ['Strict-Transport-Security'], resHeaders: [['Strict-Transport-Security', 'max-age=0']] });
  not('hsts', { without: ['Strict-Transport-Security'], url: 'http://shop.example/' });
  not('hsts', { without: ['Strict-Transport-Security'], url: 'https://localhost:3000/' });
  has('csp', { without: ['Content-Security-Policy'] });
  not('csp', { without: ['Content-Security-Policy'] }, '<meta http-equiv="Content-Security-Policy" content="default-src x">');
  has('framing', { without: ['Content-Security-Policy'] });
  not('framing', { without: ['Content-Security-Policy'], resHeaders: [['X-Frame-Options', 'DENY']] });
  has('nosniff', { without: ['X-Content-Type-Options'] });
  // JSON, errors and redirects are not pages
  assert.deepEqual(checkResponse({ ...entry(), resHeaders: [['Content-Type', 'application/json']] }, '{}'), []);
  assert.deepEqual(checkResponse({ ...entry(), status: 404, resHeaders: [['Content-Type', 'text/html']] }, ''), []);
});

test('cookie flags', () => {
  has('cookie-secure', cookie('PHPSESSID=abcdefghijkl; HttpOnly'));
  has('cookie-httponly', cookie('auth_token=abcdefghijkl; Secure'));
  has('cookie-samesite', cookie('any=1; SameSite=None'));
  not('cookie-samesite', cookie('any=1; SameSite=None; Secure'));
  not('cookie-secure', { url: 'http://127.0.0.1:3000/', ...cookie('session=abcdefghijkl; HttpOnly') });
  for (const c of ['theme=dark', 'csrf_token=abcdefghijkl', 'session=; Max-Age=0', 'session=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT', '_ga=GA1.2.3']) {
    assert.deepEqual(ids(cookie(c)), [], c);
  }
  assert.ok(isSessionCookie('connect.sid') && isSessionCookie('JSESSIONID') && isSessionCookie('__Host-session'));
  assert.ok(!isSessionCookie('author') && !isSessionCookie('XSRF-TOKEN') && !isSessionCookie('_gid'));
});

test('CORS', () => {
  const cors = (origin, sent, creds = true) => ({ reqHeaders: sent ? [['Origin', sent]] : [],
    resHeaders: [['Access-Control-Allow-Origin', origin], ...(creds ? [['Access-Control-Allow-Credentials', 'true']] : [])] });
  has('cors', cors('null'));
  has('cors', cors('*'));
  has('cors', cors('https://other.test', 'https://other.test'));
  not('cors', cors('*', null, false));
  not('cors', cors('https://app.shop.example', 'https://app.shop.example'));
  not('cors', cors('https://fixed.test', 'https://other.test'));
});

test('secrets in URLs are reported without the value', () => {
  const [f] = checkResponse(entry({ url: 'https://shop.example/a?access_token=abcdef1234567890' }));
  assert.equal(f.check, 'url-secret');
  assert.ok(!f.evidence.includes('abcdef1234567890'));
  has('url-secret', { url: 'https://shop.example/a?password=x1' });
  for (const q of ['token=', 'token=1', 'author=somebodylong', 'tokens_per_page=1000000000', 'q=password']) not('url-secret', { url: `https://shop.example/a?${q}` });
});

test('secrets in responses', () => {
  // Put together here, so secret scanners do not flag this file
  const fake = (p, n) => p + 'a1B2c3D4e5'.repeat(10).slice(0, n);
  has('body-secret', {}, `x = "${fake('ghp_', 36)}"`);
  has('body-secret', {}, `${'-----BEGIN RSA PRIVATE'} KEY-----\nMIIEowIBAAKCAQEAabcdef\n`);
  has('body-secret', {}, `key: ${'AKIA'}QWERTYUIOPASDFGH`);
  has('body-secret', {}, fake('sk_' + 'live_', 24));
  const [f] = checkResponse(entry(), fake('ghp_', 36));
  assert.ok(!f.evidence.includes(fake('ghp_', 36)));
  for (const s of [`${'AKIA'}IOSFODNN7EXAMPLE`, 'sk_' + 'test_abcdefabcdefabcdefabcdef', '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG', 'ghp_short', '-----BEGIN PRIVATE KEY----- goes here']) not('body-secret', {}, s);
});

test('mixed content', () => {
  has('mixed-content', {}, '<script async src="http://cdn.example/a.js"></script>');
  has('mixed-content', {}, '<img src=http://cdn.example/a.png>');
  has('mixed-content', {}, '<form method=post action="http://shop.example/login">');
  for (const s of ['<a href="http://x.example/">', '<!-- <script src="http://x.example/a.js"></script> -->', '<img src="https://x.example/?u=http://y.example">',
    '<script src="http://localhost:35729/livereload.js">', '<link rel="canonical" href="http://shop.example/">', '<img data-src="http://x.example/a.png">']) not('mixed-content', {}, s);
  not('mixed-content', { url: 'http://shop.example/' }, '<script src="http://cdn.example/a.js"></script>');
});

test('version numbers', () => {
  for (const [k, v] of [['Server', 'nginx/1.18.0'], ['X-Powered-By', 'PHP/7.4.3'], ['X-AspNet-Version', '4.0.30319']]) has('version', { resHeaders: [[k, v]] });
  for (const [k, v] of [['Server', 'cloudflare'], ['X-Powered-By', 'Express'], ['Server', 'ECS (dcb/7F83)']]) not('version', { resHeaders: [[k, v]] });
});

test('cacheable private responses', () => {
  const auth = [['Authorization', 'Bearer x']];
  const cc = (v, extra = []) => [['Cache-Control', v], ...extra];
  has('cache', { reqHeaders: auth, resHeaders: cc('public, max-age=600') });
  has('cache', { reqHeaders: [['Cookie', 'a=1; session=abc']], resHeaders: cc('s-maxage=60') });
  not('cache', { resHeaders: cc('public, max-age=600') });
  not('cache', { reqHeaders: [['Cookie', 'theme=dark']], resHeaders: cc('public') });
  for (const v of ['private, max-age=600', 'no-store', 's-maxage=0']) not('cache', { reqHeaders: auth, resHeaders: cc(v) });
  not('cache', { reqHeaders: auth, resHeaders: cc('public', [['Vary', 'Authorization']]) });
});

test('only the start of a body is unpacked', async () => {
  const h = (enc) => [['Content-Type', 'text/html'], ['Content-Encoding', enc]];
  const big = Buffer.alloc(40 * 1024 * 1024, 'a');
  assert.equal((await bodyStart(zlib.gzipSync(big), h('gzip'))).length, MAX_BODY);
  assert.equal(await bodyStart(zlib.brotliCompressSync(Buffer.from('hi')), h('br')), 'hi');
  assert.equal(await bodyStart(Buffer.from('not gzip'), h('gzip')), '');
  assert.match(await bodyStart(zlib.gzipSync(big).subarray(0, 5000), h('gzip')), /^aaa/);
  assert.equal(await bodyStart(Buffer.from('x'), [['Content-Type', 'image/png']]), '');
});

test('hostile pages do not hang the checks', () => {
  const t0 = Date.now();
  for (const s of ['<!--', '<img src', '<link rel=', '<meta http-', '<script ', ' src=http://a', '-----BEGIN PRIVATE KEY-----']) {
    checkResponse(entry({ without: ['Content-Security-Policy'] }), s.repeat(Math.ceil(MAX_BODY / s.length)));
  }
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});

test('findings are grouped per host and stay within the limit', () => {
  const s = new FindingStore(3);
  const f = { kind: 'passive', check: 'csp', severity: 'low', title: 't', evidence: 'e', advice: 'a' };
  for (let i = 0; i < 20; i++) s.add(`https://a.example/${i}`, f, i + 1);
  s.add('https://b.example/', { ...f, severity: 'high' });
  s.add('https://b.example/', { ...f, check: 'x' });
  s.add('https://c.example/', f);
  assert.deepEqual(s.list().map((x) => [x.host, x.count, x.severity]), [['a.example', 20, 'low'], ['b.example', 1, 'high'], ['b.example', 1, 'low']]);
  assert.equal(s.list()[0].urls.length, 5);
  assert.equal(s.dropped, 1);
});

test('exports escape captured text and hide secrets', () => {
  const s = new FindingStore();
  s.add('https://a.example/<b>?token=supersecretvalue&x=1', { kind: 'passive', check: 'c', severity: 'high', title: '<img src=x onerror=1>', evidence: '</pre><script>1</script>', advice: 'a' });
  const html = toHtml(s.list(), '1.0');
  assert.ok(!html.includes('<script>') && !html.includes('<img') && !html.includes('supersecretvalue'));
  const json = JSON.parse(toJson(s.list(), '1.0'));
  assert.equal(json.hosts[0].host, 'a.example');
  assert.equal(json.hosts[0].findings[0].severity, 'high');
  assert.ok(json.hosts[0].findings[0].advice && json.hosts[0].findings[0].evidence);
  assert.equal(safeUrl('https://u:p@a.example/?q=1#frag'), 'https://a.example/?q=1');
  assert.ok(!mask('abcdefghijkl').includes('efgh'));
});

test('runs on stored traffic without sending anything, each entry once', async () => {
  let hits = 0;
  const origin = http.createServer((req, res) => { hits++; res.setHeader('content-type', 'text/html'); res.setHeader('server', 'demo/1.2.3'); res.end('<p>hi</p>'); });
  await new Promise((r) => { origin.listen(0, '127.0.0.1', r); });
  const proxy = new InterceptProxy({ ca: {}, settings: { chromeOnly: false, capture: true, historyLimit: 100 } });
  await proxy.start(0);
  const store = new FindingStore();
  const checks = new PassiveChecks(store, { lookup: (id) => proxy.history.get(id) });
  proxy.on('history', (items) => { for (const h of items) if (h.done) checks.add(proxy.history.get(h.id)); });
  const { port } = origin.address();
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${port}/`, headers: { connection: 'close' } }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  await new Promise((r) => { setTimeout(r, 300); });
  proxy.markDirty(1);
  await new Promise((r) => { setTimeout(r, 300); });
  assert.equal(hits, 1);
  assert.equal(checks.checked, 1);
  assert.deepEqual(store.list().map((f) => f.check).sort(), ['csp', 'framing', 'nosniff', 'version']);
  proxy.stop();
  origin.close();
});
