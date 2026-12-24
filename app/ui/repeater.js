// Repeater screen: tabs, send, step through earlier sends.
let rt = { active: null, tabs: [], tab: null };
let rScheme = 'https:';
let rtTimer = null;
const rtBusy = new Set(); // tabs waiting for a response

function requestTarget(raw, scheme) {
  const lines = raw.split('\n');
  const m = (lines[0] || '').trim().match(/^(\S+)\s+(\S+)/);
  const host = lines.find((l) => /^host\s*:/i.test(l))?.split(':').slice(1).join(':').trim();
  if (!m) return '';
  if (/^https?:\/\//i.test(m[2])) return `${m[1]} ${m[2]}`;
  return host ? `${m[1]} ${scheme}//${host}${m[2]}` : '';
}

function tabTitle(t) {
  if (t.name) return t.name;
  const [method, url] = requestTarget(t.raw, 'https:').split(' ');
  if (!url) return 'Untitled';
  const [host, path] = splitUrl(url);
  const last = path.split('?')[0].split('/').filter(Boolean).pop();
  return `${method} ${last || host}`;
}

function setScheme(v) {
  rScheme = v === 'http:' ? 'http:' : 'https:';
  $('rScheme').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === rScheme));
  $('rTarget').textContent = requestTarget($('rReq').value, rScheme);
}

function rtRenderTabs() {
  const list = $('rTabs');
  list.textContent = '';
  for (const t of rt.tabs) {
    const b = el('div', `rtab${t.id === rt.active ? ' on' : ''}${rtBusy.has(t.id) ? ' busy' : ''}`);
    const name = el('span', 'rtab-name', tabTitle(t));
    b.title = 'Double-click to rename';
    b.onclick = () => { if (t.id !== rt.active) rtRun('rtSelect', { id: t.id }); };
    b.ondblclick = () => rtRename(t, b, name);
    const x = el('button', 'rtab-x', '×');
    x.title = 'Close tab';
    x.onclick = (e) => { e.stopPropagation(); rtRun('rtClose', { id: t.id }); };
    b.append(name, x);
    list.append(b);
  }
  list.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function rtRename(t, box, name) {
  const input = el('input', 'rtab-input');
  input.value = t.name || tabTitle(t);
  input.maxLength = 80;
  name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const end = (save) => {
    if (done) return;
    done = true;
    if (save) { t.name = input.value.trim(); call('rtUpdate', { id: t.id, patch: { name: t.name } }).catch(fail); }
    rtRenderTabs();
  };
  input.onblur = () => end(true);
  input.onclick = (e) => e.stopPropagation();
  input.ondblclick = (e) => e.stopPropagation();
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') end(true);
    else if (e.key === 'Escape') end(false);
  };
}

function rtRenderTab(t) {
  rt.tab = t;
  if ($('rReq').value !== t.raw) $('rReq').value = t.raw;
  $('rFollow').checked = t.follow;
  setScheme(t.scheme);
  const cur = t.current;
  const busy = rtBusy.has(t.id);
  setView('rRes', cur?.response, busy ? 'Waiting for the response…' : 'Press Send to see the response.');
  $('rStatus').classList.toggle('hidden', !cur);
  if (cur) {
    $('rStatus').textContent = cur.error ? 'failed' : cur.status || 'no status';
    $('rStatus').className = `pill ${cur.error ? 'e' : `s${String(cur.status || '')[0]}`}`;
  }
  $('rInfo').textContent = busy ? 'Sending…' : cur && !cur.error ? `${cur.ms} ms · ${fmtSize(cur.size) || '0 B'} · ${new Date(cur.ts).toLocaleTimeString([], { hour12: false })}` : '';
  $('rPos').textContent = !t.count ? 'No sends' : cur ? `${t.pos + 1} of ${t.count}` : 'Not sent';
  $('btnRPrev').disabled = t.pos <= 0;
  $('btnRNext').disabled = !t.hasNext;
  $('btnRPair').disabled = !t.hasPrevResponse;
  $('btnSend').disabled = busy;
}

function rtRender(state) {
  rt = state;
  rtRenderTabs();
  rtRenderTab(state.tab);
}

// Store typed text first, so a tab change never loses it
function rtSaveText() {
  if (!rtTimer) return null;
  clearTimeout(rtTimer);
  rtTimer = null;
  return call('rtUpdate', { id: rt.active, patch: { raw: $('rReq').value } });
}

async function rtRun(cmd, extra) {
  try {
    await rtSaveText();
    const r = await call(cmd, extra);
    if (r.tabs) rtRender(r);
    else if (r.id === rt.active) rtRenderTab(r);
  } catch (e) { fail(e); }
}

$('rReq').oninput = () => {
  $('rTarget').textContent = requestTarget($('rReq').value, rScheme);
  const t = rt.tabs.find((x) => x.id === rt.active);
  if (t) {
    t.raw = $('rReq').value.slice(0, 2000);
    const label = $('rTabs').querySelector('.on .rtab-name');
    if (label) label.textContent = tabTitle(t);
  }
  clearTimeout(rtTimer);
  rtTimer = setTimeout(() => rtSaveText()?.catch(fail), 400);
};
$('rReq').onblur = () => rtSaveText()?.catch(fail);
for (const b of $('rScheme').querySelectorAll('button')) {
  b.onclick = () => { setScheme(b.dataset.v); call('rtUpdate', { id: rt.active, patch: { scheme: rScheme } }).catch(fail); };
}
$('rFollow').onchange = (e) => call('rtUpdate', { id: rt.active, patch: { follow: e.target.checked } }).catch(fail);

async function toRepeater(raw, url) {
  let scheme = 'https:';
  try { scheme = new URL(url).protocol === 'http:' ? 'http:' : 'https:'; } catch {}
  await rtRun('rtAdd', { tab: { raw, scheme } });
  showTab('repeater');
  $('rReq').focus();
}

async function sendRepeater() {
  const id = rt.active;
  if (rtBusy.has(id)) return;
  clearTimeout(rtTimer);
  rtTimer = null;
  rtBusy.add(id);
  rtRenderTabs();
  $('btnSend').disabled = true;
  $('rInfo').textContent = 'Sending…';
  $('rStatus').classList.add('hidden');
  let view = null;
  try { view = await call('rtSend', { id, raw: $('rReq').value, scheme: rScheme, follow: $('rFollow').checked }); }
  catch (e) { fail(e); }
  rtBusy.delete(id);
  rtRenderTabs();
  if (rt.active !== id) return;
  if (!view) { rtRenderTab(rt.tab); return; }
  // Typed on while waiting: that text is the newest, show it again after the answer
  const typed = $('rReq').value;
  rtRenderTab(view);
  if (typed !== view.raw) { $('rReq').value = typed; $('rReq').oninput(); }
}

$('btnSend').onclick = sendRepeater;
$('btnRNew').onclick = () => rtRun('rtAdd', {});
$('btnRPrev').onclick = () => rtRun('rtStep', { id: rt.active, dir: -1 });
$('btnRNext').onclick = () => rtRun('rtStep', { id: rt.active, dir: 1 });
$('btnRCurl').onclick = async () => {
  try { copyText(await call('curlRaw', { raw: $('rReq').value, scheme: rScheme })); } catch (e) { fail(e); }
};

window.projectSections.repeater = {
  get: async () => { await rtSaveText(); return call('rtData'); },
  set: async (data) => {
    clearTimeout(rtTimer);
    rtTimer = null;
    rtRender(await call('rtReplace', { data }));
  },
};

call('rtState').then(rtRender).catch(fail);
