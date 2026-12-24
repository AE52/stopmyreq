// Active checks, the second half of the Checks screen: turn on, pick requests, confirm hosts, run.
$('aTools').innerHTML = `
  <button id="aStart" class="primary">Start</button>
  <button id="aPause">Pause</button>
  <button id="aStop" class="danger-ghost">Stop</button>
  <span id="aInfo" class="muted ellipsis"></span>
  <div class="toolbar-spacer"></div>
  <label class="switch" title="Off again when the app restarts"><input type="checkbox" id="aOn"><span class="track"></span><span>Active checks</span></label>`;
$('aView').innerHTML = `
  <div id="aNote" class="notebar hidden"></div>
  <div id="aOff" class="aoff"><div class="card">
    <h3>Active checks are off</h3>
    <p class="desc">They send extra requests with changed values to the server, and look at how it answers. Use them only on hosts that are yours or that you have permission to test.</p>
    <ul class="desc">
      <li>Only requests in scope, one at a time, with a delay.</li>
      <li>You confirm every host before its first request.</li>
      <li>Requests that look like logout, delete or payment, and methods like POST, are left out unless you tick them one by one.</li>
    </ul>
    <div class="row"><button id="aEnable" class="primary">Turn on until the app closes</button></div>
  </div></div>
  <div id="aSetup" class="split h hidden" data-split="active">
    <div class="pane table-pane">
      <table>
        <thead><tr><th class="c-check"><input type="checkbox" id="aAll" title="Tick all requests without a warning"></th><th class="c-m">Method</th><th>URL</th><th class="c-risk">Look first</th></tr></thead>
        <tbody id="aBody"></tbody>
      </table>
      <div id="aEmpty" class="empty"><h4 id="aEmptyTitle"></h4><p id="aEmptyText"></p></div>
    </div>
    <div class="gutter"></div>
    <div class="pane"><div class="form">
      <div class="card-head"><b id="aPicked"></b><button id="aReload" class="icon-btn">Refresh list</button></div>
      <div class="field"><span>Checks</span><div id="aChecks" class="achecks"></div></div>
      <div class="grid2">
        <label class="field"><span>Delay (ms)</span><input id="aDelay" type="number" min="200" max="60000" value="500"></label>
        <label class="field"><span>Most requests</span><input id="aMax" type="number" min="1" max="3000" value="300"></label>
      </div>
      <div class="field"><span>Confirmed hosts</span><div id="aHosts" class="ahosts"></div></div>
      <div class="field hidden" id="aSkippedBox"><span>Left out in the last run</span><div id="aSkipped" class="askipped"></div></div>
    </div></div>
  </div>`;
wireSplit($('aSetup'));

const CHECK_HINTS = {
  reflect: 'Sends a marker with < and quotes, looks for it unescaped in the page',
  errors: 'Adds one quote, looks for database errors',
  redirect: 'Puts an address that does not exist in redirect parameters',
  path: 'Compares name, x/../name and x/name. Asks for no other file.',
  cors: 'Sends a foreign Origin header, looks if it is copied back',
};
let aState = { enabled: false, hosts: [], state: 'idle', checks: [], skipped: [], sent: 0, max: 0, found: 0 };
let aTargets = { items: [], empty: true, more: 0 };
const aPick = new Set();
const aOff = new Set(); // checks that are not wanted

async function loadTargets() {
  try {
    aTargets = await call('activeTargets');
    const ids = new Set(aTargets.items.map((t) => t.id));
    for (const id of aPick) if (!ids.has(id)) aPick.delete(id);
    renderTargets();
  } catch (e) { fail(e); }
}

function renderTargets() {
  const body = $('aBody');
  body.textContent = '';
  const active = aState.state === 'running' || aState.state === 'paused';
  for (const t of aTargets.items) {
    const tr = el('tr', aPick.has(t.id) ? 'on' : '');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = aPick.has(t.id);
    box.disabled = active;
    box.onchange = () => { if (box.checked) aPick.add(t.id); else aPick.delete(t.id); renderTargets(); };
    const c = el('td');
    c.append(box);
    const m = el('td');
    m.append(el('span', `m ${t.method}`, t.method));
    const [host, path] = splitUrl(t.url);
    const where = td(path, 'path', t.url);
    where.append(el('span', 'ahost', host));
    tr.append(c, m, where, td(t.risk, 'risk', t.risk));
    body.append(tr);
  }
  const safe = aTargets.items.filter((t) => !t.risk);
  $('aAll').checked = safe.length > 0 && safe.every((t) => aPick.has(t.id));
  $('aAll').disabled = active || !safe.length;
  $('aEmpty').classList.toggle('hidden', aTargets.items.length > 0);
  $('aEmptyTitle').textContent = aTargets.empty ? 'The scope is empty' : 'Nothing in scope yet';
  $('aEmptyText').textContent = aTargets.empty ? 'Add the hosts you are allowed to test to the scope first.' : 'Use the site through StopMyReq. Its requests show up here.';
  const risky = aTargets.items.filter((t) => t.risk && aPick.has(t.id)).length;
  $('aPicked').textContent = `${plural(aPick.size, 'request')} ticked${risky ? `, ${risky} with a warning` : ''}`;
  renderActive();
}

