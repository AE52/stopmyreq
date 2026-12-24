// Token randomness test: character, bit and order statistics with a plain summary.
// It can find tokens that are clearly not random. It can not prove that tokens are safe.
const MAX_TOKENS = 20000;
const MAX_LENGTH = 512;
const MAX_WORK = 2_000_000; // characters in the bit test

// How many tokens each kind of result needs
const NEED = { any: 100, characters: 500, bits: 2000 };

const HEX = '0123456789abcdef';
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const ALPHABETS = [
  ['decimal digits', '0123456789'],
  ['hex', HEX],
  ['hex, upper case', HEX.toUpperCase()],
  ['lower case letters and digits', 'abcdefghijklmnopqrstuvwxyz0123456789'],
  ['upper case letters and digits', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
  ['letters and digits', B62],
  ['Base64URL', `${B62}-_`],
  ['Base64', `${B62}+/`],
];

const log2 = Math.log2;
// Standard normal tail, two sided (Abramowitz and Stegun 7.1.26)
function pValue(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  return Math.min(1, Math.max(0, t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-x * x)));
}
// Chi-square to a normal score (Wilson and Hilferty)
const chiScore = (chi, df) => (Math.cbrt(chi / df) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
// Score a result has to pass when `tests` are done at once, so chance alone rarely fails one (1 in 1000 for the whole group)
function limitFor(tests) {
  const want = 0.001 / Math.max(1, tests);
  let lo = 0; let hi = 12;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (pValue(mid) > want) lo = mid; else hi = mid; }
  return hi;
}

function parseTokens(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/);
  return list.map((s) => String(s).trim().slice(0, MAX_LENGTH)).filter(Boolean).slice(0, MAX_TOKENS);
}

const clean = (s) => s.replace(/=+$/, '');

function columnStats(tokens, len) {
  const cols = [];
  for (let p = 0; p < len; p++) {
    const m = new Map();
    for (const t of tokens) m.set(t[p], (m.get(t[p]) || 0) + 1);
    let h = 0;
    for (const c of m.values()) h -= (c / tokens.length) * log2(c / tokens.length);
    // Small samples show too little entropy, add the usual correction, but never more than the symbols allow
    h = Math.min(log2(m.size), h + (m.size - 1) / (2 * Math.LN2 * tokens.length));
    cols.push({ pos: p + 1, distinct: m.size, entropy: h, counts: m });
  }
  return cols;
}

// Which characters this column can have: the whole alphabet, or a smaller set the column clearly keeps to (UUID version, for example)
function columnSet(col, alphabet, n) {
  // With n samples an even alphabet would leave about size*(1-1/size)^n characters unseen
  const missing = alphabet.length * (1 - 1 / alphabet.length) ** n;
  return missing < 0.001 ? col.distinct : alphabet.length;
}

function toBits(tokens, len, alphabet) {
  const per = log2(alphabet.length);
  if (!Number.isInteger(per)) return null;
  // Base64 values follow A-Z a-z 0-9, hex values follow 0-f
  const value = new Map([...alphabet].map((c, i) => [c, i]));
  const rows = tokens.map((t) => {
    const bits = new Uint8Array(len * per);
    for (let i = 0; i < len; i++) for (let b = 0; b < per; b++) bits[i * per + b] = (value.get(t[i]) >> (per - 1 - b)) & 1;
    return bits;
  });
  return { per, rows, width: len * per };
}

