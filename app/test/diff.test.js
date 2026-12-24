const test = require('node:test');
const assert = require('node:assert');
const { diff } = require('../diff');

const shape = (r) => r.runs.map((x) => [x.t, x.text]);
// Put both sides back together from the runs
function check(a, b, mode) {
  const r = diff(a, b, mode);
  const glue = mode === 'word' ? '' : '\n';
  const side = (t) => r.runs.filter((x) => x.t === 'same' || x.t === t).map((x) => x.text).join(glue);
  assert.equal(side('del'), a);
  assert.equal(side('add'), b);
  return r;
}

test('by line', () => {
  const r = check('a\nb\nc\nd', 'a\nx\nc\nd\ne', 'line');
  assert.deepEqual(shape(r), [['same', 'a'], ['del', 'b'], ['add', 'x'], ['same', 'c\nd'], ['add', 'e']]);
  assert.equal(r.added, 2);
  assert.equal(r.removed, 1);
  assert.deepEqual([r.runs[3].la, r.runs[3].lb], [3, 3]);
});

test('by word', () => {
  const r = check('id=41; role=user', 'id=42; role=user', 'word');
  assert.deepEqual(shape(r), [['same', 'id='], ['del', '41'], ['add', '42'], ['same', '; role=user']]);
});

test('equal, empty and one-sided texts', () => {
  assert.equal(diff('same\r\ntext', 'same\ntext').added, 0);
  check('', 'a\nb', 'line');
  check('a b', '', 'word');
  assert.deepEqual(diff('', '').runs, []);
});

test('random edits always rebuild both sides', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 200; i++) {
    const make = () => Array.from({ length: rnd(30) }, () => 'abc'[rnd(3)]).join('\n');
    const a = make();
    const b = make();
    // Joining lines cannot tell "no line" from "one empty line"
    if (a && b) check(a, b, 'line');
  }
});

test('very different large texts fall back quickly', () => {
  const a = Array.from({ length: 60000 }, (_, i) => `a${i}`).join('\n');
  const b = Array.from({ length: 60000 }, (_, i) => `b${i}`).join('\n');
  const t0 = Date.now();
  const r = diff(a, b);
  assert.ok(r.coarse);
  assert.equal(r.runs.length, 2);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(diff('x'.repeat(2e6), 'y').cut);
});
