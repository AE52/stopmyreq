const $ = (id) => document.getElementById(id);
const call = (cmd, extra) => window.smr.call(cmd, extra);
const STATIC_RE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css|js|mjs|map)(\?|#|$)/i;

const IS_MAC = window.smr.platform === 'darwin';
document.body.classList.add(IS_MAC ? 'mac' : 'win');

let st = { settings: {} };
const queue = new Map();
const edits = new Map();
let qSel = null;
const hist = new Map();
const hRows = new Map();
let hSel = null;
let hStatusFilter = '';

// Feature files add functions here
const onStatus = []; // called with every status
const onTab = [];    // called with the name of the opened tab
const onDetail = []; // called with the details of the selected request

// ---------- helpers ----------

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function splitUrl(url) {
  try { const u = new URL(url); return [u.host, u.pathname + u.search]; } catch { return ['', url]; }
}

function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function fmtShortcut(acc) {
  if (!acc) return '';
  if (!IS_MAC) return acc.replace(/CommandOrControl|CmdOrCtrl|Command|Cmd|Control/gi, 'Ctrl');
  const map = { commandorcontrol: '⌘', cmdorctrl: '⌘', command: '⌘', cmd: '⌘', control: '⌃', ctrl: '⌃',
    shift: '⇧', alt: '⌥', option: '⌥', enter: '↵', return: '↵' };
  return acc.split('+').map((k) => map[k.toLowerCase()] ?? k.toUpperCase()).join('');
}

const cleanErr = (e) => String(e?.message || e).replace(/^Error invoking remote method '\w+': (Error: )?/, '');

function toast(text, kind = '') {
  const t = el('div', `toast ${kind}`, text);
  $('toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 250); }, kind === 'error' ? 5000 : 2200);
}

// Raw HTTP text -> highlighted HTML (first line, header names, body)
function highlight(raw) {
  if (!raw) return '';
  const lines = raw.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length && /^(# |\[)/.test(lines[i])) out.push(`<span class="t-note">${esc(lines[i++])}</span>`);
  if (i < lines.length) out.push(`<span class="t-start">${esc(lines[i++])}</span>`);
  while (i < lines.length && lines[i] !== '') {
    const line = lines[i++];
    const c = line.indexOf(':');
    out.push(c > 0 ? `<span class="t-key">${esc(line.slice(0, c))}</span>:${esc(line.slice(c + 1))}` : esc(line));
  }
  if (i < lines.length) {
    const body = lines.slice(i).join('\n');
    out.push(`<span class="t-body">${esc(body).replace(/(\[\[.*?\]\]|\[\.\.\. truncated\])/g, '<span class="t-note">$1</span>')}</span>`);
  }
  return out.join('\n');
}

function setView(id, raw, placeholder) {
  const v = $(id);
  v.dataset.raw = raw || '';
  v.innerHTML = raw ? highlight(raw) : `<span class="placeholder">${esc(placeholder || '')}</span>`;
  v.scrollTop = 0;
}

// Through the main process, the web clipboard API fails when the window is not focused
async function copyText(text) {
  try { await call('copy', { text }); toast('Copied', 'ok'); }
  catch (e) { toast(`Could not copy: ${cleanErr(e)}`, 'error'); }
}

for (const b of document.querySelectorAll('[data-copy]')) {
  b.onclick = () => { const raw = $(b.dataset.copy).dataset.raw; if (raw) copyText(raw); };
}

// ---------- events from main ----------

let ready = false; // the other scripts are loaded
window.smr.onEvent((m) => {
  if (!ready) return; // the snapshot has it
  switch (m.type) {
    case 'status': return renderStatus(m);
    case 'queue-add': queue.set(m.data.id, m.data); return renderQueue();
    case 'queue-remove':
      queue.delete(m.data); edits.delete(m.data);
      if (qSel === m.data) qSel = null;
      return renderQueue();
    case 'history': return addHistory(m.data);
    case 'history-remove': hist.delete(m.data); hRows.get(m.data)?.remove(); hRows.delete(m.data); return updateHInfo();
    case 'history-clear':
      hist.clear(); hRows.clear(); $('hBody').innerHTML = ''; hSel = null;
      setView('hReq', ''); setView('hRes', '');
      for (const fn of onDetail) fn(null);
      return updateHInfo();
  }
});

async function init() {
  ready = true;
  const snap = await call('snapshot');
  for (const it of snap.queue) queue.set(it.id, it);
  renderStatus(snap.status);
  fillSettingsForm();
  loadBrowsers(); // slow on Windows, don't wait for it
  renderQueue();
  addHistory(snap.history);
  setView('hReq', '', 'Select a request above.');
  setView('hRes', '');
  updateRepeaterTarget();
}

// ---------- top bar, sidebar, banners ----------

function renderStatus(s) {
  st = s;
  const S = s.settings;
  const key = fmtShortcut(S.killShortcut);

  document.body.classList.toggle('killed', !!S.kill);
  $('btnKill').classList.toggle('on', !!S.kill);
  $('killLabel').textContent = S.kill ? 'Stopped' : 'Kill switch';
  $('killHint').textContent = S.kill ? 'Click to release' : 'Stop all browser requests';
  $('killKey').textContent = key;
  $('killKey').classList.toggle('hidden', !key);
  $('killBar').classList.toggle('hidden', !S.kill);
  $('frozenInfo').textContent = `${s.frozen} network process${s.frozen === 1 ? '' : 'es'} paused`;
  $('frozenInfo').classList.toggle('hidden', !s.frozen);

  $('tglIntercept').checked = !!S.intercept;
  $('tglCapture').checked = !!S.capture;
  $('chkResponses').checked = !!S.interceptResponses;
  $('chkMessages').checked = !!S.interceptMessages;

  $('hlProxy').className = `led ${s.listening ? 'on' : 'off'}`;
  $('hlPort').textContent = `:${s.port}`;
  $('hlSys').className = `led ${s.systemProxy ? 'on' : 'off'}`;
  $('hlCa').className = `led ${S.mitm && s.caTrusted ? 'on' : S.mitm ? 'off' : ''}`;
  $('hlConn').textContent = s.connections;
  $('qCount').textContent = s.queued || '';
  $('sDot').classList.toggle('hidden', !!(s.systemProxy && (!S.mitm || s.caTrusted)));

  document.title = S.kill ? 'StopMyReq (stopped)' : s.queued ? `StopMyReq (${s.queued})` : 'StopMyReq';

  let msg = '';
  let action = null;
  if (!s.systemProxy) {
    msg = 'System proxy is off, so browser traffic is not coming through StopMyReq.';
    action = ['Turn on', () => set({ systemProxy: true })];
  } else if (S.mitm && !s.caTrusted) {
    msg = 'HTTPS content is hidden because the certificate is not trusted yet. The kill switch still works.';
    action = ['Trust certificate', trustCA];
  }
  $('banner').classList.toggle('hidden', !msg);
  $('bannerText').textContent = msg;
  if (action) { $('bannerAction').textContent = action[0]; $('bannerAction').onclick = action[1]; }

  $('caState').textContent = s.caTrusted ? 'Trusted' : 'Not trusted';
  $('caState').className = `chip ${s.caTrusted ? 'ok' : 'warn'}`;
  $('btnTrust').classList.toggle('hidden', !!s.caTrusted);

  if (!queue.size) renderQueueEmpty();
  renderMcp(s);
  for (const fn of onStatus) fn(s);
}

const set = (patch) => call('set', { patch }).catch((e) => toast(e.message, 'error'));
const toggleKill = () => call('toggle', { key: 'kill' }).catch((e) => toast(e.message, 'error'));
$('btnKill').onclick = toggleKill;
$('btnRelease').onclick = () => set({ kill: false });
$('tglIntercept').onchange = (e) => set({ intercept: e.target.checked });
$('tglCapture').onchange = (e) => set({ capture: e.target.checked });
$('chkResponses').onchange = (e) => set({ interceptResponses: e.target.checked });
$('chkMessages').onchange = (e) => set({ interceptMessages: e.target.checked });

for (const b of document.querySelectorAll('nav button')) {
  b.onclick = () => showTab(b.dataset.tab);
}
function showTab(name) {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === name));
  if (name === 'settings') {
    if (!settingsDirty()) fillSettingsForm();
    loadBrowsers();
  }
  for (const fn of onTab) fn(name);
}
const activeTab = () => document.querySelector('.tab.active').id;

// ---------- intercept ----------

function renderQueueEmpty() {
  const on = !!st.settings.intercept;
  $('qEmpty').classList.toggle('hidden', queue.size > 0);
  $('qEmptyTitle').textContent = on ? 'Waiting for requests' : 'Intercept is off';
  $('qEmptyText').textContent = on
    ? 'Browser requests will stop here until you forward or drop them.'
    : 'Turn it on to hold browser requests here before they are sent.';
  $('qEmptyBtn').classList.toggle('hidden', on);
}
$('qEmptyBtn').onclick = () => set({ intercept: true });

function stageText(it) {
  if (it.stage === 'message') return it.dir === 'in' ? 'To browser' : 'To server';
  return it.stage === 'response' ? `Response ${it.status}` : 'Request';
}

function renderQueue() {
  if (qSel == null || !queue.has(qSel)) qSel = queue.keys().next().value ?? null;
  const list = $('qList');
  list.innerHTML = '';
  for (const it of queue.values()) {
    const [host, path] = splitUrl(it.url);
    const row = el('div', `qitem${it.id === qSel ? ' sel' : ''}`);
    const isRes = it.stage === 'response';
    row.append(
      el('span', `m ${it.method}`, it.method),
      el('span', 'q-host', host || it.url),
      el('span', `stage${isRes || it.dir === 'in' ? ' res' : ''}`, stageText(it)),
      el('span', 'q-path', path),
    );
    if (it.process) row.append(el('span', 'q-meta', it.process));
    row.onclick = () => selectQueue(it.id);
    list.append(row);
  }
  renderQueueEmpty();

  const ed = $('qEditor');
  const cur = queue.get(qSel);
  if (!cur) {
    ed.value = ''; ed.dataset.id = ''; ed.disabled = true;
    $('qTitle').textContent = 'No request selected';
  } else {
    ed.disabled = false;
    if (ed.dataset.id !== String(qSel)) { ed.value = edits.get(qSel) ?? cur.raw; ed.dataset.id = String(qSel); }
    $('qTitle').textContent = `${cur.stage === 'message' ? `Message (${stageText(cur).toLowerCase()}${cur.binary ? ', hex bytes' : ''})` : cur.stage === 'response' ? 'Response' : 'Request'} #${cur.id} · ${cur.method} ${cur.url}`;
  }
  updateEditedChip();
  for (const id of ['btnForward', 'btnDrop']) $(id).disabled = !cur;
  $('btnQToRepeater').disabled = cur?.stage !== 'request';
  for (const id of ['btnForwardAll', 'btnDropAll']) $(id).disabled = !queue.size;
}

function updateEditedChip() {
  const cur = queue.get(qSel);
  $('qEdited').classList.toggle('hidden', !cur || $('qEditor').value === cur.raw.replace(/\r\n?/g, '\n'));
}

function selectQueue(id) {
  const ed = $('qEditor');
  if (ed.dataset.id) edits.set(Number(ed.dataset.id), ed.value);
  qSel = id;
  ed.dataset.id = '';
  renderQueue();
}

$('qEditor').oninput = (e) => {
  if (e.target.dataset.id) edits.set(Number(e.target.dataset.id), e.target.value);
  updateEditedChip();
};

async function forwardSel() {
  if (qSel == null) return;
  const it = queue.get(qSel);
  const raw = $('qEditor').value;
  try { await call('forward', { id: qSel, raw: raw === it?.raw ? undefined : raw }); } catch (e) { toast(cleanErr(e), 'error'); }
}
async function dropSel() { if (qSel != null) await call('drop', { id: qSel }); }

$('btnForward').onclick = forwardSel;
$('btnDrop').onclick = dropSel;
$('btnForwardAll').onclick = () => call('forwardAll');
$('btnDropAll').onclick = () => call('dropAll');
$('btnQToRepeater').onclick = () => {
  const it = queue.get(qSel);
  if (it?.stage === 'request') toRepeater($('qEditor').value, it.url);
  else toast('Only requests can be sent to Repeater', 'error');
};

// ---------- history ----------

function rowMatches(h) {
  if ($('hHideStatic').checked && STATIC_RE.test(h.path)) return false;
  if (hStatusFilter === 'err' && !h.error) return false;
  if (hStatusFilter && hStatusFilter !== 'err' && String(h.status ?? '')[0] !== hStatusFilter) return false;
  return extraMatch(h); // search.js
}

function td(text, cls, title) {
  const c = el('td', cls, text ?? '');
  if (title) c.title = title;
  return c;
}

function fillRow(tr, h) {
  tr.innerHTML = '';
  const method = h.kind === 'ws' ? 'WS' : h.method;
  const mCell = el('td');
  mCell.append(el('span', `m ${method}`, method));
  let sText; let sCls;
  if (h.error) { sText = h.error === 'KILL SWITCH' ? 'killed' : 'error'; sCls = 'e'; }
  else if (h.status) { sText = String(h.status); sCls = `s${String(h.status)[0]}`; }
  else { sText = '…'; sCls = 'p'; }
  const sCell = el('td');
  sCell.append(el('span', `st ${sCls}`, sText));
  if (h.error) sCell.title = h.error;
  tr.append(
    td(h.id + (h.edited ? ' ✎' : ''), 'id'), mCell, td(h.host, '', h.host), td(h.path, 'path', h.url), sCell,
    td(h.mime, 'dim'), td(fmtSize(h.size), 'n'), td(h.ms != null ? `${h.ms} ms` : '', 'n'),
    td(new Date(h.ts).toLocaleTimeString([], { hour12: false }), 'dim'), td(h.process, 'dim'),
  );
  if (h.note) { const n = el('span', 'note-chip', h.note); n.title = h.note; tr.children[3].prepend(n); }
  tr.dataset.color = h.color;
  tr.classList.toggle('err', !!h.error);
  tr.classList.toggle('sel', h.id === hSel);
  tr.style.display = rowMatches(h) ? '' : 'none';
}

function addHistory(items) {
  for (const h of items) {
    hist.set(h.id, h);
    let tr = hRows.get(h.id);
    if (!tr) {
      tr = document.createElement('tr');
      tr.onclick = () => selectHistory(h.id);
      hRows.set(h.id, tr);
      $('hBody').append(tr);
    }
    fillRow(tr, h);
    if (h.id === hSel && h.done) loadDetail(h.id);
  }
  if ($('hFollow').checked) $('hList').scrollTop = $('hList').scrollHeight;
  updateHInfo();
}

function updateHInfo() {
  let shown = 0;
  for (const tr of hRows.values()) if (tr.style.display !== 'none') shown++;
  $('hInfo').textContent = shown === hist.size ? `${hist.size} request${hist.size === 1 ? '' : 's'}` : `${shown} of ${hist.size}`;
  $('hCount').textContent = hist.size || '';
  $('hEmpty').classList.toggle('hidden', shown > 0);
  emptyText();
  $('btnClear').disabled = !hist.size;
  $('btnHToRepeater').disabled = hSel == null;
  renderNoteBar();
  $('btnCurl').disabled = hSel == null;
  $('btnHar').disabled = !shown;
}

function refilter() {
  for (const [id, tr] of hRows) tr.style.display = rowMatches(hist.get(id)) ? '' : 'none';
  updateHInfo();
}
$('hHideStatic').onchange = refilter;
for (const b of $('hStatus').querySelectorAll('button')) {
  b.onclick = () => {
    hStatusFilter = b.dataset.s;
    $('hStatus').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    refilter();
  };
}

function selectHistory(id, scroll = false) {
  hRows.get(hSel)?.classList.remove('sel');
  hSel = id;
  const tr = hRows.get(id);
  tr?.classList.add('sel');
  if (scroll) tr?.scrollIntoView({ block: 'nearest' });
  $('hFollow').checked = false;
  updateHInfo();
  loadDetail(id);
}

function moveHistory(dir) {
  const rows = [...hRows.entries()].filter(([, tr]) => tr.style.display !== 'none');
  if (!rows.length) return;
  const idx = rows.findIndex(([id]) => id === hSel);
  const next = idx < 0 ? (dir > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, idx + dir));
  selectHistory(rows[next][0], true);
}