function bitStats({ rows, width }) {
  const n = rows.length;
  const ones = new Float64Array(width);
  for (const r of rows) for (let i = 0; i < width; i++) ones[i] += r[i];
  const varying = [];
  for (let i = 0; i < width; i++) if (ones[i] && ones[i] !== n) varying.push(i);
  const limit = limitFor(varying.length);
  const score = (hits, total) => (2 * hits - total) / Math.sqrt(total);
  const biased = varying.filter((i) => Math.abs(score(ones[i], n)) > limit);
  // Same as the bit next to it, and same as in the token before. How often that should happen follows from how the bits lean.
  const linked = (same, total, p, q) => { const e = p * q + (1 - p) * (1 - q); return Math.abs(same - total * e) / Math.sqrt(total * e * (1 - e)) > limit; };
  let near = 0; let before = 0;
  for (let k = 0; k < varying.length; k++) {
    let same = 0; let prev = 0;
    const i = varying[k];
    const j = varying[k + 1];
    for (let r = 0; r < n; r++) {
      if (j !== undefined && rows[r][i] === rows[r][j]) same++;
      if (r && rows[r][i] === rows[r - 1][i]) prev++;
    }
    if (j !== undefined && linked(same, n, ones[i] / n, ones[j] / n)) near++;
    if (linked(prev, n - 1, ones[i] / n, ones[i] / n)) before++;
  }
  return { width, fixed: width - varying.length, varying: varying.length, biased: biased.length, near, before,
    // The smallest lean away from 50% that this many tokens can show
    smallest: limit / (2 * Math.sqrt(n)) };
}

// Counters and clocks: does the value mostly go up (or down) from one token to the next?
function orderStats(tokens) {
  let up = 0; let down = 0;
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] > tokens[i - 1]) up++;
    else if (tokens[i] < tokens[i - 1]) down++;
  }
  const n = up + down;
  // Up and down take turns in random data, so the spread is smaller than for coin flips: (n+1)/12
  const z = n > 1 ? (up - n / 2) / Math.sqrt((n + 2) / 12) : 0;
  return { up, down, share: n ? Math.max(up, down) / n : 0, z };
}

