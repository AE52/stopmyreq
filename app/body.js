// The start of a response body as text, with a limit that also holds for compressed data.
const zlib = require('zlib');

const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress,
  zstd: zlib.createZstdDecompress };
const TEXTUAL = /^text\/|json|javascript|xml|x-www-form-urlencoded/i;
const get = (headers, name) => String(headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? '');

// Decompression runs off the main thread and stops at max bytes. any: also try bodies that are not marked as text.
async function textStart(buf, headers, max, { any = false } = {}) {
  if (!buf?.length || (!any && !TEXTUAL.test(get(headers, 'content-type')))) return '';
  const enc = get(headers, 'content-encoding').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf.subarray(0, max).toString('utf8');
  const make = Object.hasOwn(DECODERS, enc) ? DECODERS[enc] : null;
  if (!make) return '';
  return new Promise((resolve) => {
    const z = make();
    const chunks = [];
    let size = 0;
    const done = () => { z.destroy(); resolve(Buffer.concat(chunks).subarray(0, max).toString('utf8')); };
    z.on('data', (c) => { chunks.push(c); size += c.length; if (size >= max) done(); });
    z.on('end', done);
    z.on('error', done); // cut or broken data: use what came out so far
    z.end(buf);
  });
}

module.exports = { textStart };
