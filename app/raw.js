// Ham HTTP metni <-> yapılandırılmış istek/yanıt dönüşümleri.
const zlib = require('zlib');

const BINARY_PLACEHOLDER = '[[binary gövde — değiştirilmeden gönderilir]]';

function bufToText(buf) {
  if (!buf || !buf.length) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

// [[ad, değer], ...] — Node rawHeaders dizisinden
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

function splitHeadBody(raw) {
  const norm = raw.replace(/\r\n/g, '\n');
  const idx = norm.indexOf('\n\n');
  if (idx < 0) return { head: norm.replace(/\n+$/, ''), body: '' };
  return { head: norm.slice(0, idx), body: norm.slice(idx + 2) };
}

function parseHeaderLines(lines) {
  const headers = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i <= 0) throw new Error(`Geçersiz başlık satırı: ${line}`);
    headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return headers;
}

// scheme: 'https:' / 'http:' — hedef mutlak URL değilse kullanılır
function parseRawRequest(raw, scheme = 'https:') {
  const { head, body } = splitHeadBody(raw);
  const [first, ...rest] = head.split('\n');
  const m = first.trim().match(/^(\S+)\s+(\S+)(?:\s+HTTP\/\S+)?$/i);
  if (!m) throw new Error('İlk satır "METHOD /yol HTTP/1.1" biçiminde olmalı');
  const method = m[1].toUpperCase();
  const target = m[2];
  const headers = parseHeaderLines(rest);
  const host = headers.find(([k]) => k.toLowerCase() === 'host');
  let url;
  if (/^https?:\/\//i.test(target)) url = target;
  else {
    if (!host) throw new Error('Host başlığı gerekli');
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
  if (!m) throw new Error('İlk satır "HTTP/1.1 200 OK" biçiminde olmalı');
  return { status: Number(m[1]), statusText: m[2], headers: parseHeaderLines(rest), body };
}

function decodeBody(buf, encoding) {
  if (!buf || !buf.length) return buf;
  const enc = String(encoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') { try { return zlib.inflateSync(buf); } catch { return zlib.inflateRawSync(buf); } }
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
    if (enc === 'zstd' && zlib.zstdDecompressSync) return zlib.zstdDecompressSync(buf);
  } catch { /* olduğu gibi göster */ }
  return buf;
}

// Görüntülemek için gövde metni (sıkıştırma açılır, binary ise yer tutucu)
function bodyForDisplay(buf, headers, truncated) {
  if (!buf || !buf.length) return '';
  const enc = headers.find(([k]) => k.toLowerCase() === 'content-encoding')?.[1];
  const plain = decodeBody(buf, enc);
  const text = bufToText(plain);
  const note = truncated ? '\n\n[... kesildi]' : '';
  return text == null ? BINARY_PLACEHOLDER : text + note;
}

module.exports = {
  BINARY_PLACEHOLDER, bufToText, pairsFromRaw, buildRawRequest, parseRawRequest,
  buildRawResponse, parseRawResponse, decodeBody, bodyForDisplay,
};
