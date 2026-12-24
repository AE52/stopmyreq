const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const R = require('../raw');

test('request round trip', () => {
  const raw = R.buildRawRequest({ method: 'POST', url: 'https://api.example.com/v1/items?x=1',
    headers: [['Content-Type', 'application/json'], ['X-A', 'b']], body: '{"a":1}' });
  assert.match(raw, /^POST \/v1\/items\?x=1 HTTP\/1.1\nHost: api.example.com\n/);
  const p = R.parseRawRequest(raw);
  assert.equal(p.method, 'POST');
  assert.equal(p.url, 'https://api.example.com/v1/items?x=1');
  assert.equal(p.body, '{"a":1}');
  assert.deepEqual(p.headers.find(([k]) => k === 'X-A'), ['X-A', 'b']);
});

test('request uses the given scheme and accepts CRLF', () => {
  const p = R.parseRawRequest('get /a HTTP/1.1\r\nHost: localhost:8080\r\n\r\nhi', 'http:');
  assert.equal(p.method, 'GET');
  assert.equal(p.url, 'http://localhost:8080/a');
  assert.equal(p.body, 'hi');
});

test('request errors', () => {
  assert.throws(() => R.parseRawRequest('nonsense'), /First line/);
  assert.throws(() => R.parseRawRequest('GET / HTTP/1.1\n\n'), /Host header/);
  assert.throws(() => R.parseRawRequest('GET / HTTP/1.1\nHost: a\nbroken\n\n'), /Invalid header/);
});

test('response round trip', () => {
  const raw = R.buildRawResponse({ status: 404, statusText: 'Not Found', headers: [['A', '1']], body: 'nope' });
  assert.deepEqual(R.parseRawResponse(raw), { status: 404, statusText: 'Not Found', headers: [['A', '1']], body: 'nope' });
});

test('bodies are decoded for display', () => {
  const text = 'hello '.repeat(50);
  assert.equal(R.bodyForDisplay(zlib.gzipSync(text), [['Content-Encoding', 'gzip']]), text);
  assert.equal(R.bodyForDisplay(zlib.brotliCompressSync(text), [['content-encoding', 'br']]), text);
  assert.equal(R.bodyForDisplay(Buffer.from([0xff, 0xfe, 0x00, 0x81]), []), R.BINARY_PLACEHOLDER);
  assert.equal(R.bodyForDisplay(Buffer.from('abc'), [], true), 'abc\n\n[... truncated]');
});

test('a cut body still shows the part that is there', () => {
  const zlib = require('zlib');
  const text = Array.from({ length: 5000 }, (_, i) => `satır ${i * 7919}`).join('\n');
  for (const [enc, fn] of [['gzip', zlib.gzipSync], ['deflate', zlib.deflateSync], ['br', zlib.brotliCompressSync]]) {
    const packed = fn(text);
    const shown = R.bodyForDisplay(packed.subarray(0, packed.length >> 1), [['Content-Encoding', enc]], true);
    assert.match(shown, /^satır 0\nsatır 7919\n/, enc);
    assert.match(shown, /\[\.\.\. truncated\]$/, enc);
  }
  const cut = Buffer.from('aş').subarray(0, 2);
  assert.equal(R.bodyForDisplay(cut, [], true), 'a\n\n[... truncated]');
});

test('decoding is limited and handles more than one encoding', () => {
  const zlib = require('zlib');
  const twice = zlib.brotliCompressSync(zlib.gzipSync('hi'));
  assert.equal(R.unpack(twice, 'gzip, br').toString(), 'hi');
  assert.equal(R.unpack(Buffer.from('plain'), 'gzip'), null);
  assert.equal(R.unpack(Buffer.from('x'), 'unknown'), null);
  const bomb = zlib.gzipSync(Buffer.alloc(80 * 1024 * 1024));
  assert.equal(R.unpack(bomb, 'gzip'), null);
});

test('line endings of a body survive an editor', () => {
  const original = '--x\r\nA: 1\r\n\r\nfile\r\n--x--\r\n';
  const shown = original.replace(/\r\n/g, '\n'); // what a textarea gives back
  assert.equal(R.editedText(shown, original), null);
  assert.equal(R.editedText(shown.replace('file', 'data'), original), original.replace('file', 'data'));
  assert.equal(R.editedText('a\nb', 'a\nc'), 'a\nb');
  assert.equal(R.parseRawRequest(`POST / HTTP/1.1\r\nHost: a\r\n\r\n${original}`).body, original);
});
