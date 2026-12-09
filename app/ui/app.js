const $ = (id) => document.getElementById(id);
const call = (cmd, extra) => window.smr.call(cmd, extra);
const STATIC_RE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css|js|mjs|map)(\?|#|$)/i;

let st = { settings: {} };
const queue = new Map();
const edits = new Map();
let qSel = null;
const hist = new Map();
const hRows = new Map();
let hSel = null;

// ---------- olaylar ----------

window.smr.onEvent((m) => {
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
      hist.clear(); hRows.clear(); $('hBody').innerHTML = ''; hSel = null; $('hReq').value = ''; $('hRes').value = '';
      return updateHInfo();
  }
});

async function init() {
  const snap = await call('snapshot');
  for (const it of snap.queue) queue.set(it.id, it);
  renderStatus(snap.status);
  fillSettingsForm();
  renderQueue();
  addHistory(snap.history);
}

// ---------- üst çubuk ----------

function renderStatus(s) {
  st = s;
  const S = s.settings;
  $('btnKill').classList.toggle('on', S.kill);
  $('btnKill').textContent = S.kill ? '⛔ DURDURULDU — serbest bırak' : 'KILL SWITCH';
  $('btnIntercept').classList.toggle('on', S.intercept);
  $('btnIntercept').textContent = `Intercept: ${S.intercept ? 'AÇIK' : 'KAPALI'}`;
  $('btnCapture').classList.toggle('on', S.capture);
  $('btnCapture').textContent = `Geçmiş: ${S.capture ? 'AÇIK' : 'KAPALI'}`;
  $('chkResponses').checked = !!S.interceptResponses;
  const parts = [`127.0.0.1:${S.port}`, s.systemProxy ? 'sistem proxy ✓' : 'sistem proxy ✕', `${s.connections} bağlantı`];
  if (s.frozen) parts.push(`${s.frozen} Chrome ağ süreci donduruldu`);
  $('status').textContent = parts.join(' · ');
  $('qCount').textContent = s.queued || '';
  $('btnKill').title = `Global kısayol: ${S.killShortcut || 'yok'}`;
  document.title = S.kill ? '⛔ StopMyReq' : s.queued ? `(${s.queued}) StopMyReq` : 'StopMyReq';

  const banner = $('banner');
  let msg = '';
  if (!s.systemProxy) msg = 'Sistem proxy\'si kapalı: Chrome trafiği bu uygulamaya gelmiyor. Ayarlar → "macOS sistem proxy\'si" seçeneğini aç.';
  else if (S.mitm && !s.caTrusted) msg = 'HTTPS içeriği görünmüyor: CA sertifikası güvenilir değil. Ayarlar → "CA\'yı anahtar zincirine ekle ve güven". (Kill switch yine de çalışır.)';
  banner.textContent = msg;
  banner.classList.toggle('hidden', !msg);
  $('caState').textContent = s.caTrusted ? '✓ CA güvenilir — HTTPS çözülüyor' : '✕ CA güvenilir değil';
  $('caState').className = s.caTrusted ? 'ok' : 'bad';
}

function fillSettingsForm() {
  const S = st.settings;
  $('sSystemProxy').checked = S.systemProxy;
  $('sMitm').checked = S.mitm;
  $('sChromeOnly').checked = S.chromeOnly;
  $('sFreeze').checked = S.freezeOnKill;
  $('sScope').value = S.scope || '';
  $('sExclude').value = S.exclude || '';
  $('sShortcut').value = S.killShortcut || '';
  $('sLimit').value = S.historyLimit;
  $('sPort').value = S.port;
}

const set = (patch) => call('set', { patch }).catch((e) => alert(e.message));
$('btnKill').onclick = () => set({ kill: !st.settings.kill });
$('btnIntercept').onclick = () => set({ intercept: !st.settings.intercept });
$('btnCapture').onclick = () => set({ capture: !st.settings.capture });
$('chkResponses').onchange = (e) => set({ interceptResponses: e.target.checked });

for (const b of document.querySelectorAll('nav button')) {
  b.onclick = () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === b.dataset.tab));
    if (b.dataset.tab === 'settings') fillSettingsForm();
  };
}
const showTab = (name) => document.querySelector(`nav button[data-tab="${name}"]`).click();

// ---------- Proxy / intercept ----------

function splitUrl(url) {
  try { const u = new URL(url); return [u.host, u.pathname + u.search]; } catch { return ['', url]; }
}

function td(text, cls) {
  const el = document.createElement('td');
  el.textContent = text ?? '';
  if (cls) el.className = cls;
  return el;
}

function renderQueue() {
  if (qSel == null || !queue.has(qSel)) qSel = queue.keys().next().value ?? null;
  const body = $('qBody');
  body.innerHTML = '';
  for (const it of queue.values()) {
    const [host, path] = splitUrl(it.url);
    const tr = document.createElement('tr');
    if (it.id === qSel) tr.className = 'sel';
    tr.append(td(it.id), td(it.stage === 'response' ? `yanıt ${it.status}` : 'istek'), td(it.method), td(host), td(path));
    tr.onclick = () => selectQueue(it.id);
    body.append(tr);
  }
  const ed = $('qEditor');
  const cur = queue.get(qSel);
  if (!cur) { ed.value = ''; ed.dataset.id = ''; }
  else if (ed.dataset.id !== String(qSel)) { ed.value = edits.get(qSel) ?? cur.raw; ed.dataset.id = String(qSel); }
  $('qInfo').textContent = queue.size ? `${queue.size} bekleyen` : st.settings.intercept ? 'Bekleyen yok — istekler yakalanınca burada görünecek' : '';
}

