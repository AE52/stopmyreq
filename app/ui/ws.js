// Messages of a WebSocket connection in history.
(() => {
const LIMIT = 1000; // rows on screen, the newest ones

let id = null;            // history id of the shown connection
let items = new Map();    // n -> row data
let rows = new Map();     // n -> element
let sel = null;
let handshake = false;
let open = false;
let shown = null;         // details of the selected message

const STATES = { held: ['held', 'warn'], edited: ['edited', 'ok'], dropped: ['dropped', 'danger'], added: ['sent by you', ''] };

function show() {
  const ws = id != null && !handshake;
  $('wsView').classList.toggle('hidden', !ws);
  $('httpView').classList.toggle('hidden', ws);
  $('btnWsBack').classList.toggle('hidden', id == null);
}

function fill(row, m) {
  const quiet = !['text', 'binary'].includes(m.type);
  row.className = `ws-row${quiet ? ' quiet' : ''}${m.state === 'dropped' ? ' dropped' : ''}${m.n === sel ? ' sel' : ''}`;
  const dir = el('span', `dir ${m.dir}`, m.dir === 'out' ? '↑' : '↓');
  dir.title = m.dir === 'out' ? 'Browser to server' : 'Server to browser';
  const chip = STATES[m.state] ? el('span', `chip ${STATES[m.state][1]}`, STATES[m.state][0]) : el('span');
  row.replaceChildren(dir, el('span', 'wt', new Date(m.ts).toLocaleTimeString([], { hour12: false })),
    el('span', 'wtext', quiet ? `${m.type}${m.preview ? `: ${m.preview}` : ''}` : m.preview), chip, el('span', 'wsize', fmtSize(m.size) || '0 B'));
}

function put(m) {
  items.set(m.n, m);
  let row = rows.get(m.n);
  if (!row) {
    row = el('div');
    row.setAttribute('role', 'option');
    row.onclick = () => select(m.n);
    rows.set(m.n, row);
    $('wsList').append(row);
    if (rows.size > LIMIT) { const [old, r] = rows.entries().next().value; r.remove(); rows.delete(old); items.delete(old); }
  }
  fill(row, m);
}

function info(lost = 0) {
  const total = hist.get(id)?.messages ?? items.size;
  $('wsInfo').textContent = `${total}${total > rows.size ? `, newest ${rows.size} shown` : ''}${lost ? `, ${lost} older ones not kept` : ''}`;
  $('wsEmpty').classList.toggle('hidden', rows.size > 0);
  $('wsSend').classList.toggle('hidden', !open);
}

async function load(next) {
  id = next;
  sel = null;
  shown = null;
  items = new Map();
  rows = new Map();
  $('wsList').replaceChildren();
  view();
  const r = await call('messages', { id: next });
  if (id !== next) return;
  // The answer has everything that was sent before it
  items.clear();
  rows.clear();
  $('wsList').replaceChildren();
  open = r.open;
  for (const m of r.items.slice(-LIMIT)) put(m);
  info(r.lost);
  $('wsList').scrollTop = $('wsList').scrollHeight;
}

function view(orig = false) {
  $('wsVer').classList.toggle('hidden', shown?.original == null);
  $('wsVer').querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'orig') === orig));
  const m = items.get(sel);
  $('wsTitle').textContent = m ? `${m.dir === 'out' ? 'To server' : 'To browser'} · ${m.type}${m.packed ? ' · compressed' : ''}${m.frames > 1 ? ` · ${m.frames} frames` : ''}` : 'Message';
  const box = $('wsText');
  const text = shown ? (orig ? shown.original : shown.text) : '';
  box.dataset.raw = text;
  box.dataset.n = sel ?? '';
  box.replaceChildren(shown ? document.createTextNode(text) : el('span', 'placeholder', 'Select a message on the left.'));
  if (shown?.truncated && !orig) box.append(el('span', 't-note', '\n[only the first part was kept]'));
  box.scrollTop = 0;
}

async function select(n) {
  const old = sel;
  sel = n;
  for (const k of [old, n]) if (rows.has(k)) rows.get(k).classList.toggle('sel', k === n);
  rows.get(n)?.scrollIntoView({ block: 'nearest' });
  try {
    const m = await call('message', { id, n });
    if (sel === n) { shown = m; view(); }
  } catch (e) { toast(cleanErr(e), 'error'); }
}

for (const b of $('wsVer').querySelectorAll('button')) b.onclick = () => view(b.dataset.v === 'orig');
$('btnWsHandshake').onclick = () => { handshake = true; show(); };
$('btnWsBack').onclick = () => { handshake = false; show(); };

$('wsList').onkeydown = (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  e.stopPropagation(); // the request list listens too
  const keys = [...rows.keys()];
  const i = keys.indexOf(sel);
  const next = keys[i < 0 ? keys.length - 1 : i + (e.key === 'ArrowDown' ? 1 : -1)];
  if (next != null) select(next);
};

async function send() {
  try {
    await call('sendMessage', { id, dir: $('wsDir').value, binary: $('wsKind').value === 'binary', text: $('wsInput').value });
    $('wsInput').value = '';
  } catch (e) { toast(cleanErr(e), 'error'); }
}
$('btnWsSend').onclick = send;
$('wsInput').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } };

onDetail.push((d) => {
  const next = d?.kind === 'ws' && (hist.get(hSel)?.status === 101 || hist.get(hSel)?.messages) ? hSel : null;
  if (next === id) return;
  handshake = false;
  if (next == null) id = null; else load(next).catch((e) => toast(cleanErr(e), 'error'));
  show();
});

window.smr.onEvent((m) => {
  if (id == null) return;
  if (m.type === 'messages' && m.data.id === id) {
    const list = $('wsList');
    const atEnd = list.scrollTop + list.clientHeight > list.scrollHeight - 30;
    for (const it of m.data.items) {
      if (it.n === sel && items.get(it.n)?.state !== it.state) select(it.n);
      put(it);
    }
    info();
    if (atEnd) list.scrollTop = list.scrollHeight;
  } else if (m.type === 'history') {
    const h = m.data.find((x) => x.id === id);
    if (h) { open = !h.done; info(); }
  }
});
})();
