const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const X = require('../export');

test('curl command quotes safely', { skip: process.platform === 'win32' && 'needs sh' }, () => {
  const cmd = X.toCurl({ method: 'POST', url: 'https://api.example.com/a?b=1',
    headers: [['Host', 'api.example.com'], ['Content-Type', 'application/json'], ['X-Note', "it's"], ['Accept-Encoding', 'gzip'], ['Content-Length', '9']],
    body: Buffer.from('{"q":"x"}') });
  assert.equal(cmd, [
    "curl 'https://api.example.com/a?b=1'", '-X POST', "-H 'Content-Type: application/json'",
    "-H 'X-Note: it'\\''s'", '--compressed', `--data-raw '{"q":"x"}'`,
  ].join(' \\\n  '));
  // The shell gives back the exact values
  const out = execFileSync('sh', ['-c', `printf '%s\\n' ${cmd.replace(/^curl /, '').replace(/ \\\n {2}/g, ' ')}`]).toString();
  assert.match(out, /^X-Note: it's$/m);
});

test('curl leaves out binary bodies', () => {
  const cmd = X.toCurl({ method: 'PUT', url: 'http://h/x', headers: [], body: Buffer.from([0xff, 0x00, 0xfe]) });
  assert.match(cmd, /^# binary request body \(3 bytes\) left out\ncurl 'http:\/\/h\/x' \\\n {2}-X PUT$/);
  assert.equal(X.toCurl({ method: 'HEAD', url: 'http://h/', headers: [] }), "curl 'http://h/' \\\n  --head");
});

test('har has decoded bodies', () => {
  const har = X.toHar([{
    id: 1, ts: Date.UTC(2026, 0, 2), kind: 'http', method: 'POST', url: 'https://h/p?a=1&b=2', ms: 42,
    reqHeaders: [['Content-Type', 'text/plain']], reqBody: Buffer.from('hi'),
    status: 200, statusText: 'OK', resHeaders: [['Content-Type', 'text/html'], ['Content-Encoding', 'gzip']],
    resBody: zlib.gzipSync('<p>ok</p>'), size: 29, error: '',
  }, {
    id: 2, ts: Date.UTC(2026, 0, 2), kind: 'tunnel', method: 'CONNECT', url: 'https://x.com/', reqHeaders: [], resHeaders: [],
    status: null, error: 'KILL SWITCH',
  }], '1.2.0');
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.creator.version, '1.2.0');
  const [a, b] = har.log.entries;
  assert.equal(a.startedDateTime, '2026-01-02T00:00:00.000Z');
  assert.deepEqual(a.request.queryString, [{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
  assert.deepEqual(a.request.postData, { mimeType: 'text/plain', text: 'hi' });
  assert.equal(a.response.content.text, '<p>ok</p>');
  assert.equal(a.response.content.size, 9);
  assert.equal(b.response.status, 0);
  assert.equal(b.comment, 'KILL SWITCH, tunnel');
  JSON.stringify(har);
});
