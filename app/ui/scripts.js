// Scripts screen: list, editor, test on a recorded request, log.
addScreen({
  id: 'scripts', label: 'Scripts', badge: 'spCount',
  icon: '<path d="M8 4H6.5A1.5 1.5 0 0 0 5 5.5v4L3 12l2 2.5v4A1.5 1.5 0 0 0 6.5 20H8M16 4h1.5A1.5 1.5 0 0 1 19 5.5v4l2 2.5-2 2.5v4a1.5 1.5 0 0 1-1.5 1.5H16"/><path d="M10 9l4 3-4 3"/>',
  html: `
    <div class="toolbar">
      <button id="spAdd" class="primary">New script</button>
      <button id="spUp" title="Run this script earlier">Move up</button>
      <button id="spDown" title="Run this script later">Move down</button>
      <button id="spDel" class="danger-ghost">Delete</button>
      <div class="toolbar-spacer"></div>
      <span id="spInfo" class="muted"></span>
    </div>
    <div class="split h" data-split="scripts">
      <div class="pane rules-pane">
        <div id="spList" class="ru-list"></div>
        <div id="spEmpty" class="empty">
          <h4>No scripts</h4>
          <p>A few lines of JavaScript can change requests and responses, or add notes to findings.</p>
          <button id="spFirst" class="primary">New script</button>
        </div>
      </div>
      <div class="gutter"></div>
      <div class="split v inner" data-split="scripts-side">
        <div class="pane sp-edit">
          <div class="pane-head">
            <input id="spName" class="grow" placeholder="Name" aria-label="Name" spellcheck="false" maxlength="100">
            <label class="check" title="Only for requests and findings that match the scope rules"><input type="checkbox" id="spScope"> Only in scope</label>
            <button id="spRevert" class="mini">Revert</button>
            <button id="spSave" class="mini primary">Save</button>
          </div>
          <div id="spFrom" class="sp-from hidden"></div>
          <textarea id="spCode" class="code" spellcheck="false" aria-label="Code"></textarea>
        </div>
        <div class="gutter"></div>
        <div class="pane sp-out">
          <div class="pane-head">
            <div class="segmented" id="spView"><button data-v="test" class="on">Test</button><button data-v="log">Log <span id="spErrors" class="seg-count"></span></button><button data-v="help">Help</button></div>
            <select id="spSample" class="grow" aria-label="Recorded request to test the script on"></select>
            <div class="segmented" id="spSide"><button data-v="request" class="on">Request</button><button data-v="response">Response</button></div>
            <button id="spRun" class="mini">Run test</button>
            <button id="spClear" class="mini hidden">Clear</button>
          </div>
          <div id="spHits" class="ru-hits hidden"></div>
          <pre id="spDiff" class="code view"></pre>
          <div id="spLog" class="sp-log hidden" role="log" tabindex="0"></div>
          <div id="spHelp" class="sp-help hidden">
            <p>Write one or more of these functions. They can be <code>async</code>.</p>
            <dl>
              <dt>onRequest(req)</dt><dd>Before a request is sent. Change <code>req.method</code>, <code>req.url</code>, <code>req.headers</code> or <code>req.body</code>.</dd>
              <dt>onResponse(res, req)</dt><dd>Before the browser gets the answer. Change <code>res.status</code>, <code>res.statusText</code>, <code>res.headers</code> or <code>res.body</code>.</dd>
              <dt>onFinding(finding)</dt><dd>For each new finding. <code>finding.note(text)</code> adds a note, <code>finding.add({ severity, title, evidence, advice })</code> adds a finding.</dd>
              <dt>Headers</dt><dd>A list of <code>[name, value]</code>. Shorter: <code>req.header(name)</code>, <code>setHeader(name, value)</code>, <code>addHeader(name, value)</code>, <code>removeHeader(name)</code>.</dd>
              <dt>Body</dt><dd>Text, already unpacked. It is <code>null</code> when it is binary, over 1 MB or a live stream, and <code>bodyNote</code> says why.</dd>
              <dt>drop()</dt><dd>On a request or response: ends it there.</dd>
              <dt>log(...)</dt><dd>Writes to the log here.</dd>
            </dl>
            <p>Scripts run after the match and replace rules, from top to bottom, before Intercept. They work on HTTP requests from the browser, not on WebSocket messages, Repeater or Runner.</p>
            <p>They run in a closed process without files, network or timers. A call may take one second. After that it is stopped and the message goes on unchanged.</p>
          </div>
        </div>
      </div>
    </div>`,
});