async function loadDetail(id) {
  try {
    const d = await call('detail', { id });
    if (hSel !== id) return;
    setView('hReq', d.request);
    setView('hRes', d.response);
    $('hReq').dataset.url = d.url;
    for (const fn of onDetail) fn(d);
  } catch (e) { setView('hRes', `[${e.message}]`); }
}

$('btnClear').onclick = () => call('clearHistory');
$('btnCurl').onclick = async () => {
  if (hSel == null) return;
  try { copyText(await call('curl', { id: hSel })); } catch (e) { toast(cleanErr(e), 'error'); }
};
$('btnHar').onclick = async () => {
  const ids = [...hRows.entries()].filter(([, tr]) => tr.style.display !== 'none').map(([id]) => id);
  try {
    const r = await call('exportHar', { ids });
    if (r) toast(`Saved ${r.count} request${r.count === 1 ? '' : 's'} to ${r.path.split(/[\\/]/).pop()}`, 'ok');
  } catch (e) { toast(cleanErr(e), 'error'); }
};
$('btnHToRepeater').onclick = () => {
  const raw = $('hReq').dataset.raw;
  if (raw) toRepeater(raw, $('hReq').dataset.url);
};

// ---------- repeater ----------

let rScheme = 'https:';
function setScheme(v) {
  rScheme = v === 'http:' ? 'http:' : 'https:';
  $('rScheme').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === rScheme));
  updateRepeaterTarget();
}
for (const b of $('rScheme').querySelectorAll('button')) b.onclick = () => setScheme(b.dataset.v);

