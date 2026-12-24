// Converter: a chain of small steps on bytes, and guesses about how a text is encoded.
const crypto = require('crypto');
const zlib = require('zlib');
const { bufToText } = require('./raw');

const MAX_INPUT = 4 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024; // also stops small gzip data from growing without end
const MAX_STEPS = 20;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', euro: '€', pound: '£', yen: '¥', cent: '¢' };

const text = (buf) => {
  const t = bufToText(buf);
  if (t == null) throw new Error('This step needs text, but the input is binary');
  return t;
};
const compact = (buf) => text(buf).replace(/\s+/g, '');

function fromBase64(s, url) {
  const re = url ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
  if (!re.test(s)) throw new Error(`Not valid ${url ? 'Base64URL' : 'Base64'}`);
  if (s.replace(/=+$/, '').length % 4 === 1) throw new Error('The length is wrong, some characters are missing');
  return Buffer.from(s, url ? 'base64url' : 'base64');
}

function fromHex(s) {
  const h = s.replace(/0x|\\x|[:,-]/gi, '');
  if (!/^[0-9a-f]*$/i.test(h)) throw new Error('Not valid hex');
  if (h.length % 2) throw new Error('Hex needs an even number of digits');
  return Buffer.from(h, 'hex');
}

// Decodes byte by byte, so escapes that are not UTF-8 survive
function urlDecode(s) {
  const out = [];
  const src = Buffer.from(s.replace(/\+/g, ' '));
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== 0x25) { out.push(src[i]); continue; }
    const h = src.toString('latin1', i + 1, i + 3);
    if (!/^[0-9a-f]{2}$/i.test(h)) throw new Error(`Broken escape at character ${i + 1}`);
    out.push(parseInt(h, 16));
    i += 2;
  }
  return Buffer.from(out);
}

function htmlDecode(s) {
  return s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

const DATE_CLAIMS = ['exp', 'iat', 'nbf', 'auth_time'];

function jwtDecode(s) {
  const parts = s.replace(/^Bearer\s+/i, '').trim().split('.');
  if (parts.length !== 3) throw new Error('A JWT has three parts split by dots');
  let head; let body;
  try {
    head = JSON.parse(fromBase64(parts[0], true).toString('utf8'));
    body = JSON.parse(fromBase64(parts[1], true).toString('utf8'));
  } catch { throw new Error('The header or payload is not JSON'); }
  const lines = [JSON.stringify(head, null, 2), '', JSON.stringify(body, null, 2), ''];
  for (const k of DATE_CLAIMS) {
    const d = new Date(Number(body?.[k]) * 1000);
    if (typeof body?.[k] === 'number' && !Number.isNaN(d.getTime())) lines.push(`${k}: ${d.toISOString()}`);
  }
  lines.push(parts[2] ? 'The signature is not checked.' : 'There is no signature.');
  return lines.join('\n');
}

const unzip = (fn) => (b) => {
  try { return fn(b, { maxOutputLength: MAX_OUTPUT }); } catch (e) {
    throw new Error(e.code === 'ERR_BUFFER_TOO_LARGE' ? 'The result is larger than 8 MB' : 'Not valid compressed data');
  }
};
const hash = (name) => (b) => crypto.createHash(name).update(b).digest('hex');
const percent = (b) => [...b].map((x) => `%${x.toString(16).toUpperCase().padStart(2, '0')}`).join('');

const OPS = [
  { id: 'url-decode', group: 'Decode', name: 'URL decode (+ as space)', run: (b) => urlDecode(text(b)) },
  { id: 'html-decode', group: 'Decode', name: 'HTML decode', run: (b) => htmlDecode(text(b)) },
  { id: 'base64-decode', group: 'Decode', name: 'Base64 decode', run: (b) => fromBase64(compact(b), false) },
  { id: 'base64url-decode', group: 'Decode', name: 'Base64URL decode', run: (b) => fromBase64(compact(b), true) },
  { id: 'hex-decode', group: 'Decode', name: 'Hex decode', run: (b) => fromHex(compact(b)) },
  { id: 'gunzip', group: 'Decode', name: 'Gzip decompress', run: unzip(zlib.gunzipSync) },
  { id: 'jwt-decode', group: 'Decode', name: 'JWT decode', run: (b) => jwtDecode(text(b)) },
  { id: 'url-encode', group: 'Encode', name: 'URL encode', run: (b) => encodeURIComponent(text(b)) },
  { id: 'url-encode-all', group: 'Encode', name: 'URL encode every byte', run: percent },
  { id: 'html-encode', group: 'Encode', name: 'HTML encode', run: (b) => text(b).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) },
  { id: 'base64-encode', group: 'Encode', name: 'Base64 encode', run: (b) => b.toString('base64') },
  { id: 'base64url-encode', group: 'Encode', name: 'Base64URL encode', run: (b) => b.toString('base64url') },
  { id: 'hex-encode', group: 'Encode', name: 'Hex encode', run: (b) => b.toString('hex') },
  { id: 'gzip', group: 'Encode', name: 'Gzip compress', run: (b) => zlib.gzipSync(b) },
  { id: 'md5', group: 'Hash', name: 'MD5', run: hash('md5') },
  { id: 'sha1', group: 'Hash', name: 'SHA-1', run: hash('sha1') },
  { id: 'sha256', group: 'Hash', name: 'SHA-256', run: hash('sha256') },
  { id: 'sha384', group: 'Hash', name: 'SHA-384', run: hash('sha384') },
  { id: 'sha512', group: 'Hash', name: 'SHA-512', run: hash('sha512') },
];
const BY_ID = new Map(OPS.map((o) => [o.id, o]));