(() => {
const STARTER = `// Runs for every request in scope
function onRequest(req) {
  req.setHeader('X-Test', '1');
}
`;
const STATE = { ready: ['on', 'ok'], starting: ['starting', ''], error: ['error', 'danger'], stopped: ['stopped', 'danger'] };

let items = [];
let sel = null;
const drafts = new Map(); // id -> { name, code, inScope } that is not saved yet
let log = [];
let lastLog = 0;
let result = null; // of the last test
let busy = false;
const view = segmented('spView', () => renderOut());
const side = segmented('spSide', () => renderTest());

const current = () => items.find((s) => s.id === sel);
const nameOf = (s) => s.name || 'Without a name';
const pick = ({ name, code, inScope }) => ({ name, code, inScope });

async function load() {
  let s;
  try { s = await call('scriptsState', { after: lastLog }); } catch (e) { return fail(e); }
  const had = current();
  items = s.items;
  for (const id of [...drafts.keys()]) if (!items.some((x) => x.id === id)) drafts.delete(id);
  log = [...log, ...s.log].filter((l) => l.n >= s.logStart);
  lastLog = log.at(-1)?.n ?? Math.max(lastLog, s.logStart - 1);
  if (!current()) sel = items[0]?.id ?? null;
  const now = current();
  render();
  if (!had || !now || had.id !== now.id || (!drafts.has(now.id) && JSON.stringify(pick(had)) !== JSON.stringify(pick(now)))) fill();
  renderLog();
}
// Runs a command that changes the list
const act = async (cmd, extra) => { try { const r = await call(cmd, extra); await load(); return r; } catch (e) { fail(e); return undefined; } };

// ---------- list ----------

function render() {
  $('spList').replaceChildren(...items.map((s) => {
    const row = el('div', `ru-item${s.id === sel ? ' sel' : ''}${s.enabled ? '' : ' off'}`);
    const [text, cls] = drafts.has(s.id) ? ['not saved', 'warn'] : STATE[s.state] || ['', 'hidden'];
    const more = s.error ? (s.line ? `Line ${s.line}: ${s.error}` : s.error)
      : [s.from && `from ${s.from}`, s.enabled ? s.hooks.join(', ') : 'off', !s.inScope && 'every host', s.changes && `${plural(s.changes, 'change')}`].filter(Boolean).join(' · ');
    const info = el('span', `rtext${s.error ? ' bad' : ''}`, more);
    info.title = more;
    row.append(switchBox(s.enabled, 'Use this script', (on) => toggle(s, on)), el('span', 'rname', nameOf(drafts.get(s.id) || s)), el('span', `chip ${cls}`, text), info);
    row.onclick = (e) => { if (!e.target.closest('.sw')) select(s.id); };
    return row;
  }));
  const at = items.findIndex((s) => s.id === sel);
  const on = items.filter((s) => s.enabled).length;
  $('spEmpty').classList.toggle('hidden', items.length > 0);
  $('spUp').disabled = at < 1;
  $('spDown').disabled = at < 0 || at >= items.length - 1;
  $('spDel').disabled = at < 0;
  $('spInfo').textContent = items.length ? `${on} of ${items.length} on${items.some((s) => s.enabled && s.inScope) && !scopeSet() ? ' · no scope rules yet, so nothing is in scope' : ''}` : '';
}
const scopeSet = () => (st.settings.scopeRules || []).some((r) => r.enabled && r.include);

async function toggle(s, on) {
  if (on && drafts.has(s.id)) { toast('Save the script first', 'error'); return render(); }
  if (on && s.from && !await window.ask(`Turn on ${nameOf(s)}?`, [`This script came with ${s.from}. It can read and change your traffic${s.inScope ? ' in scope' : ', on every host'}.`, 'Only turn it on if you have read it.'], 'Turn on')) return render();
  return act('scriptEnable', { id: s.id, on });
}

function select(id) {
  sel = id;
  result = null;
  render();
  fill();
}

$('spAdd').onclick = $('spFirst').onclick = async () => {
  const id = await act('scriptSave', { name: `Script ${items.length + 1}`, code: STARTER, inScope: true });
  if (!id) return;
  select(id);
  $('spName').select();
  $('spName').focus();
};
$('spUp').onclick = () => act('scriptMove', { id: sel, by: -1 });
$('spDown').onclick = () => act('scriptMove', { id: sel, by: 1 });
$('spDel').onclick = async () => {
  const s = current();
  if (!s || !await window.ask(`Delete ${nameOf(s)}?`, ['This can not be undone.'], 'Delete')) return;
  drafts.delete(s.id);
  const at = items.indexOf(s);
  sel = (items[at + 1] || items[at - 1])?.id ?? null;
  await act('scriptRemove', { id: s.id });
  fill();
};

// ---------- editor ----------

function fill() {
  const s = current();
  const v = (s && drafts.get(s.id)) || s;
  $('spName').value = v?.name ?? '';
  $('spScope').checked = v?.inScope ?? true;
  if ($('spCode').value !== (v?.code ?? '')) $('spCode').value = v?.code ?? '';
  for (const id of ['spName', 'spScope', 'spCode']) $(id).disabled = !s;
  $('spFrom').classList.toggle('hidden', !s?.from);
  $('spFrom').textContent = s?.from ? `This script came from the project file ${s.from}. Read it before you turn it on.` : '';
  renderSave();
  renderOut();
}

function renderSave() {
  $('spSave').disabled = $('spRevert').disabled = !drafts.has(sel);
  $('spSave').title = current()?.enabled ? 'The saved version keeps running until you save' : '';
}

for (const id of ['spName', 'spScope', 'spCode']) {
  $(id).addEventListener('input', () => {
    const s = current();
    if (!s) return;
    const v = { name: $('spName').value, code: $('spCode').value, inScope: $('spScope').checked };
    const had = drafts.has(s.id);
    if (JSON.stringify(v) === JSON.stringify(pick(s))) drafts.delete(s.id);
    else drafts.set(s.id, v);
    if (had !== drafts.has(s.id) || id === 'spName') render();
    renderSave();
  });
}
async function save() {
  const v = drafts.get(sel);
  if (!v) return;
  const id = sel;
  if (await act('scriptSave', { id, ...v }) === undefined) return;
  if (JSON.stringify(drafts.get(id)) === JSON.stringify(v)) drafts.delete(id);
  render();
  renderSave();
}
$('spSave').onclick = save;
$('spRevert').onclick = () => { drafts.delete(sel); render(); fill(); };
$('spCode').addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); document.execCommand('insertText', false, '  '); }
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('spRun').click(); }
});

