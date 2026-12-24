// Runner screen: marked request, payloads and limits on one view, results on the other.
addScreen({
  id: 'runner', label: 'Runner', badge: 'nCount',
  icon: '<path d="M4 5h9M4 12h6M4 19h9"/><path d="M15 8l6 4-6 4z"/>',
  html: `
    <div class="toolbar">
      <button id="nStart" class="primary">Start</button>
      <button id="nPause">Pause</button>
      <button id="nStop" class="danger-ghost">Stop</button>
      <div class="segmented" id="nView"><button data-v="setup" class="on">Setup</button><button data-v="results">Results</button></div>
      <span id="nInfo" class="muted ellipsis"></span>
      <div class="toolbar-spacer"></div>
      <progress id="nBar" class="hidden" max="1" value="0"></progress>
    </div>
    <div id="nNote" class="notebar hidden"></div>

    <div id="nSetup" class="subview">
      <div class="split h" data-split="runner-setup">
        <div class="pane">
          <div class="pane-head"><span>Request</span><button id="nMark" class="icon-btn copy" title="Put marks around the selected text">Mark selection</button><button id="nUnmark" class="icon-btn">Clear marks</button>
            <div class="segmented tiny" id="nScheme"><button data-v="https:" class="on">HTTPS</button><button data-v="http:">HTTP</button></div></div>
          <textarea id="nReq" class="code" spellcheck="false" placeholder="Send a request here from History or Repeater. Then select a value and press Mark selection."></textarea>
        </div>
        <div class="gutter"></div>
        <div class="pane"><div class="form">
          <label class="field"><span>How to fill the positions</span>
            <select id="nMode">
              <option value="each">One list, one position at a time</option>
              <option value="together">One list, same payload in every position</option>
              <option value="paired">Paired lists, first with first</option>
              <option value="combinations">All combinations of the lists</option>
            </select></label>
          <div id="nLists" class="nlists"></div>
          <div class="grid3">
            <label class="field"><span>At the same time</span><input id="nConc" type="number" min="1" max="10" value="2"></label>
            <label class="field"><span>Delay (ms)</span><input id="nDelay" type="number" min="0" max="60000" value="200"></label>
            <label class="field"><span>Most requests</span><input id="nMax" type="number" min="1" max="20000" value="500"></label>
          </div>
          <label class="field"><span>Match in response <small>optional</small></span><input id="nMatch" spellcheck="false" placeholder="Text to look for"></label>
          <div class="checks">
            <label class="check"><input type="checkbox" id="nRegex"> Match is a regex</label>
            <label class="check"><input type="checkbox" id="nFollow"> Follow redirects in scope</label>
            <label class="check"><input type="checkbox" id="nLimit" checked> Pause on 429 or 503</label>
          </div>
        </div></div>
      </div>
    </div>

    <div id="nResults" class="subview hidden">
      <div class="toolbar sub">
        <input id="nFilter" class="filter" placeholder="Filter by payload or error">
        <input id="nStatus" class="filter short" placeholder="Status, e.g. 200 or 4xx">
        <label class="check"><input type="checkbox" id="nOnlyMatch"> Only matches</label>
        <div class="toolbar-spacer"></div>
        <span id="nShown" class="muted"></span>
        <button id="nClear" class="danger-ghost">Clear results</button>
      </div>
      <div class="split v" data-split="runner-results">
        <div class="pane table-pane">
          <table id="nTable">
            <thead><tr><th class="c-id" data-k="n">#</th><th data-k="payload">Payload</th><th class="c-s" data-k="status">Status</th><th class="c-n" data-k="size">Length</th><th class="c-n" data-k="ms">Time</th><th class="c-n" data-k="match">Match</th><th data-k="note">Note</th></tr></thead>
            <tbody id="nBody"></tbody>
          </table>
          <div id="nEmpty" class="empty"><h4>No results yet</h4><p>Results show up here while the run goes on.</p></div>
        </div>
        <div class="gutter"></div>
        <div class="split h inner" data-split="runner-detail">
          <div class="pane"><div class="pane-head"><span>Request</span><button class="icon-btn copy" data-send="nOutReq" title="Use this in another tool">Send to ▾</button></div><pre id="nOutReq" class="code view"></pre></div>
          <div class="gutter"></div>
          <div class="pane"><div class="pane-head"><span>Response</span><button class="icon-btn copy" data-send="nOutRes" title="Use this in another tool">Send to ▾</button></div><pre id="nOutRes" class="code view"></pre></div>
        </div>
      </div>
    </div>`,
});