function renderActive() {
  const s = aState;
  const active = s.state === 'running' || s.state === 'paused';
  $('aOn').checked = s.enabled;
  $('aOff').classList.toggle('hidden', s.enabled);
  $('aSetup').classList.toggle('hidden', !s.enabled);
  for (const id of ['aStart', 'aPause', 'aStop']) $(id).classList.toggle('hidden', !s.enabled);
  $('aStart').disabled = active || !aPick.size || aOff.size >= s.checks.length;
  $('aPause').disabled = !active;
  $('aPause').textContent = s.state === 'paused' ? 'Resume' : 'Pause';
  $('aStop').disabled = !active;
  $('aStop').classList.toggle('stop-on', active);
  const word = { running: 'Running', paused: 'Paused', done: 'Finished', stopped: 'Stopped' }[s.state];
  $('aInfo').textContent = s.enabled && word ? `${word}, ${plural(s.sent, 'request')}, ${plural(s.found, 'finding')}${s.by ? `, started by ${s.by}` : ''}${s.current ? `, ${s.current}` : ''}` : '';
  $('aInfo').title = s.current || '';
  $('aNote').textContent = s.reason || '';
  $('aNote').classList.toggle('hidden', !s.reason);

  const hosts = $('aHosts');
  hosts.textContent = '';
  if (!s.hosts.length) hosts.append(el('span', 'muted', 'None yet. You are asked when you press Start.'));
  for (const h of s.hosts) {
    const chip = el('span', 'nstep');
    const x = el('button', 'rtab-x', '×');
    x.title = 'Take the confirmation back';
    x.onclick = () => call('activeConfirm', { host: h, allowed: false }).then(onActive).catch(fail);
    chip.append(el('span', '', h), x);
    hosts.append(chip);
  }
  $('aSkippedBox').classList.toggle('hidden', !s.skipped.length);
  $('aSkipped').textContent = '';
  for (const x of s.skipped.slice(0, 50)) $('aSkipped').append(el('div', 'ellipsis', `${x.why}: ${x.url}`));

  const box = $('aChecks');
  if (box.children.length !== s.checks.length) {
    box.textContent = '';
    for (const c of s.checks) {
      const l = el('label', 'check');
      const i = el('input');
      i.type = 'checkbox';
      i.checked = !aOff.has(c.id);
      i.onchange = () => { if (i.checked) aOff.delete(c.id); else aOff.add(c.id); renderActive(); };
      const t = el('span', '', c.name);
      t.append(el('small', '', CHECK_HINTS[c.id] || ''));
      l.append(i, t);
      box.append(l);
    }
  }
}

function onActive(s) {
  const before = aState.state;
  aState = s;
  if (before !== s.state) renderTargets(); else renderActive();
}

// Asks for one host. Resolves to true only after the box is ticked and the button pressed.
function askHost(host) {
  return new Promise((resolve) => {
    const back = el('div', 'modal-back');
    const box = el('div', 'modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const label = el('label', 'check');
    const tick = el('input');
    tick.type = 'checkbox';
    label.append(tick, el('span', '', `${host} is mine, or I have permission to test it`));
    const row = el('div', 'row');
    const no = el('button', '', 'Cancel');
    const yes = el('button', 'primary', 'Confirm host');
    yes.disabled = true;
    tick.onchange = () => { yes.disabled = !tick.checked; };
    const end = (v) => { document.removeEventListener('keydown', onKey, true); back.remove(); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); end(false); } };
    document.addEventListener('keydown', onKey, true);
    no.onclick = () => end(false);
    yes.onclick = () => end(tick.checked);
    row.append(el('span', 'toolbar-spacer'), no, yes);
    box.append(el('h3', '', 'Are you allowed to test this host?'), el('pre', 'cmd', host),
      el('p', 'desc', 'StopMyReq will send it requests with changed values. Testing without permission is against the law in many places.'), label, row);
    back.append(box);
    document.body.append(back);
    tick.focus();
  });
}

$('aStart').onclick = async () => {
  try {
    const picked = aTargets.items.filter((t) => aPick.has(t.id));
    for (const host of new Set(picked.map((t) => t.host))) {
      if (aState.hosts.includes(host)) continue;
      if (!await askHost(host)) return;
      onActive(await call('activeConfirm', { host, allowed: true }));
    }
    onActive(await call('activeStart', { opts: {
      ids: picked.map((t) => t.id), careful: picked.filter((t) => t.risk).map((t) => t.id),
      checks: aState.checks.map((c) => c.id).filter((id) => !aOff.has(id)), delay: $('aDelay').value, max: $('aMax').value,
    } }));
  } catch (e) { fail(e); }
};
const setActive = (on) => call('activeEnable', { on }).then((s) => { onActive(s); if (on) loadTargets(); }).catch(fail);
$('aOn').onchange = (e) => setActive(e.target.checked);
$('aEnable').onclick = () => setActive(true);
$('aPause').onclick = () => call(aState.state === 'paused' ? 'activeResume' : 'activePause').catch(fail);
$('aStop').onclick = () => call('activeStop').catch(fail);
$('aReload').onclick = loadTargets;
$('aAll').onchange = (e) => {
  for (const t of aTargets.items) if (!t.risk) { if (e.target.checked) aPick.add(t.id); else aPick.delete(t.id); }
  renderTargets();
};
document.querySelector('nav [data-tab="checks"]').addEventListener('click', () => { if (fWhich.value === 'active') loadTargets(); });
window.smr.onEvent((m) => {
  if (m.type === 'active') onActive(m.data);
  else if (m.type === 'history-clear') { aPick.clear(); aTargets = { items: [], empty: aTargets.empty, more: 0 }; renderTargets(); } // the ids belong to other requests now
});
call('activeState').then(onActive).catch(fail);