// ---------- test ----------

function fillSamples() {
  const box = $('spSample');
  const before = Number(box.value) || 0;
  const list = [...hist.values()].filter((h) => h.kind === 'http').slice(-100).reverse();
  const picked = hist.get(hSel);
  if (picked?.kind === 'http' && !list.includes(picked)) list.unshift(picked);
  box.replaceChildren(...list.map((h) => { const o = el('option', '', `#${h.id} ${h.method} ${h.host}${h.path}`.slice(0, 120)); o.value = h.id; return o; }));
  box.disabled = !list.length;
  if (!list.length) { const o = el('option', '', 'No recorded requests yet'); o.value = '0'; box.append(o); }
  else box.value = list.some((h) => h.id === before) ? before : (picked && list.includes(picked) ? picked : list[0]).id;
}

$('spRun').onclick = async () => {
  if (busy || !current()) return;
  busy = true;
  const id = sel;
  view.set('test');
  renderOut();
  try {
    const r = await call('scriptTest', { script: { name: $('spName').value, code: $('spCode').value, inScope: $('spScope').checked }, request: Number($('spSample').value) || 0 });
    if (id === sel) result = r;
  } catch (e) { fail(e); }
  busy = false;
  renderOut();
};

function renderOut() {
  const v = view.value;
  for (const id of ['spSample', 'spRun']) $(id).classList.toggle('hidden', v !== 'test');
  $('spSide').classList.toggle('hidden', v !== 'test' || !result?.sample);
  $('spClear').classList.toggle('hidden', v !== 'log');
  $('spLog').classList.toggle('hidden', v !== 'log');
  $('spHelp').classList.toggle('hidden', v !== 'help');
  $('spDiff').classList.toggle('hidden', v !== 'test');
  $('spRun').disabled = busy || !current();
  $('spRun').textContent = busy ? 'Running…' : 'Run test';
  if (v === 'test') renderTest();
  else $('spHits').classList.add('hidden');
  if (v === 'log') renderLog();
}

