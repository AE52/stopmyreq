// Project files: history, scope, rules and more in one file.
//
// gzip, one JSON object per line, so big histories are written and read piece by piece:
//   { format, version, app, saved, lastId }
//   { section, data }        scope, rules, and whatever other features store; unknown sections are kept
//   { entry }                a request, bodies in base64
//   { message }              WebSocket message of the entry above it
//   { end: true, entries }   missing if the file was cut
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const FORMAT = 'stopmyreq-project';
const VERSION = 1;
const MAX_LINE = 100 * 1024 * 1024;
const MAX_BODY = 2 * 1024 * 1024;
const KINDS = ['http', 'ws', 'tunnel'];
const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
const STATES = ['', 'edited', 'dropped', 'added'];

const b64 = (b) => (b?.length ? b.toString('base64') : undefined);

function packEntry(e) {
  const { id, ts, kind, method, url, status, statusText, reqHeaders, resHeaders, size, ms, error, edited, process, note, color,
    reqTruncated, resTruncated, changes, messagesLost, messageSeq, done } = e;
  const side = (o) => o && { ...o, body: b64(o.body) };
  return { id, ts, kind, method, url, status, statusText, reqHeaders, resHeaders, size, ms, error, edited, process, note, color, done,
    reqTruncated, resTruncated, changes, messagesLost, messageSeq, reqBody: b64(e.reqBody), resBody: b64(e.resBody),
    origReq: side(e.origReq), origRes: side(e.origRes) };
}

function* lines({ app, sections, entries }) {
  const line = (o) => {
    const text = JSON.stringify(o);
    if (text.length > MAX_LINE) throw new Error(`${o.section ? `"${o.section}" is` : 'A request is'} too big for a project file`);
    return `${text}\n`;
  };
  yield line({ format: FORMAT, version: VERSION, app, saved: new Date().toISOString(), lastId: entries.at(-1)?.id || 0 });
  for (const [section, data] of Object.entries(sections)) if (data !== undefined) yield line({ section, data });
  for (const e of entries) {
    yield line({ entry: packEntry(e) });
    for (const m of [...(e.messages || [])]) yield line({ message: { ...m, data: b64(m.data), original: b64(m.original), edited: !!m.original } });
  }
  yield line({ end: true, entries: entries.length });
}

// Writes next to the file first, so a failed save never destroys the old one
async function saveProject(file, project) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    await pipeline(Readable.from(lines(project), { objectMode: true, highWaterMark: 1 }), zlib.createGzip(), fs.createWriteStream(tmp, { mode: 0o600 }));
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
  return { entries: project.entries.length };
}

// ---------- reading: the file may come from someone else, so take only what has the right type ----------