function analyse(input) {
  const all = parseTokens(input);
  const total = all.length;
  const out = { total, need: NEED, findings: [], characters: null, bits: null, order: null };
  const say = (level, text) => out.findings.push({ level, text });
  if (!total) return { ...out, verdict: 'none', headline: 'No tokens yet', summary: 'Collect tokens or paste a list, one per line.' };

  const unique = new Set(all).size;
  out.unique = unique;
  const byLength = new Map();
  for (const t of all) { const l = clean(t).length; byLength.set(l, (byLength.get(l) || 0) + 1); }
  const [len, count] = [...byLength].sort((a, b) => b[1] - a[1])[0];
  const tokens = all.map(clean).filter((t) => t.length === len);
  const n = tokens.length;
  Object.assign(out, { length: len, lengths: byLength.size, used: n });

  // Repeats and order are clear with few tokens already
  let bad = false;
  if (total >= 10 && unique < total) {
    bad = true;
    say('bad', `${total - unique} of ${total} tokens are repeats of an earlier one.`);
  }
  if (total >= 20) {
    const o = out.order = orderStats(tokens);
    if (n >= 20 && Math.abs(o.z) > limitFor(1)) {
      bad = true;
      say('bad', `${Math.round(o.share * 100)}% of the tokens are ${o.up > o.down ? 'larger' : 'smaller'} than the one before. That looks like a counter or a clock. (This only means something if the list is in the order the tokens were made.)`);
    }
  }
  if (n < NEED.any) {
    return { ...out, verdict: bad ? 'weak' : 'few',
      headline: bad ? 'Clearly not random' : 'Too few tokens for a result',
      summary: `${n} usable tokens. The test needs at least ${NEED.any} of the same length, ${NEED.characters} for the character test and ${NEED.bits.toLocaleString('en-US')} for the bit test.` };
  }
  if (count < total * 0.9) say('note', `The tokens have ${byLength.size} different lengths. Only the ${n} tokens with ${len} characters are used.`);

  // ---------- characters ----------
  const cols = columnStats(tokens, len);
  // Only places that change count, so the dashes of a UUID are not part of its alphabet
  const moving = cols.filter((c) => c.distinct > 1);
  const used = new Set(moving.flatMap((c) => [...c.counts.keys()]));
  const [name, alphabet] = ALPHABETS.find(([, set]) => [...used].every((c) => set.includes(c))) || ['mixed characters', [...used].sort().join('')];

  let uneven = 0;
  const limit = limitFor(moving.length);
  const enough = n >= Math.max(NEED.characters, alphabet.length * 5);
  for (const c of moving) {
    c.size = columnSet(c, alphabet, n);
    if (enough && c.size > 1) {
      const want = n / c.size;
      let chi = (c.size - c.distinct) * want;
      for (const k of c.counts.values()) chi += (k - want) ** 2 / want;
      c.uneven = chiScore(chi, c.size - 1) > limit;
      if (c.uneven) uneven++;
    }
  }
  const entropy = moving.reduce((s, c) => s + c.entropy, 0);
  out.characters = { alphabet: name, size: alphabet.length, fixed: len - moving.length, moving: moving.length, uneven: enough ? uneven : null,
    need: Math.max(NEED.characters, alphabet.length * 5), entropy,
    columns: cols.map((c) => ({ pos: c.pos, distinct: c.distinct, entropy: Math.round(c.entropy * 100) / 100, uneven: !!c.uneven })), max: log2(alphabet.length) };
  if (out.characters.fixed) say('note', `${out.characters.fixed} of ${len} characters never change.`);
  if (enough && uneven) say(uneven > moving.length / 4 ? 'bad' : 'warn', `${uneven} of ${moving.length} changing characters are not evenly spread. Some values come up too often.`);

  // ---------- bits ----------
  if (n >= NEED.bits) {
    const places = moving.slice(0, Math.floor(MAX_WORK / n));
    const cut = tokens.map((t) => places.map((c) => t[c.pos - 1]).join(''));
    const bits = toBits(cut, places.length, alphabet);
    if (places.length < moving.length) say('note', `The bit test looks at the first ${places.length} changing characters.`);
    if (!bits) out.bitsNote = `The bit test is left out: ${alphabet.length} different characters do not map to whole bits.`;
    else {
      const b = out.bits = bitStats(bits);
      if (b.biased) say(b.biased > b.varying / 4 ? 'bad' : 'warn', `${b.biased} of ${b.varying} changing bits lean to 0 or 1.`);
      if (b.near) say('warn', `${b.near} pairs of neighbouring bits are linked to each other.`);
      if (b.before) say('bad', `${b.before} of ${b.varying} changing bits depend on the token before.`);
    }
  } else out.bitsNote = `The bit test needs ${NEED.bits.toLocaleString('en-US')} tokens of the same length, there are ${n.toLocaleString('en-US')}.`;

  // ---------- summary ----------
  const levels = new Set(out.findings.map((f) => f.level));
  const small = entropy < 64;
  if (small) say(entropy < 40 ? 'bad' : 'warn', `At most about ${Math.floor(entropy)} bits change from token to token. Session tokens should have at least 64, better 128.`);
  if (levels.has('bad') || entropy < 40) {
    return { ...out, verdict: 'weak', headline: 'Clearly not random enough', summary: 'The points below are very unlikely to be chance. Make tokens with a secure random generator.' };
  }
  if (levels.has('warn') || small) return { ...out, verdict: 'doubt', headline: 'Something looks off', summary: 'Look at the points below, and test again with more tokens.' };
  const full = out.bits && enough;
  return { ...out, verdict: full ? 'clean' : 'part',
    headline: full ? 'No problem found' : enough ? 'No problem found in the character test' : 'No obvious problem found',
    summary: `${full ? `With ${n.toLocaleString('en-US')} tokens the bit test can see a bit that leans about ${(out.bits.smallest * 100).toFixed(1)} points or more away from 50%. ` : n < NEED.bits || !enough ? 'More tokens are needed for a full result. ' : 'The bit test does not fit these characters, so only the characters were tested. '}This does not prove that the tokens can't be guessed: a hash of a counter looks just as random.` };
}

module.exports = { analyse, parseTokens, pValue, limitFor, NEED, MAX_TOKENS };