const N_SHOW = 1000; // rows drawn at once
let nSteps = [];
let nLists = [newList()];
let nRows = [];
let nState = { state: 'idle', sent: 0, count: 0, total: 0 };
let nSel = null;
let nSort = { k: 'n', dir: 1 };
let nTimer = null;
let nDraw = null;
let nPlan = null;
let nTry = 0;

function newList() { return { type: 'list', text: '', from: 1, to: 100, step: 1, pad: 0, file: null, steps: [] }; }
const nView = segmented('nView', (v) => showRunnerView(v));
const nScheme = segmented('nScheme', () => nPreview());

function showRunnerView(v) {
  nView.set(v);
  $('nSetup').classList.toggle('hidden', v !== 'setup');
  $('nResults').classList.toggle('hidden', v !== 'results');
}

function runnerConfig() {
  return {
    raw: $('nReq').value, scheme: nScheme.value, mode: $('nMode').value,
    lists: nLists.map(({ type, text, from, to, step, pad, file, steps }) => ({ type, text, from, to, step, pad, file: file?.id, steps })),
    concurrency: $('nConc').value, delay: $('nDelay').value, max: $('nMax').value, follow: $('nFollow').checked,
    match: { text: $('nMatch').value, regex: $('nRegex').checked }, pauseOnLimit: $('nLimit').checked,
  };
}

// ---------- setup ----------

function renderLists() {
  const marks = ($('nReq').value.match(/⟦[^⟦⟧]*⟧/g) || []);
  const single = ['each', 'together'].includes($('nMode').value);
  const want = single ? 1 : Math.max(1, marks.length);
  while (nLists.length < want) nLists.push(newList());
  const box = $('nLists');
  box.textContent = '';
  nLists.slice(0, want).forEach((l, i) => box.append(listBox(l, single ? 'Payloads' : `Payloads for position ${i + 1}${marks[i] ? ` (${marks[i].slice(1, -1).slice(0, 24) || 'empty'})` : ''}`)));
}

function listBox(l, title) {
  const box = el('div', 'nlist');
  const head = el('div', 'nlist-head');
  const type = el('div', 'segmented tiny');
  for (const [v, label] of [['list', 'List'], ['range', 'Numbers'], ['file', 'File']]) {
    const b = el('button', l.type === v ? 'on' : '', label);
    b.onclick = () => { l.type = v; renderLists(); nPreview(); };
    type.append(b);
  }
  head.append(el('b', 'ellipsis', title), type);
  box.append(head);

  if (l.type === 'list') {
    const t = el('textarea', 'nlist-text');
    t.spellcheck = false;
    t.placeholder = 'One payload per line';
    t.value = l.text;
    t.oninput = () => { l.text = t.value; nPreview(); };
    box.append(t);
  } else if (l.type === 'range') {
    const row = el('div', 'grid4');
    for (const [k, label] of [['from', 'From'], ['to', 'To'], ['step', 'Step'], ['pad', 'Digits']]) {
      const f = el('label', 'field');
      const input = el('input');
      input.type = 'number';
      input.value = l[k];
      if (k === 'pad') input.title = 'Fill up with zeros to this many digits';
      input.oninput = () => { l[k] = input.value; nPreview(); };
      f.append(el('span', '', label), input);
      row.append(f);
    }
    box.append(row);
  } else {
    const row = el('div', 'row');
    const b = el('button', '', 'Choose file…');
    b.onclick = async () => {
      try { const f = await call('runnerFile'); if (f) { l.file = f; renderLists(); nPreview(); } } catch (e) { fail(e); }
    };
    row.append(b, el('span', 'muted ellipsis', l.file ? `${l.file.name}, ${l.file.id ? plural(l.file.count, 'line') : 'choose it again'}` : 'One payload per line, up to 10 MB'));
    box.append(row);
  }

  const steps = el('div', 'nsteps');
  l.steps.forEach((s, i) => {
    const info = nSteps.find((x) => x.id === s.op);
    const chip = el('span', 'nstep');
    chip.append(el('span', '', info?.name || s.op));
    if (info?.arg) {
      const input = el('input');
      input.value = s.arg || '';
      input.placeholder = 'text';
      input.spellcheck = false;
      input.oninput = () => { s.arg = input.value; nPreview(); };
      chip.append(input);
    }
    const x = el('button', 'rtab-x', '×');
    x.title = 'Remove this step';
    x.onclick = () => { l.steps.splice(i, 1); renderLists(); nPreview(); };
    chip.append(x);
    steps.append(chip);
  });
  const add = el('select');
  add.title = 'Change every payload before it is sent';
  const none = el('option', '', '+ Processing step');
  none.value = '';
  add.append(none);
  for (const s of nSteps) { const o = el('option', '', s.name); o.value = s.id; add.append(o); }
  add.onchange = () => { if (add.value) { l.steps.push({ op: add.value, arg: '' }); renderLists(); nPreview(); } };
  steps.append(add);
  box.append(steps);
  return box;
}