function selectQueue(id) {
  const ed = $('qEditor');
  if (ed.dataset.id) edits.set(Number(ed.dataset.id), ed.value);
  qSel = id;
  ed.dataset.id = '';
  renderQueue();
}

$('qEditor').oninput = (e) => { if (e.target.dataset.id) edits.set(Number(e.target.dataset.id), e.target.value); };

async function forwardSel() {
  if (qSel == null) return;
  const it = queue.get(qSel);
  const raw = $('qEditor').value;
  await call('forward', { id: qSel, raw: raw === it?.raw ? undefined : raw });
}
async function dropSel() { if (qSel != null) await call('drop', { id: qSel }); }

$('btnForward').onclick = forwardSel;
$('btnDrop').onclick = dropSel;
$('btnForwardAll').onclick = () => call('forwardAll');
$('btnDropAll').onclick = () => call('dropAll');
$('btnQToRepeater').onclick = () => {
  const it = queue.get(qSel);
  if (it?.stage === 'request') toRepeater($('qEditor').value, it.url);
};

// ---------- HTTP History ----------

function rowMatches(h) {
  if ($('hHideStatic').checked && STATIC_RE.test(h.path)) return false;
  const f = $('hFilter').value.trim().toLowerCase();
  if (!f) return true;
  return `${h.method} ${h.url} ${h.status ?? ''} ${h.mime} ${h.process}`.toLowerCase().includes(f);
}

function fmtSize(n) { return !n ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`; }

function fillRow(tr, h) {
  tr.innerHTML = '';
  const statusText = h.error ? '✕' : (h.status ?? '…');
  const sCell = td(statusText, h.status ? `s${String(h.status)[0]}` : '');
  if (h.error) sCell.title = h.error;
  const pCell = td(h.path);
  pCell.title = h.url;
  tr.append(td(h.id + (h.edited ? ' ✎' : '')), td(h.method), td(h.host), pCell, sCell, td(h.mime),
    td(fmtSize(h.size)), td(h.ms != null ? `${h.ms} ms` : ''), td(new Date(h.ts).toLocaleTimeString()), td(h.process));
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

function updateHInfo() { $('hInfo').textContent = `${hist.size} kayıt`; }
function refilter() { for (const [id, tr] of hRows) tr.style.display = rowMatches(hist.get(id)) ? '' : 'none'; }
$('hFilter').oninput = refilter;
$('hHideStatic').onchange = refilter;

function selectHistory(id) {
  hRows.get(hSel)?.classList.remove('sel');
  hSel = id;
  hRows.get(id)?.classList.add('sel');
  $('hFollow').checked = false;
  loadDetail(id);
}

async function loadDetail(id) {
  try {
    const d = await call('detail', { id });
    if (hSel !== id) return;
    $('hReq').value = d.request;
    $('hRes').value = d.response;
    $('hReq').dataset.url = d.url;
  } catch (e) { $('hRes').value = `[${e.message}]`; }
}

$('btnClear').onclick = () => call('clearHistory');
$('btnHToRepeater').onclick = () => { if ($('hReq').value) toRepeater($('hReq').value, $('hReq').dataset.url); };

// ---------- Repeater ----------

function toRepeater(raw, url) {
  $('rReq').value = raw;
  try { $('rScheme').value = new URL(url).protocol; } catch {}
  $('rRes').value = '';
  $('rInfo').textContent = '';
  showTab('repeater');
}

async function sendRepeater() {
  $('rInfo').textContent = 'gönderiliyor…';
  $('btnSend').disabled = true;
  try {
    const r = await call('repeat', { raw: $('rReq').value, scheme: $('rScheme').value, follow: $('rFollow').checked });
    $('rRes').value = r.raw;
    $('rInfo').textContent = `${r.ms} ms · ${fmtSize(r.size) || '0 B'}`;
  } catch (e) {
    $('rRes').value = `[hata] ${e.message}`;
    $('rInfo').textContent = '';
  } finally { $('btnSend').disabled = false; }
}
$('btnSend').onclick = sendRepeater;

// ---------- Ayarlar ----------

$('btnTrust').onclick = async () => {
  $('caState').textContent = 'macOS parola penceresini onayla…';
  try { await call('trustCA'); } catch (e) { alert(`CA eklenemedi: ${e.message}`); }
};
$('btnReveal').onclick = () => call('revealCA');

$('btnSave').onclick = async () => {
  for (const id of ['sScope', 'sExclude']) {
    try { new RegExp($(id).value); } catch { $('sInfo').textContent = 'Geçersiz regex'; return; }
  }
  await set({
    systemProxy: $('sSystemProxy').checked, mitm: $('sMitm').checked, chromeOnly: $('sChromeOnly').checked,
    freezeOnKill: $('sFreeze').checked, scope: $('sScope').value, exclude: $('sExclude').value,
    killShortcut: $('sShortcut').value.trim(), historyLimit: Math.max(100, Number($('sLimit').value) || 5000),
    port: Number($('sPort').value) || 8899,
  });
  $('sInfo').textContent = 'Kaydedildi';
  setTimeout(() => { $('sInfo').textContent = ''; }, 1500);
};

// ---------- klavye ----------

document.addEventListener('keydown', (e) => {
  const active = document.querySelector('.tab.active').id;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.code === 'KeyF' && active === 'proxy') { e.preventDefault(); forwardSel(); }
  if (mod && e.code === 'KeyD' && active === 'proxy') { e.preventDefault(); dropSel(); }
  if (mod && e.key === 'Enter' && active === 'repeater') { e.preventDefault(); sendRepeater(); }
});

init();
