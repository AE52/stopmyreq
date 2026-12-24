const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { searchHistory } = require('../search');

const entry = (id, more) => ({ id, method: 'GET', url: `https://a.com/${id}`, reqHeaders: [['X-Req', `r${id}`]], reqBody: null,
  status: 200, statusText: 'OK', resHeaders: [['Content-Type', 'text/plain']], resBody: Buffer.from(`body ${id}`), ...more });
const list = [
  entry(1, { reqBody: Buffer.from('Password=x') }),
  entry(2, { resBody: zlib.gzipSync('needle ığdır'), resHeaders: [['Content-Encoding', 'gzip']] }),
  entry(3, { status: null, statusText: '', resHeaders: [], resBody: null, note: 'check the needle' }),
  entry(4, { resBody: Buffer.from([0xff, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0xfe]) }),
  entry(5, { messages: [{ data: Buffer.from('{"needle":1}') }] }),
];
const find = (q) => searchHistory(list, q);

test('headers, bodies, or both', async () => {
  assert.deepEqual(await find({ text: 'x-req: r2', where: 'headers' }), [2]);
  assert.deepEqual(await find({ text: 'x-req: r2', where: 'bodies' }), []);
  assert.deepEqual(await find({ text: 'needle', where: 'bodies' }), [2, 4, 5]);
  assert.deepEqual(await find({ text: 'needle' }), [2, 3, 4, 5]);
  assert.deepEqual(await find({ text: 'ığdır' }), [2]);
});

test('case and regex', async () => {
  assert.deepEqual(await find({ text: 'password', where: 'bodies' }), [1]);
  assert.deepEqual(await find({ text: 'password', matchCase: true }), []);
  assert.deepEqual(await find({ text: '^body [1-3]$', regex: true }), [1]);
  assert.deepEqual(await find({ text: 'a.com/.', where: 'headers' }), []);
  await assert.rejects(find({ text: '(', regex: true }), /Invalid regular expression/);
});

test('a search can be cancelled and a slow pattern is stopped', async () => {
  const many = Array.from({ length: 300 }, (_, i) => entry(i, { resBody: Buffer.alloc(300000, 97) }));
  assert.equal(await searchHistory(many, { text: 'zz' }, () => true), null);
  await assert.rejects(searchHistory([entry(1, { resBody: Buffer.from(`${'a'.repeat(50)}!`) })], { text: '(a+)+$', regex: true }), /too long/);
});