function apply(id, buf) {
  const op = BY_ID.get(id);
  if (!op) throw new Error(`Unknown step: ${id}`);
  const out = op.run(buf);
  const b = Buffer.isBuffer(out) ? out : Buffer.from(out, 'utf8');
  if (b.length > MAX_OUTPUT) throw new Error('The result is larger than 8 MB');
  return b;
}

// ---------- guesses ----------

// Mostly letters, digits, spaces and common marks: a decoded value that a person could read
function readable(buf) {
  const t = bufToText(buf);
  if (!t || /[\u0000-\u0008\u000e-\u001f\u007f\ufffd]/.test(t)) return false;
  const chars = [...t];
  return chars.filter((c) => /[\p{L}\p{N}\s.,:;/@_\-"'{}[\]=&?<>]/u.test(c)).length / chars.length > 0.85;
}
const isGzip = (b) => b.length > 10 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 8;

// Likely encodings, best first: [{ op, reason }]
function detect(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  if (!buf.length || buf.length > MAX_INPUT) return [];
  if (isGzip(buf)) return [{ op: 'gunzip', reason: 'Starts like gzip data' }];
  const t = bufToText(buf);
  if (t == null) return [];
  const s = t.trim();
  const out = [];
  const works = (id) => { try { return apply(id, Buffer.from(s)); } catch { return null; } };

  if (/^(Bearer\s+)?ey[\w-]+\.ey[\w-]+\.[\w-]*$/i.test(s) && works('jwt-decode')) return [{ op: 'jwt-decode', reason: 'Three parts with a JSON header' }];
  if (/%[0-9a-f]{2}/i.test(s) && works('url-decode')) out.push({ op: 'url-decode', reason: 'Has %XX escapes' });
  if (/&(#\d+|#x[0-9a-f]+|[a-z]{2,8});/i.test(s) && htmlDecode(s) !== s) out.push({ op: 'html-decode', reason: 'Has HTML entities' });

  const hex = s.replace(/\s+/g, '');
  if (/^(0x)?([0-9a-f]{2}[:,-]?){4,}$/i.test(hex)) {
    const b = works('hex-decode');
    if (b && (readable(b) || isGzip(b))) out.push({ op: 'hex-decode', reason: isGzip(b) ? 'Hex of gzip data' : 'Hex of readable text' });
    else {
      const name = { 32: 'MD5', 40: 'SHA-1', 64: 'SHA-256', 96: 'SHA-384', 128: 'SHA-512' }[hex.length];
      if (name && /^[0-9a-f]+$/i.test(hex)) out.push({ op: null, reason: `Same length as ${name}. A hash can't be decoded.` });
    }
  }
  if (hex.length >= 8 && !out.length) {
    for (const [id, re, name] of [['base64-decode', /^[A-Za-z0-9+/]+={0,2}$/, 'Base64'], ['base64url-decode', /^[A-Za-z0-9_-]+={0,2}$/, 'Base64URL']]) {
      if (!re.test(hex)) continue;
      const b = works(id);
      if (b && (readable(b) || isGzip(b))) { out.push({ op: id, reason: isGzip(b) ? `${name} of gzip data` : `${name} of readable text` }); break; }
    }
  }
  return out;
}

// ---------- chain ----------

function show(buf) {
  const t = bufToText(buf);
  if (t != null) return { text: t, binary: false, size: buf.length };
  const rows = [];
  for (let i = 0; i < Math.min(buf.length, 4096); i += 16) {
    const part = buf.subarray(i, i + 16);
    rows.push(`${i.toString(16).padStart(6, '0')}  ${part.toString('hex').replace(/../g, '$& ').padEnd(48)} ${part.toString('latin1').replace(/[^\x20-\x7e]/g, '.')}`);
  }
  if (buf.length > 4096) rows.push(`[first 4 KB of ${buf.length} bytes]`);
  return { text: rows.join('\n'), binary: true, size: buf.length };
}

// Runs the steps in order and stops at the first one that fails
function runChain(input, steps) {
  let buf = Buffer.from(String(input ?? ''), 'utf8');
  if (buf.length > MAX_INPUT) throw new Error('The input is larger than 4 MB');
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) throw new Error(`Use at most ${MAX_STEPS} steps`);
  const results = [];
  for (const id of steps) {
    try { buf = apply(id, buf); results.push(show(buf)); }
    catch (e) { results.push({ error: e.message }); break; }
  }
  const failed = !!results.at(-1)?.error;
  return { results, failed, suggest: failed || steps.length >= MAX_STEPS ? [] : detect(buf) };
}

const listOps = () => OPS.map(({ id, group, name }) => ({ id, group, name }));

module.exports = { apply, detect, runChain, listOps, MAX_STEPS };
