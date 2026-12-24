const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { RepeaterStore, MAX_SENDS, MAX_RESPONSE, MAX_TOTAL } = require('../repeater');
const { Tools } = require('../tools');
const { InterceptProxy } = require('../proxy');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-rt-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = () => path.join(dir, `r${++n}.json`);
const sent = (raw, response = `HTTP/1.1 200 OK\n\n${raw}`) => ({ raw, scheme: 'http:', response, status: 200, ms: 1, size: 2 });

test('tabs keep their name, text and sends between restarts', () => {
  const f = file();
  const a = new RepeaterStore(f);
  const first = a.active;
  a.update(first, { name: ' Login ', raw: 'GET /one HTTP/1.1', scheme: 'http:', follow: true });
  a.record(first, sent('GET /one HTTP/1.1'));
  a.add({ raw: 'POST /two HTTP/1.1' });
  a.flush();
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);

  const b = new RepeaterStore(f);
  assert.deepEqual(b.tabs.map((t) => t.name), ['Login', '']);
  assert.equal(b.get(b.active).raw, 'POST /two HTTP/1.1');
  const v = b.view(b.tabs[0]);
  assert.equal(v.scheme, 'http:');
  assert.ok(v.follow);
  assert.equal(v.count, 1);
  assert.match(v.current.response, /GET \/one/);
});

test('changes are saved without a quit', async () => {
  const f = file();
  const a = new RepeaterStore(f);
  a.update(a.active, { name: 'kept' });
  await new Promise((r) => { setTimeout(r, 900); });
  assert.equal(new RepeaterStore(f).tabs[0].name, 'kept');
});

test('a damaged file is set aside, not overwritten', () => {
  const f = file();
  fs.writeFileSync(f, '{"tabs": [');
  const a = new RepeaterStore(f);
  assert.equal(a.tabs.length, 1);
  assert.ok(fs.existsSync(`${f}.bad`));
});

test('back and forward through sends, with the unsent text at the end', () => {
  const s = new RepeaterStore();
  const id = s.active;
  for (const x of ['a', 'b', 'c']) { s.update(id, { raw: x }); s.record(id, sent(x)); }
  s.update(id, { raw: 'draft' });
  assert.equal(s.step(id, -1).raw, 'b');
  assert.equal(s.step(id, -1).raw, 'a');
  assert.equal(s.step(id, -1).raw, 'a');
  assert.match(s.step(id, 1).current.response, /b$/);
  assert.equal(s.step(id, 1).raw, 'c');
  const end = s.step(id, 1);
  assert.equal(end.raw, 'draft');
  assert.equal(end.current, null);
  assert.equal(end.hasNext, false);
  assert.equal(s.step(id, -1).raw, 'c');
  assert.equal(s.pair(id).a.text.slice(-1), 'b');
});

test('text typed while waiting for the answer is not lost', () => {
  const s = new RepeaterStore();
  s.update(s.active, { raw: 'newer' });
  const v = s.record(s.active, sent('older'));
  assert.equal(v.raw, 'older');
  assert.ok(v.hasNext);
  assert.equal(s.step(s.active, 1).raw, 'newer');
});

test('send history stays within its limits', () => {
  const s = new RepeaterStore();
  const id = s.active;
  for (let i = 0; i < MAX_SENDS + 5; i++) s.record(id, sent(`r${i}`));
  assert.equal(s.get(id).sends.length, MAX_SENDS);
  assert.equal(s.get(id).sends[0].raw, 'r5');
  for (let i = 0; i < 45; i++) s.record(id, sent('big', 'x'.repeat(MAX_RESPONSE + 10)));
  const total = s.get(id).sends.reduce((k, x) => k + x.raw.length + x.response.length, 0);
  assert.ok(total <= MAX_TOTAL);
  assert.match(s.get(id).sends.at(-1).response, /truncated\]$/);
});

test('closing the last tab leaves a blank one', () => {
  const s = new RepeaterStore();
  const st = s.close(s.active);
  assert.equal(st.tabs.length, 1);
  assert.match(st.tab.raw, /^GET \/ HTTP/);
  s.add({ raw: 'x', name: 'x' });
  assert.equal(s.duplicate(s.active).tab.name, 'x copy');
});

test('sending through the app records the answer or the error', async () => {
  const origin = http.createServer((req, res) => res.end(`path ${req.url}`));
  await new Promise((r) => { origin.listen(0, '127.0.0.1', r); });
  const { port } = origin.address();
  const tools = new Tools({ dir, proxy: new InterceptProxy({ ca: {}, settings: {} }) });
  const id = tools.handle({ cmd: 'rtState' }).active;
  const raw = `GET /hi HTTP/1.1\nHost: 127.0.0.1:${port}\n\n`;
  const v = await tools.handle({ cmd: 'rtSend', id, raw, scheme: 'http:' });
  assert.equal(v.current.status, 200);
  assert.match(v.current.response, /path \/hi$/);
  await new Promise((r) => { origin.close(r); origin.closeAllConnections(); });
  const bad = await tools.handle({ cmd: 'rtSend', id, raw, scheme: 'http:' });
  assert.ok(bad.current.error);
  assert.equal(bad.count, 2);
  tools.close();
});
