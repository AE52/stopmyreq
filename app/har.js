// HAR import. The file is read piece by piece, only one entry is parsed at a time.
const fs = require('fs');

const MAX_ENTRY = 128 * 1024 * 1024;
const MAX_BODY = 2 * 1024 * 1024;
const [QUOTE, SLASH, OPEN, CLOSE, LIST, UNLIST, COLON, COMMA] = [...'"\\{}[]:,'].map((c) => c.charCodeAt(0));

// Finds the objects in log.entries of a HAR file without parsing the rest
class EntryScanner {
  constructor(onEntry) {
    this.onEntry = onEntry;
    this.stack = [];     // { list, key } of the open objects and lists
    this.text = null;    // bytes of the current string while it may be a key
    this.inString = false;
    this.escaped = false;
    this.parts = null;   // pieces of the entry being read
    this.size = 0;
    this.depth = 0;      // open brackets inside the entry
    this.found = false;
  }

  push(chunk) {
    let from = 0; // start of the entry in this chunk
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === SLASH) this.escaped = true;
        else if (c === QUOTE) this.inString = false;
        if (this.text && this.inString && this.text.length < 50) this.text.push(c);
        continue;
      }
      if (c === QUOTE) { this.inString = true; if (!this.parts) this.text = []; continue; }
      if (this.parts) {
        if (c === OPEN || c === LIST) this.depth++;
        else if ((c === CLOSE || c === UNLIST) && --this.depth === 0) {
          this.parts.push(chunk.subarray(from, i + 1));
          const all = Buffer.concat(this.parts);
          this.parts = null;
          this.onEntry(all);
        }
        continue;
      }
      const top = this.stack[this.stack.length - 1];
      if (c === OPEN && this.stack.length === 3 && top.list && this.stack[1].key === 'entries' && this.stack[0].key === 'log') {
        this.parts = []; this.size = 0; this.depth = 1; from = i;
      } else if (c === OPEN || c === LIST) {
        this.stack.push({ list: c === LIST, key: '' });
        if (this.stack.length === 3 && c === LIST && this.stack[1].key === 'entries' && this.stack[0].key === 'log') this.found = true;
      } else if (c === CLOSE || c === UNLIST) this.stack.pop();
      else if (c === COLON && top && !top.list) top.key = Buffer.from(this.text || []).toString();
      else if (c === COMMA && top) top.key = '';
    }
    if (this.parts) {
      const rest = chunk.subarray(from);
      this.parts.push(rest);
      this.size += rest.length;
      if (this.size > MAX_ENTRY) throw new Error('An entry of the HAR file is too big');
    }
  }
}

const str = (v) => (v == null ? '' : String(v));
const pairs = (list) => (Array.isArray(list) ? list : []).filter((h) => h && h.name && !String(h.name).startsWith(':')).map((h) => [str(h.name), str(h.value)]);
const cut = (b) => (b.length > MAX_BODY ? Buffer.from(b.subarray(0, MAX_BODY)) : b);

function bodyOf(part, encoding) {
  if (part == null || part === '') return Buffer.alloc(0);
  return Buffer.from(String(part), encoding === 'base64' ? 'base64' : 'utf8');
}

// HAR entry -> fields of a history entry
function fromHar(h) {
  const { request: q, response: p } = h || {};
  if (!q?.url || !/^(https?|wss?):/i.test(q.url)) throw new Error('No URL');
  const url = new URL(q.url);
  url.hash = '';
  const own = h._stopmyreq || {};
  const ws = Array.isArray(h._webSocketMessages) || /^wss?:$/.test(url.protocol) || h._resourceType === 'websocket';
  const reqHeaders = pairs(q.headers);
  if (!reqHeaders.some(([k]) => k.toLowerCase() === 'host')) reqHeaders.unshift(['Host', url.host]);
  const post = q.postData || {};
  let sent = bodyOf(post.text, post.encoding);
  if (!sent.length && Array.isArray(post.params) && post.params.length) sent = Buffer.from(new URLSearchParams(post.params.map((x) => [str(x?.name), str(x?.value)])).toString());
  const content = p?.content || {};
  const got = bodyOf(content.text, content.encoding);
  const status = Number.isInteger(p?.status) && p.status >= 100 && p.status <= 999 ? p.status : null;
  // The text in a HAR file is already unpacked
  const resHeaders = pairs(p?.headers).filter(([k]) => k.toLowerCase() !== 'content-encoding');
  const time = Date.parse(h.startedDateTime);
  const size = [content.size, p?.bodySize, got.length].find((n) => Number.isFinite(n) && n > 0) || 0;
  const e = {
    ts: Number.isFinite(time) ? time : Date.now(), kind: own.kind === 'tunnel' ? 'tunnel' : ws ? 'ws' : 'http', method: str(q.method).toUpperCase() || 'GET',
    url: ws ? url.href.replace(/^http/, 'ws') : url.href, reqHeaders, reqBody: cut(sent), reqTruncated: sent.length > MAX_BODY || !!own.reqTruncated,
    status, statusText: str(p?.statusText), resHeaders, resBody: cut(got), resTruncated: got.length > MAX_BODY || !!own.resTruncated, size,
    error: str(own.error || (status ? '' : p?._error || h._error || 'No response in the HAR file')), note: str(own.note ?? (h._stopmyreq ? '' : h.comment)).slice(0, 5000), color: str(own.color),
  };
  if (Number.isFinite(h.time)) e.ms = Math.max(0, Math.round(h.time));
  if (ws) {
    e.messages = (h._webSocketMessages || []).slice(-5000).map((m, i) => {
      const type = { 1: 'text', 2: 'binary', 8: 'close', 9: 'ping', 10: 'pong' }[m?.opcode] || 'text';
      const data = Buffer.from(str(m?.data), type === 'text' ? 'utf8' : 'base64');
      return { n: i + 1, ts: Math.round((Number(m?.time) || 0) * 1000) || e.ts, dir: m?.type === 'receive' ? 'in' : 'out', type, size: data.length, data: cut(data), truncated: data.length > MAX_BODY,
        unread: false, packed: false, frames: 1, state: '' };
    });
    e.messageSeq = e.messages.length;
    e.messageBytes = e.messages.reduce((n, m) => n + m.data.length, 0);
  }
  return e;
}

// Calls onEntry(fields) for every request in the file. Returns { count, skipped, cut }
async function readHar(file, onEntry) {
  let count = 0;
  let skipped = 0;
  const scan = new EntryScanner((bytes) => {
    let e;
    try { e = fromHar(JSON.parse(bytes.toString('utf8'))); } catch { skipped++; return; }
    onEntry(e);
    count++;
  });
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) scan.push(chunk);
  if (!scan.found) throw new Error('This is not a HAR file');
  return { count, skipped, cut: scan.stack.length > 0 || !!scan.parts };
}

module.exports = { readHar };
