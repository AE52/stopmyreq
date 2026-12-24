// Search, filters, notes and colours in history.
(() => {
const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
const TYPES = {
  html: ['HTML', /html/], json: ['JSON', /json/], xml: ['XML', /xml/], script: ['Script', /javascript|ecmascript|wasm/], css: ['CSS', /css/],
  image: ['Image', /^image\//], font: ['Font', /^(font\/|application\/.*font)/], media: ['Audio, video', /^(audio|video)\//],
  text: ['Plain text', /^text\/(plain|csv|event-stream)/], form: ['Form', /x-www-form-urlencoded|multipart/],
};

let hits = null;        // Set of ids found in headers or bodies, null when there is no such search
let listTest = null;    // test for "in the list"
let searchTimer = null;
let searchRun = 0;
let searchState = '';   // 'busy', an error text, or ''
const fresh = new Set(); // changed since the search ran

const typeOf = (h) => {
  if (h.kind === 'ws') return 'ws';
  if (h.kind === 'tunnel') return 'tunnel';
  return Object.keys(TYPES).find((k) => TYPES[k][1].test(h.mime)) || (h.mime ? 'other' : 'none');
};

function options(box, list) {
  const old = box.value;
  box.replaceChildren(...list.map(([v, text]) => { const o = el('option', '', text); o.value = v; return o; }));
  box.value = list.some(([v]) => v === old) ? old : '';
}
options($('hType'), [['', 'Any'], ...Object.entries(TYPES).map(([k, [t]]) => [k, t]), ['ws', 'WebSocket'], ['tunnel', 'Tunnel'], ['other', 'Other'], ['none', 'No type']]);
options($('hColor'), [['', 'Any'], ...COLORS.map((c) => [c, c[0].toUpperCase() + c.slice(1)]), ['none', 'None']]);
options($('hMethod'), [['', 'Any']]);

const sizeOf = (id) => { const v = $(id).value; return v === '' ? null : Number(v) * 1024; };

function extraMatch(h) {
  if ($('hMethod').value && (h.kind === 'ws' ? 'WS' : h.method) !== $('hMethod').value) return false;
  if ($('hType').value && typeOf(h) !== $('hType').value) return false;
  const min = sizeOf('hMin');
  const max = sizeOf('hMax');
  if (min != null && h.size < min) return false;
  if (max != null && h.size > max) return false;
  if ($('hColor').value && (h.color || 'none') !== $('hColor').value) return false;
  if ($('hInScope').checked && !h.inScope) return false;
  if ($('hNoted').checked && !h.note) return false;
  if ($('hChanged').checked && !h.edited) return false;
  if (hits) return hits.has(h.id);
  return !listTest || listTest(`${h.method} ${h.url} ${h.status ?? ''} ${h.mime} ${h.process} ${h.note}`);
}

function filterCount() {
  const on = ['hMethod', 'hType', 'hMin', 'hMax', 'hColor'].filter((id) => $(id).value !== '').length
    + ['hInScope', 'hNoted', 'hChanged'].filter((id) => $(id).checked).length;
  $('hFilterCount').textContent = on || '';
  $('btnFilters').classList.toggle('active', on > 0);
}

// ---------- search ----------

const pressed = (id) => $(id).getAttribute('aria-pressed') === 'true';
const query = () => ({ text: $('hFilter').value, where: $('hWhere').value, regex: pressed('hRegex'), matchCase: pressed('hCase') });

function startSearch(wait = 0) {
  clearTimeout(searchTimer);
  const run = ++searchRun;
  const q = query();
  $('hFilterClear').classList.toggle('hidden', !q.text);
  $('hFilter').classList.remove('invalid');
  $('hFilter').title = '';
  searchState = '';
  listTest = null;
  if (!q.text || q.where === 'list') {
    hits = null;
    const text = q.text.trim();
    if (text) {
      try {
        const re = new RegExp(q.regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), q.matchCase ? '' : 'i');
        listTest = (s) => re.test(s);
      } catch (e) { searchError(e.message); }
    }
    return refilter();
  }
  searchState = 'busy';
  searchTimer = setTimeout(async () => {
    try {
      fresh.clear();
      const ids = await call('historySearch', { query: q });
      if (run !== searchRun || !ids) return;
      hits = new Set(ids);
      searchState = '';
    } catch (e) {
      if (run !== searchRun) return;
      hits = new Set();
      searchError(cleanErr(e));
    }
    refilter();
    if (fresh.size) searchFresh();
  }, wait);
}

function searchError(text) {
  searchState = text.replace(/^(SyntaxError: )?Invalid regular expression: (\/.*\/\w*: )?/s, '');
  $('hFilter').classList.add('invalid');
  $('hFilter').title = searchState;
}

// Look into requests that came in or changed while a search is on
let freshTimer = null;
function searchFresh() {
  if (freshTimer) return;
  freshTimer = setTimeout(async () => {
    freshTimer = null;
    if (!hits || searchState) return;
    const run = searchRun;
    const ids = [...fresh];
    fresh.clear();
    try {
      const found = await call('historySearch', { query: query(), ids });
      if (run !== searchRun || !found) return;
      for (const id of ids) hits.delete(id);
      for (const id of found) hits.add(id);
      refilter();
    } catch { /* shown by the full search */ }
  }, 400);
}

function clearSearch() { $('hFilter').value = ''; startSearch(); }

$('hFilter').oninput = () => startSearch(250);
$('hFilterClear').onclick = () => { clearSearch(); $('hFilter').focus(); };
$('hWhere').onchange = () => startSearch();
for (const id of ['hRegex', 'hCase']) $(id).onclick = () => { $(id).setAttribute('aria-pressed', String(!pressed(id))); startSearch(); };

$('btnFilters').onclick = () => {
  const open = $('hFilters').classList.toggle('hidden');
  $('btnFilters').setAttribute('aria-expanded', String(!open));
};
for (const id of ['hMethod', 'hType', 'hMin', 'hMax', 'hColor', 'hInScope', 'hNoted', 'hChanged']) $(id).addEventListener('input', () => { filterCount(); refilter(); });
$('btnFiltersReset').onclick = () => {
  for (const id of ['hMethod', 'hType', 'hMin', 'hMax', 'hColor']) $(id).value = '';
  for (const id of ['hInScope', 'hNoted', 'hChanged']) $(id).checked = false;
  filterCount();
  refilter();
};

function emptyText() {
  const [title, text] = !hist.size ? ['No requests yet', 'Use your browser as usual. Requests will show up here.']
    : searchState === 'busy' ? ['Searching…', '']
      : searchState ? ['The search does not work', searchState] : ['Nothing matches', 'Change the search or the filters to see more.'];
  $('hEmptyTitle').textContent = title;
  $('hEmptyText').textContent = text;
}

// ---------- notes and colours ----------

const annotate = (patch) => { if (hSel != null) call('annotate', { id: hSel, ...patch }).catch((e) => toast(cleanErr(e), 'error')); };

for (const c of ['', ...COLORS]) {
  const b = el('button', 'swatch');
  b.dataset.color = c;
  b.title = c ? c[0].toUpperCase() + c.slice(1) : 'No colour';
  b.setAttribute('aria-label', b.title);
  b.onclick = () => annotate({ color: c });
  $('hColors').append(b);
}

let noteFor = null; // id the note box belongs to
let noteTimer = null;
function saveNote() {
  clearTimeout(noteTimer);
  noteTimer = null;
  const h = hist.get(noteFor);
  if (h && $('hNote').value !== h.note) call('annotate', { id: noteFor, note: $('hNote').value }).catch((e) => toast(cleanErr(e), 'error'));
}
$('hNote').oninput = () => { clearTimeout(noteTimer); noteTimer = setTimeout(saveNote, 500); };
$('hNote').onchange = saveNote;
$('hNote').onkeydown = (e) => { if (e.key === 'Enter' || e.key === 'Escape') $('hNote').blur(); };

function renderNoteBar() {
  const h = hist.get(hSel);
  $('hBar').classList.toggle('hidden', !h);
  if (noteFor !== hSel) {
    if (noteTimer) saveNote();
    noteFor = hSel;
    $('hNote').value = h?.note || '';
  } else if (h && document.activeElement !== $('hNote') && !noteTimer) $('hNote').value = h.note;
  if (!h) return;
  $('hBarId').textContent = `#${h.id}`;
  for (const b of $('hColors').children) b.classList.toggle('on', b.dataset.color === h.color);
  $('btnHScope').textContent = h.inScope ? 'In scope' : 'Add to scope';
  $('btnHScope').disabled = h.inScope;
}

window.smr.onEvent((m) => {
  if (m.type !== 'history') return;
  const methods = [...new Set([...hist.values()].map((h) => (h.kind === 'ws' ? 'WS' : h.method)))].sort();
  if (methods.length !== $('hMethod').options.length - 1) options($('hMethod'), [['', 'Any'], ...methods.map((x) => [x, x])]);
  if (!hits) return;
  for (const h of m.data) if (h.done) fresh.add(h.id);
  searchFresh();
});

// Used by the other files
Object.assign(window, { extraMatch, emptyText, renderNoteBar, clearSearch });
})();