function updateRepeaterTarget() {
  const lines = $('rReq').value.split('\n');
  const m = (lines[0] || '').trim().match(/^(\S+)\s+(\S+)/);
  const host = lines.find((l) => /^host\s*:/i.test(l))?.split(':').slice(1).join(':').trim();
  let target = '';
  if (m) target = /^https?:\/\//i.test(m[2]) ? `${m[1]} ${m[2]}` : host ? `${m[1]} ${rScheme}//${host}${m[2]}` : '';
  $('rTarget').textContent = target;
}
$('rReq').oninput = updateRepeaterTarget;

function toRepeater(raw, url) {
  $('rReq').value = raw;
  try { setScheme(new URL(url).protocol); } catch { updateRepeaterTarget(); }
  setView('rRes', '', 'Press Send to see the response.');
  $('rInfo').textContent = '';
  $('rStatus').classList.add('hidden');
  showTab('repeater');
  $('rReq').focus();
}

async function sendRepeater() {
  $('rInfo').textContent = 'Sending…';
  $('btnSend').disabled = true;
  $('rStatus').classList.add('hidden');
  try {
    const r = await call('repeat', { raw: $('rReq').value, scheme: rScheme, follow: $('rFollow').checked });
    setView('rRes', r.raw);
    const code = r.raw.match(/^HTTP\/\S+\s+(\d{3})/m)?.[1];
    if (code) {
      $('rStatus').textContent = code;
      $('rStatus').className = `pill s${code[0]}`;
    }
    $('rInfo').textContent = `${r.ms} ms · ${fmtSize(r.size) || '0 B'}`;
  } catch (e) {
    setView('rRes', `[error] ${cleanErr(e)}`);
    $('rStatus').textContent = 'failed';
    $('rStatus').className = 'pill e';
    $('rInfo').textContent = '';
  } finally { $('btnSend').disabled = false; }
}
$('btnSend').onclick = sendRepeater;
$('btnRCurl').onclick = async () => {
  try { copyText(await call('curlRaw', { raw: $('rReq').value, scheme: rScheme })); } catch (e) { toast(cleanErr(e), 'error'); }
};