function nPreview() {
  clearTimeout(nTimer);
  nTimer = setTimeout(async () => {
    const id = ++nTry;
    let plan;
    try { plan = await call('runnerPreview', { cfg: runnerConfig() }); } catch (e) { plan = { error: cleanErr(e) }; }
    if (id !== nTry) return;
    nPlan = plan;
    renderRunner();
  }, 200);
}

function markSelection() {
  const t = $('nReq');
  const a = t.selectionStart;
  const b = t.selectionEnd;
  const text = t.value.slice(a, b);
  if (/[⟦⟧]/.test(text)) return toast('The selection already has a mark', 'error');
  t.focus();
  t.setRangeText(`⟦${text}⟧`, a, b, 'select');
  t.oninput();
}

function toRunner(raw, url) {
  $('nReq').value = raw.replace(/[⟦⟧]/g, '');
  try { nScheme.set(new URL(url).protocol === 'http:' ? 'http:' : 'https:'); } catch {}
  showTab('runner');
  showRunnerView('setup');
  $('nReq').oninput();
}
sendTargets.unshift({ label: 'Runner', request: true, run: ({ text, url }) => toRunner(text, url) });

$('nReq').oninput = () => { renderLists(); nPreview(); };
$('nMark').onmousedown = (e) => e.preventDefault();
$('nMark').onclick = markSelection;
$('nUnmark').onclick = () => { $('nReq').value = $('nReq').value.replace(/[⟦⟧]/g, ''); $('nReq').oninput(); };
$('nMode').onchange = () => { renderLists(); nPreview(); };
for (const id of ['nConc', 'nDelay', 'nMax', 'nMatch']) $(id).oninput = nPreview;
for (const id of ['nRegex', 'nFollow', 'nLimit']) $(id).onchange = nPreview;

// The setup goes into project files. Results do not, and a payload file only by name.
window.projectSections.runner = {
  get: () => ({ ...runnerConfig(), lists: nLists.map(({ file, ...l }) => ({ ...l, file: file?.name })) }),
  set: (d) => {
    const str = (v, def) => (['string', 'number'].includes(typeof v) ? String(v) : def);
    $('nReq').value = asText(d?.raw);
    nScheme.set(oneOf(['http:', 'https:'], d?.scheme, 'https:'));
    $('nMode').value = oneOf([...$('nMode').options].map((o) => o.value), d?.mode, 'each');
    nLists = (Array.isArray(d?.lists) ? d.lists : []).slice(0, 50).map((l) => ({
      type: oneOf(['list', 'range', 'file'], l?.type, 'list'), text: asText(l?.text), from: str(l?.from, '1'), to: str(l?.to, '100'), step: str(l?.step, '1'), pad: str(l?.pad, '0'),
      file: asText(l?.file) ? { name: l.file } : null,
      steps: (Array.isArray(l?.steps) ? l.steps : []).filter((s) => nSteps.some((x) => x.id === s?.op)).slice(0, 20).map((s) => ({ op: s.op, arg: asText(s.arg) })),
    }));
    for (const [id, v, def] of [['nConc', d?.concurrency, '2'], ['nDelay', d?.delay, '200'], ['nMax', d?.max, '500']]) $(id).value = str(v, def);
    $('nMatch').value = asText(d?.match?.text);
    $('nRegex').checked = !!d?.match?.regex;
    $('nFollow').checked = !!d?.follow;
    $('nLimit').checked = d?.pauseOnLimit !== false;
    showRunnerView('setup');
    renderLists();
    nPreview();
  },
};

