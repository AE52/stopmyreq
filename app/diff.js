// Text compare by line or by word (Myers shortest edit script, with a limit on the work).
const MAX_CHARS = 1024 * 1024;  // per side
const MAX_EDITS = 1500;

function tokens(text, mode) {
  if (mode === 'word') return text.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  return text === '' ? [] : text.split('\n');
}

// Edit script for a[] -> b[] as runs of { t: 'same' | 'del' | 'add', from, n }, or null when there are too many edits
function myers(a, b) {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  let v = new Int32Array(2 * max + 3);
  const off = max + 1;
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return null;
  const ops = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d];
    const at = (k) => row[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = at(pk);
    const py = px - pk;
    while (x > px && y > py) { ops.push('same'); x--; y--; }
    if (down) { ops.push('add'); y--; } else { ops.push('del'); x--; }
  }
  while (x > 0) { ops.push('same'); x--; y--; }
  return ops.reverse();
}

// { runs: [{ t, a?: text, b?: text, la, lb, n }], added, removed, coarse, cut }
function diff(left, right, mode = 'line') {
  let a = String(left ?? '').replace(/\r\n/g, '\n');
  let b = String(right ?? '').replace(/\r\n/g, '\n');
  const cut = a.length > MAX_CHARS || b.length > MAX_CHARS;
  a = a.slice(0, MAX_CHARS);
  b = b.slice(0, MAX_CHARS);
  const ta = tokens(a, mode);
  const tb = tokens(b, mode);
  let head = 0;
  while (head < ta.length && head < tb.length && ta[head] === tb[head]) head++;
  let tail = 0;
  while (tail < ta.length - head && tail < tb.length - head && ta[ta.length - 1 - tail] === tb[tb.length - 1 - tail]) tail++;

  const midA = ta.slice(head, ta.length - tail);
  const midB = tb.slice(head, tb.length - tail);
  const ops = myers(midA, midB);
  const coarse = !ops;
  const list = ops || [...midA.map(() => 'del'), ...midB.map(() => 'add')];

  const glue = mode === 'word' ? '' : '\n';
  const runs = [];
  let ia = 0;
  let ib = 0;
  const push = (t, count) => {
    if (!count) return;
    const last = runs[runs.length - 1];
    const r = last?.t === t ? last : { t, la: ia + 1, lb: ib + 1, n: 0, parts: [] };
    if (r !== last) runs.push(r);
    for (let i = 0; i < count; i++) r.parts.push(t === 'add' ? tb[ib + i] : ta[ia + i]);
    r.n += count;
    if (t !== 'add') ia += count;
    if (t !== 'del') ib += count;
  };
  push('same', head);
  for (const t of list) push(t, 1);
  push('same', tail);

  const count = (t) => runs.filter((r) => r.t === t).reduce((s, r) => s + r.n, 0);
  return { mode, coarse, cut, added: count('add'), removed: count('del'),
    runs: runs.map(({ parts, ...r }) => ({ ...r, text: parts.join(glue) })) };
}

module.exports = { diff, MAX_CHARS };