// ---------- settings ----------

const FIELDS = {
  sSystemProxy: ['systemProxy', 'check'], sMitm: ['mitm', 'check'], sChromeOnly: ['chromeOnly', 'check'],
  sFreeze: ['freezeOnKill', 'check'], sScope: ['scope', 'text'], sExclude: ['exclude', 'text'],
  sShortcut: ['killShortcut', 'text'], sLimit: ['historyLimit', 'num'], sPort: ['port', 'num'],
  sMcp: ['mcp', 'check'], sMcpWrite: ['mcpWrite', 'check'], sMcpPort: ['mcpPort', 'num'],
};

// ---------- MCP ----------

let mcpInfo = null;

function renderMcp(s) {
  const m = s.mcp || {};
  const on = !!s.settings.mcp;
  $('mcpState').textContent = m.running ? `Running on :${m.port}` : m.error ? m.error : 'Off';
  $('mcpState').className = `chip ${m.running ? 'ok' : m.error ? 'danger' : ''}`;
  $('mcpConnect').classList.toggle('hidden', !(on && m.running));
  if (on && m.running && (!mcpInfo || !mcpInfo.url.includes(`:${m.port}/`))) loadMcpInfo();
}

async function loadMcpInfo() {
  try {
    mcpInfo = await call('mcpInfo');
    // Hide the token on screen, the copy buttons use the real one
    $('mcpCmd').textContent = mcpInfo.command.replace(mcpInfo.token, `${mcpInfo.token.slice(0, 4)}••••••••`);
  } catch (e) { toast(cleanErr(e), 'error'); }
}

