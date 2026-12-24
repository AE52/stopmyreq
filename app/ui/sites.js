// Site map and scope rules.
/* global $, call, el, set, st, hist, toast, cleanErr, copyText, showTab, selectHistory, activeTab, fmtSize, td */

let siteMap = [];
let siSel = null;            // key of the selected node
const siOpen = new Set();    // keys of open nodes
const siNodes = new Map();   // key -> node
let siVisible = [];
const TREE_ROWS = 3000;
const NODE_ROWS = 200;

const statusClass = (s) => (s === 'error' ? 'e' : `s${String(s)[0]}`);

// ---------- tree ----------

let siTimer = null;
function siteMapSoon() {
  if (activeTab() !== 'sites' || siTimer) return;
  siTimer = setTimeout(() => { siTimer = null; loadSiteMap(); }, 700);
}

async function loadSiteMap() {
  try { siteMap = await call('siteMap'); } catch (e) { return toast(cleanErr(e), 'error'); }
  siNodes.clear();
  const walk = (n, parent) => { n.parent = parent; siNodes.set(n.key, n); n.children.forEach((c) => walk(c, n)); };
  siteMap.forEach((n) => walk(n, null));
  if (siSel && !siNodes.has(siSel)) siSel = null;
  renderTree();
  renderNode();
}

function renderTree() {
  const q = $('siFilter').value.trim().toLowerCase();
  const onlyScope = $('siInScope').checked;
  const hit = new Map();
  // Keep a node if it or anything below it matches, or a parent does
  const keep = (n, above) => {
    const own = above || !q || n.key.toLowerCase().includes(q);
    let ok = own && (!onlyScope || n.inScope);
    for (const c of n.children) if (keep(c, own)) ok = true;
    hit.set(n, ok);
    return ok;
  };
  siteMap.forEach((n) => keep(n, false));

  siVisible = [];
  const add = (n, depth) => {
    if (!hit.get(n) || siVisible.length >= TREE_ROWS) return;
    siVisible.push([n, depth]);
    if (siOpen.has(n.key) || q) n.children.forEach((c) => add(c, depth + 1));
  };
  siteMap.forEach((n) => add(n, 0));

  const rows = siVisible.map(([n, depth]) => {
    const row = el('div', `tnode${depth ? '' : ' site'}${n.key === siSel ? ' sel' : ''}`);
    row.setAttribute('role', 'treeitem');
    row.style.paddingLeft = `${4 + depth * 14}px`;
    const open = siOpen.has(n.key) || !!q;
    const caret = el('span', 'caret', n.children.length ? (open ? '▼' : '▶') : '');
    caret.onclick = (e) => { e.stopPropagation(); toggleNode(n); };
    const mark = el('span', `scope-mark${n.inScope ? ' in' : n.partScope ? ' part' : ''}`);
    mark.title = n.inScope ? 'In scope' : n.partScope ? 'Partly in scope' : 'Not in scope';
    row.append(caret, mark, el('span', 'tname', n.name));
    if (n.ids.length && n.status) row.append(el('span', `st ${statusClass(n.status)}`, String(n.status)));
    row.append(el('span', 'ttype', n.ids.length ? n.type : ''), el('span', 'tcount', String(n.total)));
    row.title = n.url;
    row.onclick = () => selectNode(n.key);
    row.ondblclick = () => toggleNode(n);
    return row;
  });
  if (siVisible.length >= TREE_ROWS) rows.push(el('div', 'small-note muted', `Only the first ${TREE_ROWS} rows are shown. Use the search to narrow it down.`));
  $('siTree').replaceChildren(...rows);

  $('siEmpty').classList.toggle('hidden', siVisible.length > 0);
  $('siEmptyTitle').textContent = siteMap.length ? 'Nothing matches' : 'No sites yet';
  $('siEmptyText').textContent = !siteMap.length ? 'Use your browser as usual. The sites it talks to are listed here.'
    : onlyScope && !q ? 'No recorded site is in scope. Select a site and add it, or edit the scope rules.' : 'Try another search.';
  $('siInfo').textContent = siteMap.length ? `${siteMap.length} site${siteMap.length === 1 ? '' : 's'}` : '';
}

function toggleNode(n) {
  if (!n.children.length) return;
  if (siOpen.has(n.key)) siOpen.delete(n.key); else siOpen.add(n.key);
  renderTree();
}

