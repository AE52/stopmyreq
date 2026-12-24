// Checks screen: findings per host, details, export.
addScreen({
  id: 'checks', label: 'Checks', badge: 'fCount',
  icon: '<path d="M12 3l8 3v6c0 5-3.4 8-8 9-4.6-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
  html: `
    <div class="toolbar">
      <div class="segmented" id="fWhich"><button data-v="findings" class="on">Findings</button><button data-v="active">Active checks</button></div>
      <div class="tools" id="fTools">
        <div class="segmented" id="fSeverity">
          <button data-v="" class="on">All</button><button data-v="high">High</button><button data-v="medium">Medium</button><button data-v="low">Low</button><button data-v="info">Info</button>
        </div>
        <input id="fFilter" class="filter" placeholder="Filter by host or text">
        <label class="check" title="Looks at recorded responses. Sends nothing."><input type="checkbox" id="fPassive"> Passive checks</label>
        <div class="row push">
          <span id="fInfo" class="muted"></span>
          <button id="fHtml">Export HTML</button>
          <button id="fJson">Export JSON</button>
          <button id="fClear" class="danger-ghost">Clear</button>
        </div>
      </div>
      <div class="tools hidden" id="aTools"></div>
    </div>
    <div class="subview" id="fView">
      <div class="split h" data-split="checks">
        <div class="pane">
          <div id="fList" class="flist"></div>
          <div id="fEmpty" class="empty"><h4 id="fEmptyTitle"></h4><p id="fEmptyText"></p></div>
        </div>
        <div class="gutter"></div>
        <div class="pane"><div id="fDetail" class="fdetail"></div></div>
      </div>
    </div>
    <div class="subview hidden" id="aView"></div>`,
});

let findings = { items: [], dropped: 0, checked: 0, skipped: 0 };
let fSel = null;
let fShown = [];
const fSeverity = segmented('fSeverity', () => renderFindings());
const fWhich = segmented('fWhich', (v) => {
  for (const id of ['fTools', 'fView']) $(id).classList.toggle('hidden', v !== 'findings');
  for (const id of ['aTools', 'aView']) $(id).classList.toggle('hidden', v !== 'active');
  if (v === 'active') loadTargets();
});
const SEV = ['high', 'medium', 'low', 'info'];

async function loadFindings() {
  try { findings = await call('findings'); renderFindings(); } catch (e) { fail(e); }
}

function renderFindings() {
  const f = $('fFilter').value.trim().toLowerCase();
  fShown = findings.items.filter((x) => (!fSeverity.value || x.severity === fSeverity.value)
    && (!f || `${x.host} ${x.title} ${x.evidence}`.toLowerCase().includes(f)));
  if (!fShown.some((x) => x.id === fSel)) fSel = fShown[0]?.id ?? null;

  const list = $('fList');
  const keep = list.scrollTop;
  list.textContent = '';
  let host = null;
  for (const x of fShown) {
    if (x.host !== host) {
      host = x.host;
      const head = el('div', 'fhost');
      const own = fShown.filter((y) => y.host === host);
      head.append(el('b', 'ellipsis', host), el('span', 'muted', SEV.map((s) => [own.filter((y) => y.severity === s).length, s]).filter(([n]) => n).map(([n, s]) => `${n} ${s}`).join(', ')));
      list.append(head);
    }
    const row = el('div', `frow${x.id === fSel ? ' sel' : ''}`);
    row.append(el('span', `sev ${x.severity}`, x.severity), el('span', 'ellipsis', x.title));
    if (x.kind !== 'passive') row.append(el('span', 'chip', x.kind));
    row.append(el('span', 'muted fcount', `×${x.count}`));
    row.onclick = () => { fSel = x.id; renderFindings(); };
    list.append(row);
  }
  list.scrollTop = keep;

  const total = findings.items.length;
  $('fCount').textContent = total || '';
  $('fInfo').textContent = [total === fShown.length ? plural(total, 'finding') : `${fShown.length} of ${total}`,
    findings.skipped && `${findings.skipped} skipped`, findings.dropped && `${findings.dropped} left out, the list is full`].filter(Boolean).join(' · ');
  $('fInfo').title = `${plural(findings.checked, 'response')} checked`;
  $('fEmpty').classList.toggle('hidden', fShown.length > 0);
  $('fEmptyTitle').textContent = total ? 'Nothing matches the filter' : 'No findings';
  $('fEmptyText').textContent = total ? 'Try another severity or text.' : `Recorded responses are checked for common problems. That sends nothing to the server. ${plural(findings.checked, 'response')} checked so far.`;
  for (const id of ['fHtml', 'fJson']) $(id).disabled = !fShown.length;
  $('fClear').disabled = !total;
  renderFinding(fShown.find((x) => x.id === fSel));
}

function renderFinding(x) {
  const d = $('fDetail');
  d.textContent = '';
  if (!x) return;
  const head = el('div', 'fd-head');
  head.append(el('span', `sev ${x.severity}`, x.severity), el('span', 'muted', x.host), el('span', 'muted', { active: 'Active check', script: 'Added by a script' }[x.kind] || 'Passive check'));
  d.append(head, el('h3', '', x.title), el('h4', '', 'Evidence'), el('pre', 'cmd', x.evidence), el('h4', '', 'Advice'), el('p', '', x.advice),
    el('h4', '', `Seen ${plural(x.count, 'time')}${x.count > x.urls.length ? ', for example' : ''}`));
  if (x.notes?.length) {
    const seen = d.lastChild;
    seen.before(el('h4', '', 'Notes from scripts'), ...x.notes.map((n) => el('p', '', `${n.by}: ${n.text}`)));
  }
  x.urls.forEach((u, i) => {
    const row = el('div', 'fd-url');
    row.append(el('code', '', u));
    const id = x.entries[i];
    if (id && hist.has(id)) {
      const b = el('button', 'icon-btn', 'Show');
      b.title = 'Show in History';
      b.onclick = () => { showTab('history'); selectHistory(id, true); };
      row.append(b);
    }
    d.append(row);
  });
}

async function exportFindings(format) {
  try {
    const r = await call('exportFindings', { format, ids: fShown.map((x) => x.id) });
    if (r) toast(`Saved ${plural(r.count, 'finding')} to ${r.path.split(/[\\/]/).pop()}`, 'ok');
  } catch (e) { fail(e); }
}

$('fFilter').oninput = renderFindings;
$('fPassive').onchange = (e) => set({ passiveChecks: e.target.checked });
$('fHtml').onclick = () => exportFindings('html');
$('fJson').onclick = () => exportFindings('json');
$('fClear').onclick = () => call('clearFindings').then(loadFindings).catch(fail);
window.smr.onEvent((m) => {
  if (m.type === 'findings') {
    $('fCount').textContent = m.count || '';
    if (activeTab() === 'checks') loadFindings(); // the list can be long, so draw it only while it is on screen
  }
  if (m.type === 'status') $('fPassive').checked = m.settings.passiveChecks !== false;
});
$('fPassive').checked = true;
onTab.push((name) => { if (name === 'checks') loadFindings(); });
loadFindings();