$('btnMcpCopy').onclick = () => mcpInfo && copyText(mcpInfo.command);
$('btnMcpJson').onclick = () => mcpInfo && copyText(mcpInfo.json);
$('btnMcpToken').onclick = async () => {
  mcpInfo = await call('mcpNewToken');
  await loadMcpInfo();
  toast('New token made. Add StopMyReq to your AI tool again.', 'ok');
};

// ---------- browsers ----------

let browserList = [];

function renderBrowsers() {
  const grid = $('sBrowsers');
  const checked = new Set([...grid.querySelectorAll('input:checked')].map((i) => i.value));
  const first = !grid.children.length;
  grid.innerHTML = '';
  for (const b of browserList) {
    const item = el('label', `bitem${b.supported ? '' : ' off'}`);
    const box = el('input');
    box.type = 'checkbox';
    box.value = b.id;
    box.disabled = !b.supported;
    box.checked = first ? (st.settings.browsers || []).includes(b.id) : checked.has(b.id);
    const led = el('span', `led${b.running ? ' on' : ''}`);
    led.title = b.running ? 'Running' : 'Not running';
    item.title = b.supported ? '' : 'On Windows Chromium runs as chrome.exe, so pick Google Chrome';
    box.onchange = () => { item.classList.toggle('on', box.checked); updateSaveBar(); };
    item.classList.toggle('on', box.checked);
    item.append(box, el('span', 'bname', b.name), led, el('small', '', b.running ? 'running' : ''));
    grid.append(item);
  }
}

