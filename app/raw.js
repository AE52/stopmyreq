// Raw HTTP text <-> structured request/response.
const zlib = require('zlib');

const BINARY_PLACEHOLDER = '[[binary body, sent unchanged]]';

function bufToText(buf) {
  if (!buf || !buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

// [[name, value], ...] from Node's rawHeaders array
function pairsFromRaw(rawHeaders) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) out.push([rawHeaders[i], rawHeaders[i + 1]]);
  return out;
}

function buildRawRequest({ method, url, headers, body }) {
  let u;
  try { u = new URL(url); } catch { return `${method} ${url} HTTP/1.1\n\n${body ?? ''}`; }
  const lines = [`${method} ${u.pathname}${u.search} HTTP/1.1`];
  let hasHost = false;
  for (const [k, v] of headers) {
    if (k.toLowerCase() === 'host') hasHost = true;
    lines.push(`${k}: ${v}`);
  }
  if (!hasHost) lines.splice(1, 0, `Host: ${u.host}`);
  return lines.join('\n') + '\n\n' + (body ?? '');
}

// The body keeps its line endings, multipart uploads need them
function splitHeadBody(raw) {
  const m = raw.match(/\r?\n\r?\n/);
  const lines = (s) => s.replace(/\r\n/g, '\n');
  if (!m) return { head: lines(raw).replace(/\n+$/, ''), body: '' };
  return { head: lines(raw.slice(0, m.index)), body: raw.slice(m.index + m[0].length) };
}

// Text editors turn \r\n into \n. Returns null if that is the only difference to the original,
// or the edited text with the line endings the original had.
function editedText(edited, original) {
  if (edited === original) return null;
  if (!original.includes('\r\n') || edited.includes('\r')) return edited;
  if (edited === original.replace(/\r\n?/g, '\n')) return null;
  if (/(^|[^\r])\n/.test(original)) return edited; // mixed, can't tell which ones were changed
  return edited.replace(/\n/g, '\r\n');
}

function parseHeaderLines(lines) {
  const headers = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new Error(`Invalid header line: ${line}`);
    headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return headers;
}

// scheme: 'https:' or 'http:', used when the target is not an absolute URL
function parseRawRequest(raw, scheme = 'https:') {
  const { head, body } = splitHeadBody(raw);
  const [first, ...rest] = head.split('\n');
  const m = first.trim().match(/^(\S+)\s+(\S+)(?:\s+HTTP\/\S+)?$/i);
  if (!m) throw new Error('First line must look like "METHOD /path HTTP/1.1"');
  const method = m[1].toUpperCase();
  const target = m[2];
  const headers = parseHeaderLines(rest);
  const host = headers.find(([k]) => k.toLowerCase() === 'host');
  let url;
  if (/^https?:\/\//i.test(target)) url = target;
  else {
    if (!host) throw new Error('Host header is required');
    url = `${scheme}//${host[1]}${target.startsWith('/') ? target : '/' + target}`;
  }
  return { method, url, headers, body };
}

function buildRawResponse({ status, statusText, headers, body }) {
  const lines = [`HTTP/1.1 ${status} ${statusText || ''}`.trimEnd()];
  for (const [k, v] of headers) lines.push(`${k}: ${v}`);
  return lines.join('\n') + '\n\n' + (body ?? '');
}

function parseRawResponse(raw) {
  const { head, body } = splitHeadBody(raw);
  const [first, ...rest] = head.split('\n');
  const m = first.trim().match(/^HTTP\/\S+\s+(\d{3})\s*(.*)$/i);
  if (!m) throw new Error('First line must look like "HTTP/1.1 200 OK"');
  return { status: Number(m[1]), statusText: m[2], headers: parseHeaderLines(rest), body };
}

const MAX_DECODED = 64 * 1024 * 1024; // a small body can unpack to gigabytes
const Z = zlib.constants;

// Undo Content-Encoding. partial: the end is missing, return what can be read. Returns null if it does not work.
function unpack(buf, encoding, partial = false, max = MAX_DECODED) {
  if (!buf || !buf.length) return buf;
  const o = { maxOutputLength: max };
  const flush = (v) => (partial ? { ...o, finishFlush: v } : o);
  const steps = String(encoding || '').toLowerCase().split(',').map((s) => s.trim()).filter((s) => s && s !== 'identity');
  try {
    for (const enc of steps.reverse()) {
      if (enc === 'gzip' || enc === 'x-gzip') buf = zlib.gunzipSync(buf, flush(Z.Z_SYNC_FLUSH));
      else if (enc === 'deflate') { try { buf = zlib.inflateSync(buf, flush(Z.Z_SYNC_FLUSH)); } catch { buf = zlib.inflateRawSync(buf, flush(Z.Z_SYNC_FLUSH)); } }
      else if (enc === 'br') buf = zlib.brotliDecompressSync(buf, flush(Z.BROTLI_OPERATION_FLUSH));
      else if (enc === 'zstd' && zlib.zstdDecompressSync) buf = zlib.zstdDecompressSync(buf, flush(Z.ZSTD_e_flush));
      else return null;
    }
    return buf;
  } catch { return null; }
}

// For display: unreadable bodies are shown as they are
const decodeBody = (buf, encoding, partial) => unpack(buf, encoding, partial) ?? buf;

// Drop a character that was cut in half at the end
function trimCut(buf) {
  for (let i = 1; i <= 3 && i <= buf.length; i++) {
    const c = buf[buf.length - i];
    if (c >= 0xc0) return buf.subarray(0, buf.length - i);
    if (c < 0x80) break;
  }
  return buf;
}

// Body text for display (decompressed, placeholder for binary)
function bodyForDisplay(buf, headers, truncated) {
  if (!buf || !buf.length) return '';
  const enc = headers.find(([k]) => k.toLowerCase() === 'content-encoding')?.[1];
  const plain = decodeBody(buf, enc, truncated);
  const text = bufToText(truncated ? trimCut(plain) : plain);
  const note = truncated ? '\n\n[... truncated]' : '';
  return text == null ? BINARY_PLACEHOLDER : text + note;
}

module.exports = {
  BINARY_PLACEHOLDER, editedText, bufToText, pairsFromRaw, buildRawRequest, parseRawRequest,
  buildRawResponse, parseRawResponse, unpack, decodeBody, bodyForDisplay,
};