const SHOWN = 200000;
function renderTest() {
  if (view.value !== 'test') return;
  const box = $('spDiff');
  const s = result?.sample;
  const hint = (text) => box.replaceChildren(el('span', 'placeholder', text));
  $('spHits').classList.toggle('hidden', !result);
  if (!result) return hint('Run the script on a recorded request to see what it changes. Nothing is sent or saved.');
  const lines = result.log.map((l) => el('div', l.level === 'error' ? 'bad' : '', l.text));
  if (s) {
    lines.push(...s.notes.map((n) => el('div', '', `Note on "${n.title}": ${n.text}`)), ...s.added.map((f) => el('div', '', `New finding, ${f.severity}: ${f.title}`)));
    if (!s.inScope && $('spScope').checked) lines.push(el('div', '', 'This request is not in scope. The script would not run for it.'));
  }
  if (!lines.length) lines.push(el('div', '', 'No errors, nothing logged.'));
  $('spHits').replaceChildren(...lines);
  if (!s) return hint(result.failed ? 'The script did not load.' : 'Record a request to see what the script does to it.');
  const part = s[side.value];
  if (!part) return hint('This request has no response.');
  if (part.dropped) return hint(`The script drops this ${side.value}.`);
  const cut = (t) => (t.length > SHOWN ? `${t.slice(0, SHOWN)}\n[... only the first part is shown]` : t);
  box.replaceChildren(...window.lineDiff(cut(part.before), cut(part.after ?? part.before)).map(([k, l]) => el('span', k === '-' ? 'd-del' : k === '+' ? 'd-add' : '', `${l}\n`)));
}

// ---------- log ----------

function renderLog() {
  const errors = log.filter((l) => l.level === 'error').length;
  $('spErrors').textContent = errors || '';
  $('spClear').disabled = !log.length;
  if (view.value !== 'log') return;
  const box = $('spLog');
  const end = box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
  if (!log.length) return box.replaceChildren(el('p', 'muted', 'Errors and log() lines of scripts that are on show up here.'));
  box.replaceChildren(...log.map((l) => {
    const row = el('div', `sp-line${l.level === 'error' ? ' bad' : ''}`);
    row.append(el('span', 'muted', new Date(l.ts).toLocaleTimeString([], { hour12: false })), el('b', 'ellipsis', l.script), el('span', 'sp-text', l.text));
    row.title = l.at;
    return row;
  }));
  if (end) box.scrollTop = box.scrollHeight;
}
$('spClear').onclick = () => act('scriptClearLog');

// ---------- hooks ----------

const badge = ({ on, bad }) => { $('spCount').textContent = on || ''; $('spCount').classList.toggle('hot', bad); };
window.smr.onEvent((m) => {
  if (m.type !== 'scripts') return;
  badge(m);
  if (activeTab() === 'scripts') load();
});
onTab.push((name) => { if (name === 'scripts') { fillSamples(); load(); } });
call('scriptsState', { after: 1e15 }).then((s) => badge({ on: s.items.filter((x) => x.enabled).length, bad: s.items.some((x) => ['error', 'stopped'].includes(x.state)) })).catch(() => {});
})();