function setBrowserChecks(ids) {
  for (const box of $('sBrowsers').querySelectorAll('input')) {
    box.checked = ids.includes(box.value);
    box.parentElement.classList.toggle('on', box.checked);
  }
}

const browserChecks = () => [...$('sBrowsers').querySelectorAll('input:checked')].map((i) => i.value);

async function loadBrowsers() {
  try { browserList = await call('browsers'); renderBrowsers(); updateSaveBar(); } catch (e) { toast(cleanErr(e), 'error'); }
}
$('btnBrowsersRefresh').onclick = loadBrowsers;

function fillSettingsForm() {
  const S = st.settings;
  for (const [id, [key, type]] of Object.entries(FIELDS)) {
    if (type === 'check') $(id).checked = !!S[key];
    else $(id).value = S[key] ?? '';
  }
  setBrowserChecks(S.browsers || []);
  validateRegex();
  updateSaveBar();
}

function formValues() {
  const out = {};
  for (const [id, [key, type]] of Object.entries(FIELDS)) {
    if (type === 'check') out[key] = $(id).checked;
    else if (type === 'num') out[key] = Number($(id).value);
    else out[key] = $(id).value.trim();
  }
  out.browsers = browserChecks();
  out.historyLimit = Math.max(100, out.historyLimit || 5000);
  out.mcpPort = out.mcpPort >= 1024 && out.mcpPort <= 65535 ? out.mcpPort : 8898;
  out.port = out.port >= 1024 && out.port <= 65535 ? out.port : 8899;
  return out;
}

function settingsDirty() {
  const v = formValues();
  return Object.keys(v).some((k) => JSON.stringify(v[k]) !== JSON.stringify(st.settings[k]));
}

function validateRegex() {
  let ok = true;
  for (const id of ['sScope', 'sExclude']) {
    const input = $(id);
    let msg = '';
    try { new RegExp(input.value); } catch (e) { msg = e.message.replace(/^Invalid regular expression: /, ''); ok = false; }
    input.classList.toggle('invalid', !!msg);
    input.parentElement.querySelector('.err-msg').textContent = msg;
  }
  return ok;
}

function updateSaveBar() {
  const dirty = settingsDirty();
  const valid = validateRegex();
  $('btnSave').disabled = !dirty || !valid;
  $('btnRevert').disabled = !dirty;
  const noBrowser = $('sChromeOnly').checked && !browserChecks().length;
  $('btnSave').disabled ||= noBrowser;
  $('sInfo').textContent = !valid ? 'Fix the errors above' : noBrowser ? 'Pick at least one browser' : dirty ? 'Unsaved changes' : 'No changes';
  document.querySelector('.savebar').classList.toggle('dirty', dirty);
}

