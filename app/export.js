// History export: curl command and HAR file.
const R = require('./raw');

const SKIP_CURL = new Set(['content-length', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'accept-encoding']);
const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const header = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];

// { method, url, headers: [[k, v]], body: Buffer|string, truncated }
function toCurl({ method, url, headers, body, truncated }) {
  const parts = [`curl ${sq(url)}`];
  if (method === 'HEAD') parts.push('--head');
  else if (method !== 'GET') parts.push(`-X ${method}`);
  let host = '';
  try { host = new URL(url).host; } catch {}
  for (const [k, v] of headers) {
    const lk = k.toLowerCase();
    if (SKIP_CURL.has(lk) || (lk === 'host' && v === host)) continue;
    parts.push(`-H ${sq(`${k}: ${v}`)}`);
  }
  if (header(headers, 'accept-encoding')) parts.push('--compressed');
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  const notes = [];
  if (buf?.length) {
    const text = header(headers, 'content-encoding') ? null : R.bufToText(buf);
    if (text == null) notes.push(`# binary request body (${buf.length} bytes) left out`);
    else parts.push(`--data-raw ${sq(text)}`);
    if (truncated) notes.push('# request body was cut at 2 MB');
  }
  return [...notes, parts.join(' \\\n  ')].join('\n');
}

const nv = (pairs) => pairs.map(([name, value]) => ({ name, value: String(value) }));

function harEntry(e) {
  let query = [];
  try { query = [...new URL(e.url).searchParams].map(([name, value]) => ({ name, value })); } catch {}
  const reqType = header(e.reqHeaders, 'content-type') || '';
  const request = {
    method: e.method, url: e.url, httpVersion: 'HTTP/1.1', cookies: [], headers: nv(e.reqHeaders),
    queryString: query, headersSize: -1, bodySize: e.reqBody?.length || 0,
  };
  if (e.reqBody?.length) {
    const text = R.bufToText(e.reqBody);
    request.postData = text == null
      ? { mimeType: reqType, text: e.reqBody.toString('base64'), encoding: 'base64' }
      : { mimeType: reqType, text };
  }
  const plain = R.decodeBody(e.resBody, header(e.resHeaders, 'content-encoding'), e.resTruncated);
  const content = { size: plain?.length || 0, mimeType: header(e.resHeaders, 'content-type') || '' };
  if (plain?.length) {
    const text = R.bufToText(plain);
    if (text == null) { content.text = plain.toString('base64'); content.encoding = 'base64'; } else content.text = text;
  }
  const out = {
    startedDateTime: new Date(e.ts).toISOString(), time: e.ms || 0, request,
    response: {
      status: e.status || 0, statusText: e.statusText || '', httpVersion: 'HTTP/1.1', cookies: [],
      headers: nv(e.resHeaders), content, redirectURL: header(e.resHeaders, 'location') || '',
      headersSize: -1, bodySize: e.size || (e.status ? 0 : -1),
    },
    cache: {}, timings: { send: 0, wait: e.ms || 0, receive: 0 },
  };
  const notes = [];
  if (e.note) notes.push(e.note);
  if (e.error) notes.push(e.error);
  if (e.kind !== 'http') notes.push(e.kind);
  if (e.resTruncated || e.reqTruncated) notes.push('body cut at 2 MB');
  if (notes.length) out.comment = notes.join(', ');
  // Lets a later import tell these apart from the comment
  out._stopmyreq = { kind: e.kind, error: e.error || undefined, note: e.note || '', color: e.color || undefined, reqTruncated: e.reqTruncated || undefined, resTruncated: e.resTruncated || undefined };
  if (e.kind === 'ws' && e.messages) { // same form as in browsers
    const codes = { text: 1, binary: 2, close: 8, ping: 9, pong: 10 };
    out._webSocketMessages = e.messages.filter((m) => m.state !== 'dropped' && codes[m.type]).map((m) => ({ type: m.dir === 'in' ? 'receive' : 'send', time: m.ts / 1000,
      opcode: codes[m.type], data: m.data.toString(m.type === 'text' ? 'utf8' : 'base64') }));
  }
  return out;
}

function toHar(entries, version) {
  return { log: { version: '1.2', creator: { name: 'StopMyReq', version: version || '' }, entries: entries.map(harEntry) } };
}

module.exports = { toCurl, toHar };