// ---------- state ----------

function renderRunner() {
  const s = nState;
  const active = s.state === 'running' || s.state === 'paused';
  $('nStart').disabled = active || !nPlan || !!nPlan.error || !!nPlan.blocked;
  $('nPause').disabled = !active;
  $('nPause').textContent = s.state === 'paused' ? 'Resume' : 'Pause';
  $('nStop').disabled = !active;
  $('nStop').classList.toggle('stop-on', active);
  $('nClear').disabled = active || !nRows.length;
  $('nCount').textContent = active ? `${s.sent}/${s.count}` : '';
  $('nBar').classList.toggle('hidden', !active);
  $('nBar').value = s.count ? s.sent / s.count : 0;

  let info = '';
  let note = '';
  if (active || (nView.value === 'results' && s.state !== 'idle')) {
    const word = { running: 'Running', paused: 'Paused', done: 'Finished', stopped: 'Stopped' }[s.state];
    info = `${word}, ${s.sent.toLocaleString('en-US')} of ${s.count.toLocaleString('en-US')}`;
    if (s.count < s.total) info += ` (${s.total.toLocaleString('en-US')} possible)`;
    if (s.by) info += `, started by ${s.by}`;
    note = s.reason;
  } else if (nPlan?.error) info = nPlan.error;
  else if (nPlan) {
    info = `${plural(nPlan.positions, 'position')}, ${plural(nPlan.count, 'request')}`;
    if (nPlan.count < nPlan.total) info += ` of ${nPlan.total.toLocaleString('en-US')} possible`;
    note = nPlan.blocked;
  }
  $('nInfo').textContent = info;
  $('nInfo').title = info;
  $('nNote').textContent = note;
  $('nNote').classList.toggle('hidden', !note);
}

function onRunner(data) {
  const { rows = [], ...s } = data;
  if (s.run !== nState.run) resetResults(); // a new run, or the results were cleared
  nState = s;
  if (rows.length) nRows.push(...rows);
  renderRunner();
  if (rows.length) drawRows();
}

function resetResults() {
  nRows = [];
  nSel = null;
  setView('nOutReq', '', 'Select a result above.');
  setView('nOutRes', '');
  drawRows();
}

$('nStart').onclick = async () => {
  try {
    onRunner(await call('runnerStart', { cfg: runnerConfig() }));
    showRunnerView('results');
    renderRunner();
  } catch (e) { fail(e); }
};
$('nPause').onclick = () => call(nState.state === 'paused' ? 'runnerResume' : 'runnerPause').catch(fail);
$('nStop').onclick = () => call('runnerStop').catch(fail);
$('nClear').onclick = async () => {
  try { onRunner(await call('runnerClear')); } catch (e) { fail(e); }
};

// ---------- results ----------

const SORT_KEYS = {
  n: (r) => r.n, payload: (r) => r.values.join(' '), status: (r) => r.status ?? -1, size: (r) => r.size ?? -1, ms: (r) => r.ms ?? -1,
  match: (r) => (r.match == null ? -1 : Number(r.match)), note: (r) => r.error || r.note,
};

function statusFilter(text) {
  const want = text.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!want.length) return () => true;
  return (r) => want.some((w) => (/^\dxx$/.test(w) ? String(r.status ?? '')[0] === w[0] : /^err/.test(w) ? !!r.error : String(r.status ?? '').startsWith(w)));
}