const str = (v, max = 1e6) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? v : 0);
const pairs = (v) => (Array.isArray(v) ? v.filter((p) => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string').map(([k, x]) => [k, x]) : []);
const status = (v) => (Number.isInteger(v) && v >= 100 && v <= 999 ? v : null);
const body = (v, max = MAX_BODY) => {
  if (typeof v !== 'string') return null;
  const b = Buffer.from(v, 'base64');
  return b.length > max ? Buffer.from(b.subarray(0, max)) : b;
};

function readEntry(v) {
  if (!v || typeof v !== 'object' || typeof v.url !== 'string') return null;
  const e = {
    id: Number.isSafeInteger(v.id) && v.id > 0 ? v.id : 0, ts: num(v.ts), kind: KINDS.includes(v.kind) ? v.kind : 'http',
    method: str(v.method, 100) || 'GET', url: v.url, status: status(v.status), statusText: str(v.statusText), reqHeaders: pairs(v.reqHeaders), resHeaders: pairs(v.resHeaders),
    size: num(v.size), error: str(v.error), edited: !!v.edited, process: str(v.process, 500), note: str(v.note, 5000), color: COLORS.includes(v.color) ? v.color : '',
    reqTruncated: !!v.reqTruncated, resTruncated: !!v.resTruncated, reqBody: body(v.reqBody), resBody: body(v.resBody), done: true,
  };
  if (Number.isFinite(v.ms)) e.ms = v.ms;
  if (!v.done && !e.error) e.error = 'Not finished when the project was saved';
  if (Array.isArray(v.changes)) e.changes = v.changes.slice(0, 1000).map((c) => ({ index: num(c?.index), name: str(c?.name, 200), count: num(c?.count), error: c?.error ? str(c.error) : undefined }));
  if (v.origReq) e.origReq = { method: str(v.origReq.method, 100), url: str(v.origReq.url), headers: pairs(v.origReq.headers), body: body(v.origReq.body), truncated: !!v.origReq.truncated };
  if (v.origRes) e.origRes = { status: status(v.origRes.status), statusText: str(v.origRes.statusText), headers: pairs(v.origRes.headers), body: body(v.origRes.body), truncated: !!v.origRes.truncated };
  if (e.kind === 'ws') Object.assign(e, { messages: [], messageBytes: 0, messageSeq: num(v.messageSeq), messagesLost: num(v.messagesLost) });
  return e;
}

function readMessage(v, n) {
  const data = body(v?.data) || Buffer.alloc(0);
  return { n, ts: num(v?.ts), dir: v?.dir === 'in' ? 'in' : 'out', type: str(v?.type, 20) || 'text', size: num(v?.size), data,
    ...(v?.edited ? { original: body(v.original) || Buffer.alloc(0) } : {}),
    truncated: !!v?.truncated, unread: !!v?.unread, packed: !!v?.packed, frames: num(v?.frames) || 1, state: STATES.includes(v?.state) ? v.state : 'dropped' };
}

// Text stream -> lines
function splitLines() {
  const decoder = new StringDecoder('utf8');
  let rest = [];
  let size = 0;
  return new Transform({
    readableObjectMode: true,
    readableHighWaterMark: 1,
    transform(chunk, _enc, done) {
      const parts = decoder.write(chunk).split('\n');
      for (let i = 0; i < parts.length - 1; i++) { rest.push(parts[i]); this.push(rest.join('') || ' '); rest = []; size = 0; }
      const last = parts[parts.length - 1];
      rest.push(last);
      size += last.length;
      done(size > MAX_LINE ? new Error('The file is damaged') : null);
    },
    flush(done) { const last = rest.join(''); if (last) this.push(last); done(); },
  });
}

// store: { add(entry), grow(entry, bytes) } keeps the entries and drops the oldest ones past its limits.
// Returns { header, sections }.
async function readProject(file, store) {
  let header = null;
  let ended = false;
  let entry = null;
  let lastId = 0;
  let count = 0; // messages of the entry
  const sections = {};
  const onLine = (text) => {
    if (!text.trim()) return;
    let o;
    try { o = JSON.parse(text); } catch { throw new Error(header ? 'The file is damaged' : 'This is not a StopMyReq project file'); }
    if (!header) {
      if (o?.format !== FORMAT) throw new Error('This is not a StopMyReq project file');
      if (!(o.version >= 1)) throw new Error('The file is damaged');
      if (o.version > VERSION) throw new Error('This project was saved by a newer version of StopMyReq');
      header = { app: str(o.app, 50), saved: str(o.saved, 50) };
    } else if (typeof o?.section === 'string') Object.defineProperty(sections, o.section, { value: o.data, enumerable: true, configurable: true });
    else if (o?.entry) {
      entry = readEntry(o.entry);
      if (!entry) return;
      if (entry.id <= lastId) entry.id = lastId + 1; // ids have to go up
      lastId = entry.id;
      count = 0;
      store.add(entry);
    } else if (o?.message && entry?.messages) {
      const m = readMessage(o.message, ++count);
      entry.messages.push(m);
      entry.messageSeq = Math.max(entry.messageSeq, m.n);
      store.grow(entry, m.data.length + (m.original?.length || 0));
    } else if (o?.end) ended = true;
  };
  try {
    await pipeline(fs.createReadStream(file), zlib.createGunzip(), splitLines(), async (src) => { for await (const l of src) onLine(l); });
  } catch (e) {
    if (/^Z_/.test(e.code || '')) throw new Error(header ? 'The file is damaged or not complete' : 'This is not a StopMyReq project file');
    throw e;
  }
  if (!header) throw new Error('This is not a StopMyReq project file');
  if (!ended) throw new Error('The file is not complete');
  return { header, sections };
}

module.exports = { saveProject, readProject, COLORS };