for (const id of Object.keys(FIELDS)) {
  $(id).addEventListener('input', updateSaveBar);
  $(id).addEventListener('change', updateSaveBar);
}

$('btnSave').onclick = async () => {
  if (!validateRegex()) return;
  const portChanged = formValues().port !== st.settings.port;
  await set(formValues());
  fillSettingsForm();
  toast(portChanged ? 'Saved. Restart the app to use the new port.' : 'Settings saved', 'ok');
};
$('btnRevert').onclick = fillSettingsForm;

async function trustCA() {
  toast(IS_MAC ? 'Confirm the macOS password prompt…' : 'Confirm the Windows security prompt…');
  try {
    const ok = await call('trustCA');
    toast(ok ? 'Certificate trusted. HTTPS is now decrypted.' : 'Certificate is still not trusted', ok ? 'ok' : 'error');
  } catch (e) { toast(`Could not add certificate: ${e.message}`, 'error'); }
}
$('btnTrust').onclick = trustCA;
$('btnReveal').onclick = () => call('revealCA');

// ---------- resizable panes ----------

for (const split of document.querySelectorAll('.split')) {
  const gutter = [...split.children].find((c) => c.classList.contains('gutter'));
  const first = gutter?.previousElementSibling;
  if (!first) continue;
  const horizontal = split.classList.contains('h');
  const key = `split:${split.dataset.split}`;
  const saved = Number(localStorage.getItem(key));
  if (saved) first.style.flex = `0 0 ${saved}%`;

  gutter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const rect = split.getBoundingClientRect();
    gutter.classList.add('dragging');
    document.body.classList.add(horizontal ? 'resizing-h' : 'resizing-v');
    let pct = 0;
    const move = (ev) => {
      const pos = horizontal ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
      pct = Math.min(85, Math.max(15, pos * 100));
      first.style.flex = `0 0 ${pct}%`;
    };
    const up = () => {
      gutter.classList.remove('dragging');
      document.body.classList.remove('resizing-h', 'resizing-v');
      if (pct) localStorage.setItem(key, pct.toFixed(1));
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  gutter.addEventListener('dblclick', () => { first.style.flex = ''; localStorage.removeItem(key); });
}

// ---------- keyboard ----------

const TABS = ['intercept', 'history', 'repeater', 'settings', 'sites', 'rules'];

document.addEventListener('keydown', (e) => {
  const tab = activeTab();
  const mod = e.metaKey || e.ctrlKey;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (mod && /^Digit[1-9]$/.test(e.code)) { const t = TABS[Number(e.code.slice(5)) - 1]; if (t) { e.preventDefault(); showTab(t); } return; }
  if (mod && e.code === 'KeyF' && tab === 'intercept') { e.preventDefault(); forwardSel(); }
  else if (mod && e.code === 'KeyF' && tab === 'history') { e.preventDefault(); $('hFilter').focus(); $('hFilter').select(); }
  else if (mod && e.code === 'KeyD' && tab === 'intercept') { e.preventDefault(); dropSel(); }
  else if (mod && e.code === 'KeyR' && tab === 'history') { e.preventDefault(); $('btnHToRepeater').click(); }
  else if (mod && e.key === 'Enter' && tab === 'repeater') { e.preventDefault(); sendRepeater(); }
  else if (mod && e.code === 'KeyS' && tab === 'settings') { e.preventDefault(); if (!$('btnSave').disabled) $('btnSave').click(); }
  else if (tab === 'history' && !typing && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault(); moveHistory(e.key === 'ArrowDown' ? 1 : -1);
  } else if (e.key === 'Escape' && document.activeElement === $('hFilter')) {
    clearSearch(); $('hFilter').blur();
  }
});

// ---------- platform wording ----------

if (!IS_MAC) {
  for (const k of document.querySelectorAll('.toolbar kbd, .menu kbd')) k.textContent = k.textContent.replace('⌘', 'Ctrl+').replace('↵', 'Enter');
  $('btnReveal').textContent = 'Show in Explorer';
  $('caDesc').textContent = 'To see HTTPS content, StopMyReq needs its local certificate in your trusted root store. '
    + 'Windows will ask you to confirm. The kill switch works without it.';
}

window.addEventListener('DOMContentLoaded', init);