function drawRows() {
  if (nDraw) return;
  nDraw = requestAnimationFrame(() => {
    nDraw = null;
    const f = $('nFilter').value.trim().toLowerCase();
    const byStatus = statusFilter($('nStatus').value);
    const only = $('nOnlyMatch').checked;
    const list = nRows.filter((r) => byStatus(r) && (!only || r.match) && (!f || `${r.values.join(' ')} ${r.error} ${r.note}`.toLowerCase().includes(f)));
    const key = SORT_KEYS[nSort.k];
    list.sort((a, b) => {
      const x = key(a); const y = key(b);
      const c = typeof x === 'string' ? x.localeCompare(y, undefined, { numeric: true }) : x - y;
      return (c || a.n - b.n) * nSort.dir;
    });
    const body = $('nBody');
    body.textContent = '';
    for (const r of list.slice(0, N_SHOW)) {
      const tr = el('tr', r.n === nSel ? 'sel' : '');
      const st = el('td');
      st.append(el('span', `st ${r.error ? 'e' : `s${String(r.status)[0]}`}`, r.error ? 'error' : r.status));
      const payload = r.values.join('  |  ');
      tr.append(td(r.n, 'id'), td((r.position ? `${r.position}: ` : '') + payload, 'path', payload), st, td(r.size ?? '', 'n'), td(r.ms != null ? `${r.ms} ms` : '', 'n'),
        td(r.match == null ? '' : r.match ? 'yes' : 'no', r.match ? 'n hit' : 'n'), td(r.error || r.note, 'dim', r.error || r.note));
      tr.onclick = () => selectResult(r.n);
      body.append(tr);
    }
    $('nEmpty').classList.toggle('hidden', nRows.length > 0);
    $('nShown').textContent = !nRows.length ? '' : list.length > N_SHOW ? `First ${N_SHOW.toLocaleString('en-US')} of ${list.length.toLocaleString('en-US')} shown`
      : list.length === nRows.length ? plural(list.length, 'result') : `${list.length} of ${nRows.length}`;
    for (const th of $('nTable').querySelectorAll('th')) th.dataset.dir = th.dataset.k === nSort.k ? (nSort.dir > 0 ? '▲' : '▼') : '';
  });
}

async function selectResult(n) {
  nSel = n;
  drawRows();
  try {
    const d = await call('runnerDetail', { n });
    if (nSel !== n) return;
    setView('nOutReq', d.request);
    setView('nOutRes', d.response);
    $('nOutReq').dataset.url = requestTarget(d.request, d.scheme).split(' ')[1] || '';
  } catch (e) { fail(e); }
}

for (const th of $('nTable').querySelectorAll('th')) {
  th.onclick = () => { nSort = { k: th.dataset.k, dir: nSort.k === th.dataset.k ? -nSort.dir : 1 }; drawRows(); };
}
for (const id of ['nFilter', 'nStatus']) $(id).oninput = drawRows;
$('nOnlyMatch').onchange = drawRows;

SEND_SOURCES.nOutReq = () => ({ label: `Runner result ${nSel} request`, url: $('nOutReq').dataset.url });
SEND_SOURCES.nOutRes = () => ({ label: `Runner result ${nSel} response` });
sendTargets.unshift({ label: 'Repeater', request: true, run: ({ text, url }) => toRepeater(text, url) });

window.smr.onEvent((m) => {
  if (m.type === 'runner') onRunner(m.data);
  // Scope or kill switch may have changed: refresh the hint under the toolbar
  else if (m.type === 'status' && activeTab() === 'runner' && nView.value === 'setup' && $('nReq').value) nPreview();
});
$('nTable').closest('section').querySelectorAll('[data-send]').forEach(wireSendButton);

call('runnerState').then(({ steps, ...s }) => {
  nSteps = steps;
  resetResults();
  nState.run = s.run;
  onRunner(s);
  renderLists();
  nPreview();
  drawRows();
}).catch(fail);
