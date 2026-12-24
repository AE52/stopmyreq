const test = require('node:test');
const assert = require('node:assert');
const { buildSiteMap } = require('../sitemap');
const { Scope } = require('../scope');

let id = 0;
const item = (url, more) => ({ id: ++id, url, kind: 'http', status: 200, mime: 'text/html', error: '', ...more });
const find = (nodes, ...names) => names.reduce((list, n, i) => {
  const node = list.find((x) => x.name === n);
  return i === names.length - 1 ? node : node.children;
}, nodes);

test('groups by site and path, with status and type', () => {
  const map = buildSiteMap([
    item('https://b.com/api/users?page=1', { mime: 'application/json' }),
    item('https://b.com/api/users?page=2', { mime: 'application/json', status: 500 }),
    item('https://b.com/'),
    item('wss://b.com/live', { kind: 'ws', status: 101 }),
    item('http://a.com:8080/x', { status: null, error: 'boom' }),
    item('https://c.com/', { kind: 'tunnel' }),
    item('not a url'),
  ], new Scope([{ host: 'b.com', path: '/api' }]));
  assert.deepEqual(map.map((s) => s.name), ['http://a.com:8080', 'https://b.com', 'https://c.com']);
  const users = find(map, 'https://b.com', 'api', 'users');
  assert.equal(users.total, 2);
  assert.equal(users.url, 'https://b.com/api/users');
  assert.equal(users.status, 500);
  assert.equal(users.type, 'application/json');
  assert.ok(users.inScope);
  const b = map[1];
  assert.equal(b.total, 4);
  assert.deepEqual(b.statuses, { 101: 1, 200: 2, 500: 1 });
  assert.ok(!b.inScope && b.partScope);
  assert.equal(find(map, 'https://b.com', 'live').type, 'websocket');
  assert.equal(find(map, 'http://a.com:8080', 'x').status, 'error');
  assert.equal(map[2].ids.length, 1);
});

test('odd names and very deep paths are fine', () => {
  const map = buildSiteMap([item(`https://a.com/__proto__/constructor/${'x/'.repeat(5000)}`), item('https://a.com//b/')], new Scope([]));
  assert.equal(map[0].total, 2);
  assert.equal(find(map, 'https://a.com', '__proto__', 'constructor').total, 1);
  assert.doesNotThrow(() => JSON.stringify(map));
});