function selectNode(key) {
  siSel = key;
  renderTree();
  renderNode();
  $('siTree').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

$('siTree').onkeydown = (e) => {
  const i = siVisible.findIndex(([n]) => n.key === siSel);
  const n = siVisible[i]?.[0];
  const open = n && siOpen.has(n.key);
  if (e.key === 'ArrowDown' && siVisible[i + 1]) selectNode(siVisible[i + 1][0].key);
  else if (e.key === 'ArrowUp' && siVisible[i - 1]) selectNode(siVisible[i - 1][0].key);
  else if (e.key === 'ArrowRight' && n?.children.length) { if (open) selectNode(siVisible[i + 1]?.[0].key ?? n.key); else toggleNode(n); }
  else if (e.key === 'ArrowLeft' && n) { if (open) toggleNode(n); else if (n.parent) selectNode(n.parent.key); }
  else if (e.key === 'Enter' && n) toggleNode(n);
  else return;
  e.preventDefault();
};

// ---------- selected node ----------

function allIds(n, out = []) {
  out.push(...n.ids);
  n.children.forEach((c) => allIds(c, out));
  return out;
}

function renderNode() {
  const n = siNodes.get(siSel);
  $('siDetail').classList.toggle('hidden', !n);
  $('btnSiCopy').disabled = !n;
  $('siTitle').textContent = n ? n.url : 'Nothing selected';
  if (!n) return;

  const fact = (k, ...v) => { const box = el('div', 'v'); box.append(...v); return [el('div', 'k', k), box]; };
  const codes = Object.entries(n.statuses).map(([s, c]) => { const x = el('span', `st ${statusClass(s)}`, s); x.append(el('span', 'muted', ` ×${c}`)); return x; });
  if (n.errors) { const x = el('span', 'st e', 'error'); x.append(el('span', 'muted', ` ×${n.errors}`)); codes.push(x); }
  const types = [...new Set(allIds(n).map((id) => hist.get(id)).filter(Boolean).map((h) => (h.kind === 'http' ? h.mime : h.kind === 'ws' ? 'websocket' : h.kind)).filter(Boolean))];
  $('siFacts').replaceChildren(
    ...fact('Scope', n.inScope ? 'In scope' : n.partScope ? 'Partly in scope' : 'Not in scope'),
    ...fact('Requests', String(n.total)),
    ...fact('Status', ...(codes.length ? codes : ['none'])),
    ...fact('Types', types.slice(0, 12).join(', ') || 'none'),
  );
  $('btnSiAdd').textContent = n.parent ? 'Add path to scope' : 'Add site to scope';
  $('btnSiExclude').textContent = n.parent ? 'Exclude path from scope' : 'Exclude site from scope';
  $('btnSiAdd').disabled = n.inScope;

  const ids = allIds(n).sort((a, b) => b - a);
  $('siRows').replaceChildren(...ids.slice(0, NODE_ROWS).map((id) => hist.get(id)).filter(Boolean).map((h) => {
    const tr = document.createElement('tr');
    const method = h.kind === 'ws' ? 'WS' : h.method;
    const m = el('td'); m.append(el('span', `m ${method}`, method));
    const s = el('td'); s.append(el('span', `st ${h.error ? 'e' : statusClass(h.status ?? '')}`, h.error ? 'error' : String(h.status ?? '…')));
    tr.append(td(h.id, 'id'), m, td(h.path, 'path', h.url), s, td(fmtSize(h.size), 'n'));
    tr.title = 'Open in History';
    tr.onclick = () => { showTab('history'); selectHistory(h.id, true); };
    return tr;
  }));
  $('siMore').textContent = ids.length > NODE_ROWS ? `The newest ${NODE_ROWS} of ${ids.length} requests are listed.` : '';
}

async function addToScope(url, opts) {
  try {
    const added = await call('scopeAdd', { url, ...opts });
    toast(added ? (opts?.include === false ? 'Excluded from scope' : 'Added to scope') : 'That rule is there already', 'ok');
  } catch (e) { toast(cleanErr(e), 'error'); }
}
$('btnSiAdd').onclick = () => { const n = siNodes.get(siSel); if (n) addToScope(n.url, { path: !!n.parent }); };
$('btnSiExclude').onclick = () => { const n = siNodes.get(siSel); if (n) addToScope(n.url, { include: false, path: !!n.parent }); };
$('btnSiCopy').onclick = () => siSel && copyText(siNodes.get(siSel).url);
$('btnHScope').onclick = () => { const h = hist.get(hSel); if (h) addToScope(h.url); };
$('siFilter').oninput = renderTree;
$('siInScope').onchange = renderTree;

// ---------- scope rules ----------

let scRules = [];
let scSaved = '[]';   // rules as last seen in the settings
let scSaving = false;
let scTimer = null;

function scopeView(v) {
  $('siView').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $('siMap').classList.toggle('hidden', v !== 'map');
  $('siTools').classList.toggle('hidden', v !== 'map');
  $('siInfo').classList.toggle('hidden', v !== 'map');
  $('siScope').classList.toggle('hidden', v !== 'scope');
  if (v === 'map') loadSiteMap(); else checkScope(false);
}
for (const b of $('siView').querySelectorAll('button')) b.onclick = () => scopeView(b.dataset.v);

function select(options, value, title, onchange) {
  const s = el('select');
  s.title = title;
  s.setAttribute('aria-label', title);
  for (const [v, text] of options) { const o = el('option', '', text); o.value = v; s.append(o); }
  s.value = value;
  s.onchange = () => onchange(s.value);
  return s;
}

function switchBox(checked, title, onchange) {
  const l = el('label', 'sw');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = checked;
  box.setAttribute('aria-label', title);
  box.onchange = () => onchange(box.checked);
  l.title = title;
  l.append(box, el('span', 'track'));
  return l;
}

function textBox(value, placeholder, oninput) {
  const i = el('input');
  i.type = 'text';
  i.value = value;
  i.placeholder = placeholder;
  i.setAttribute('aria-label', placeholder);
  i.spellcheck = false;
  i.oninput = () => oninput(i.value);
  return i;
}

function renderScopeRules() {
  $('scRules').replaceChildren(...scRules.map((r, i) => {
    const row = el('div', `srule${r.enabled ? '' : ' off'}`);
    const change = (k, redraw) => (v) => { r[k] = v; if (redraw) renderScopeRules(); checkScope(); };
    const kind = select([['1', 'Include'], ['', 'Exclude']], r.include ? '1' : '', 'Include or exclude', (v) => { r.include = !!v; renderScopeRules(); checkScope(); });
    kind.className = r.include ? 'kind-include' : 'kind-exclude';
    const del = el('button', 'icon-btn', '×');
    del.title = 'Remove this rule';
    del.onclick = () => { scRules.splice(i, 1); renderScopeRules(); checkScope(); };
    row.append(
      switchBox(r.enabled, 'Use this rule', change('enabled', true)), kind,
      select([['simple', 'Simple'], ['regex', 'Regex']], r.mode, 'How to read host and path', change('mode')),
      select([['any', 'Any'], ['https', 'HTTPS'], ['http', 'HTTP']], r.protocol, 'Protocol', change('protocol')),
      textBox(r.host, r.include ? 'Host' : 'Host (empty: every host)', change('host')),
      textBox(r.path, 'Path (optional)', change('path')), del, el('em', 'err-msg'),
    );
    return row;
  }));
}

let scCheck = 0;
// Shows problems and saves the rules when they are fine
function checkScope(save = true) {
  clearTimeout(scTimer);
  scTimer = setTimeout(async () => {
    const run = ++scCheck;
    const url = $('scTest').value.trim();
    let r;
    try { r = await call('scopeCheck', { rules: scRules, url }); } catch (e) { return toast(cleanErr(e), 'error'); }
    if (run !== scCheck) return;
    [...$('scRules').children].forEach((row, i) => { row.querySelector('.err-msg').textContent = r.errors[i] || ''; });
    const bad = r.errors.some(Boolean);
    $('scState').textContent = bad ? 'Not saved: fix the rules marked below' : r.empty ? 'Nothing is in scope' : `Covers ${r.hits} of ${r.total} recorded requests`;
    $('scState').className = `chip ${bad ? 'danger' : r.empty ? 'warn' : 'ok'}`;
    $('scTestResult').textContent = r.match ? 'In scope' : 'Not in scope';
    $('scTestResult').className = `chip ${r.match ? 'ok' : ''}${url ? '' : ' hidden'}`;
    if (save && !bad && JSON.stringify(scRules) !== scSaved) {
      const text = JSON.stringify(scRules);
      scSaving = true;
      try { await call('scopeSet', { rules: JSON.parse(text) }); scSaved = text; } catch (e) { toast(cleanErr(e), 'error'); }
      scSaving = false;
    }
  }, save ? 250 : 0);
}

const addRule = (include) => {
  scRules.push({ enabled: true, include, mode: 'simple', protocol: 'any', host: '', path: '' });
  renderScopeRules();
  checkScope(false);
  $('scRules').lastChild.querySelector('input[type=text]').focus();
};
$('btnScInclude').onclick = () => addRule(true);
$('btnScExclude').onclick = () => addRule(false);
$('scTest').oninput = () => checkScope(false);
$('scIntercept').onchange = (e) => set({ interceptInScope: e.target.checked });
$('scCapture').onchange = (e) => set({ captureInScope: e.target.checked });

function scopeStatus(S) {
  $('scIntercept').checked = !!S.interceptInScope;
  $('scCapture').checked = !!S.captureInScope;
  const active = (S.scopeRules || []).filter((r) => r.enabled).length;
  $('scCount').textContent = active || '';
  const now = JSON.stringify(S.scopeRules || []);
  if (now === scSaved || scSaving) return;
  // Changed somewhere else (site map, history, project file)
  scSaved = now;
  scRules = JSON.parse(now);
  renderScopeRules();
  checkScope(false);
  if (activeTab() === 'sites') loadSiteMap();
}

onStatus.push((s) => scopeStatus(s.settings));
onTab.push((name) => { if (name === 'sites') loadSiteMap(); });
window.smr.onEvent((m) => { if (m.type.startsWith('history')) siteMapSoon(); });
