// Search in the headers and bodies of recorded requests.
const R = require('./raw');
const { guarded } = require('./guard');

const WHERE = ['headers', 'bodies', 'all'];
const head = (first, headers) => `${first}\n${headers.map(([k, v]) => `${k}: ${v}`).join('\n')}`;
const encoding = (headers) => headers.find(([k]) => k.toLowerCase() === 'content-encoding')?.[1];

function bodyText(buf, headers, cut) {
  if (!buf?.length) return '';
  const plain = R.decodeBody(buf, encoding(headers), cut);
  return R.bufToText(plain) ?? plain.toString('latin1');
}

// Texts of an entry, made one by one so big bodies are only unpacked when nothing matched before
function* texts(e, where) {
  if (where !== 'bodies') {
    yield head(`${e.method} ${e.url}`, e.reqHeaders);
    if (e.status != null) yield head(`${e.status} ${e.statusText}`, e.resHeaders);
  }
  if (where !== 'headers') {
    yield bodyText(e.reqBody, e.reqHeaders, e.reqTruncated);
    yield bodyText(e.resBody, e.resHeaders, e.resTruncated);
    for (const m of e.messages || []) yield R.bufToText(m.data) ?? m.data.toString('latin1');
  }
  if (where === 'all') { yield e.note || ''; yield e.error || ''; }
}

function matcher({ text, regex, matchCase }) {
  const re = new RegExp(regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), `m${matchCase ? '' : 'i'}`);
  return (s) => re.test(s);
}

// Returns the ids of matching entries. Works in short steps so traffic keeps flowing. cancelled(): stop and return null.
async function searchHistory(entries, query, cancelled = () => false) {
  const where = WHERE.includes(query.where) ? query.where : 'all';
  const test = matcher(query);
  const ids = [];
  let t0 = Date.now();
  for (const e of entries) {
    if (guarded(() => { for (const t of texts(e, where)) if (t && test(t)) return true; return false; }, 2000)) ids.push(e.id);
    if (Date.now() - t0 > 12) {
      await new Promise((r) => setImmediate(r));
      if (cancelled()) return null;
      t0 = Date.now();
    }
  }
  return ids;
}

module.exports = { searchHistory };
