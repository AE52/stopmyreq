const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { apply, detect, runChain, listOps } = require('../convert');

const run = (id, s) => apply(id, Buffer.from(s)).toString();
const first = (s) => detect(s)[0]?.op;

test('encode and decode are the reverse of each other', () => {
  const samples = ['hello world', 'a=1&b=<ü>"\'', 'şifre 🙂\nline', ''];
  for (const s of samples) {
    for (const x of ['base64', 'base64url', 'hex', 'url', 'html']) assert.equal(run(`${x}-decode`, run(`${x}-encode`, s)), s, `${x}: ${s}`);
    assert.equal(run('url-decode', run('url-encode-all', s)), s);
    assert.equal(apply('gunzip', apply('gzip', Buffer.from(s))).toString(), s);
  }
});

test('known values', () => {
  assert.equal(run('url-encode', 'a b&c/ü'), 'a%20b%26c%2F%C3%BC');
  assert.equal(run('url-decode', 'a+b%2Fc'), 'a b/c');
  assert.equal(run('html-decode', '&lt;b&gt; &#39;&#x41;&unknown; &euro;'), "<b> 'A&unknown; €");
  assert.equal(run('base64url-encode', '??>>'), 'Pz8-Pg');
  assert.equal(run('hex-decode', '68:65 6c-6c 0x6f'), 'hello');
  assert.equal(run('md5', 'abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(run('sha1', 'abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(run('sha256', 'abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

const jwt = (h, p, s = 'c2ln') => `${Buffer.from(JSON.stringify(h)).toString('base64url')}.${Buffer.from(JSON.stringify(p)).toString('base64url')}.${s}`;

test('JWT is shown but never called valid', () => {
  const out = run('jwt-decode', jwt({ alg: 'HS256' }, { sub: '7', exp: 1700000000 }));
  assert.match(out, /"alg": "HS256"/);
  assert.match(out, /exp: 2023-11-14T22:13:20/);
  assert.match(out, /signature is not checked/);
  assert.match(run('jwt-decode', jwt({ alg: 'none' }, {}, '')), /no signature/);
  assert.throws(() => run('jwt-decode', 'a.b.c'), /not JSON/);
});

test('errors are clear and stop the chain', () => {
  assert.throws(() => run('base64-decode', 'a*b'), /Not valid Base64/);
  assert.throws(() => run('hex-decode', 'abc'), /even number/);
  assert.throws(() => run('url-decode', '%zz'), /Broken escape/);
  assert.throws(() => run('nope', 'x'), /Unknown step/);
  const r = runChain('abc', ['hex-decode', 'md5']);
  assert.equal(r.results.length, 1);
  assert.ok(r.failed);
});

test('bytes survive between steps and gzip cannot blow up', () => {
  const r = runChain('hello', ['gzip', 'base64-encode', 'base64-decode', 'gunzip']);
  assert.ok(r.results[0].binary);
  assert.equal(r.results[3].text, 'hello');
  const bomb = zlib.gzipSync(Buffer.alloc(30 * 1024 * 1024)).toString('base64');
  assert.match(runChain(bomb, ['base64-decode', 'gunzip']).results[1].error, /larger than 8 MB/);
});

test('likely encodings are found', () => {
  assert.equal(first('hello%20world%21'), 'url-decode');
  assert.equal(first('&lt;p&gt;hi&lt;/p&gt;'), 'html-decode');
  assert.equal(first(Buffer.from('{"user":"ada"}').toString('base64')), 'base64-decode');
  assert.equal(first(Buffer.from('a > b and c > d ? yes').toString('base64url')), 'base64url-decode');
  assert.equal(first(Buffer.from('user=ada').toString('hex')), 'hex-decode');
  assert.equal(first(jwt({ alg: 'HS256' }, { a: 1 })), 'jwt-decode');
  assert.equal(first(zlib.gzipSync('x').toString('base64')), 'base64-decode');
  assert.equal(detect(zlib.gzipSync('x'))[0].op, 'gunzip');
  assert.equal(runChain(zlib.gzipSync('a b').toString('base64'), ['base64-decode']).suggest[0].op, 'gunzip');
});

test('plain text is not called encoded', () => {
  for (const s of ['hello world', 'username', 'Mozilla/5.0 (Macintosh)', '12345678', 'internationalization', 'AT&T; 100%', '']) {
    assert.deepEqual(detect(s).filter((d) => d.op), [], s);
  }
  assert.match(detect('900150983cd24fb0d6963f7d28e17f72')[0].reason, /MD5/);
});

test('every step has a name and a group', () => {
  for (const o of listOps()) assert.ok(o.id && o.name && ['Decode', 'Encode', 'Hash'].includes(o.group));
});
