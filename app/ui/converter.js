// Converter screen: input, a chain of steps, and a menu to convert selected text from any view.
addScreen({
  id: 'converter', label: 'Converter',
  icon: '<path d="M4 7h11l-3-3M20 17H9l3 3"/><path d="M4 12h.01M20 12h.01M8 12h8"/>',
  html: `
    <div class="toolbar">
      <select id="vAdd" title="Add a step"><option value="">Add a step…</option></select>
      <span id="vSuggest" class="suggest"></span>
      <div class="toolbar-spacer"></div>
      <button id="vClear" class="danger-ghost">Remove steps</button>
    </div>
    <div class="split h" data-split="converter">
      <div class="pane">
        <div class="pane-head"><span>Input</span><span id="vInInfo" class="muted"></span></div>
        <textarea id="vIn" class="code" spellcheck="false" placeholder="Type or paste text. You can also select text in any view and right-click it."></textarea>
      </div>
      <div class="gutter"></div>
      <div class="pane">
        <div class="pane-head"><span>Steps</span></div>
        <div id="vSteps" class="steps"></div>
        <div id="vEmpty" class="empty"><h4>No steps yet</h4><p>Add a step above. Each one works on the result of the one before it.</p></div>
      </div>
    </div>`,
});

let vOps = new Map();
let vSteps = [];
let vRun = 0;
let vTimer = null;

async function runConverter() {
  clearTimeout(vTimer);
  const id = ++vRun;
  const input = $('vIn').value;
  try {
    const r = await call('convert', { input, steps: vSteps });
    if (id === vRun) renderConverter(r);
  } catch (e) { if (id === vRun) fail(e); }
}

function renderConverter(r) {
  const n = $('vIn').value.length;
  $('vInInfo').textContent = n ? plural(n, 'character') : '';
  $('vEmpty').classList.toggle('hidden', vSteps.length > 0);
  $('vClear').disabled = !vSteps.length;

  const list = $('vSteps');
  const keep = list.scrollTop;
  list.textContent = '';
  vSteps.forEach((op, i) => {
    const out = r.results[i];
    const box = el('div', `step${out?.error ? ' bad' : ''}`);
    const head = el('div', 'step-head');
    const button = (label, title, fn) => { const b = el('button', 'icon-btn', label); b.title = title; b.onclick = fn; head.append(b); return b; };
    head.append(el('b', '', `${i + 1}. ${vOps.get(op)?.name || op}`),
      el('span', 'muted', out && !out.error ? `${fmtSize(out.size) || '0 B'}${out.binary ? ', binary shown as hex' : ''}` : ''), el('span', 'toolbar-spacer'));
    if (out && !out.error && !out.binary) button('Copy', 'Copy this result', () => copyText(out.text));
    button('↑', 'Move up', () => { [vSteps[i - 1], vSteps[i]] = [vSteps[i], vSteps[i - 1]]; runConverter(); }).disabled = i === 0;
    button('×', 'Remove this step', () => { vSteps.splice(i, 1); runConverter(); });
    box.append(head);
    if (!out) box.append(el('p', 'step-note', 'Waits for the step above.'));
    else if (out.error) box.append(el('p', 'step-note error', out.error));
    else box.append(el('pre', '', out.text.length > 200000 ? `${out.text.slice(0, 200000)}\n[... only the first 200,000 characters are shown]` : out.text));
    list.append(box);
  });
  list.scrollTop = keep;

  const sug = $('vSuggest');
  sug.textContent = '';
  if (!n || !r.suggest.length) return;
  sug.append(el('span', 'muted', vSteps.length ? 'The result looks encoded:' : 'Looks encoded:'));
  for (const s of r.suggest) {
    if (!s.op) { sug.append(el('span', 'muted', s.reason)); continue; }
    const b = el('button', 'small', vOps.get(s.op)?.name || s.op);
    b.title = s.reason;
    b.onclick = () => addStep(s.op);
    sug.append(b);
  }
}

function addStep(op) {
  vSteps.push(op);
  runConverter().then(() => { $('vSteps').scrollTop = $('vSteps').scrollHeight; });
}

function toConverter(text) {
  vSteps = [];
  $('vIn').value = text;
  showTab('converter');
  runConverter();
}

$('vIn').oninput = () => { clearTimeout(vTimer); vTimer = setTimeout(runConverter, 200); };
$('vAdd').onchange = (e) => { if (e.target.value) addStep(e.target.value); e.target.value = ''; };
$('vClear').onclick = () => { vSteps = []; runConverter(); };

call('convertOps').then((ops) => {
  vOps = new Map(ops.map((o) => [o.id, o]));
  for (const group of new Set(ops.map((o) => o.group))) {
    const g = el('optgroup');
    g.label = group;
    for (const o of ops) if (o.group === group) { const x = el('option', '', o.name); x.value = o.id; g.append(x); }
    $('vAdd').append(g);
  }
  runConverter();
}).catch(fail);

// ---------- menu for selected text ----------

function selectedText() {
  const a = document.activeElement;
  if (a && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.selectionStart != null && a.selectionEnd > a.selectionStart) {
    return a.value.slice(a.selectionStart, a.selectionEnd);
  }
  return String(window.getSelection() || '');
}

let selMenu = null;
const closeSelMenu = () => { selMenu?.remove(); selMenu = null; };

function openSelMenu(x, y, items) {
  closeSelMenu();
  selMenu = el('div', 'ctx');
  for (const [label, fn, hint] of items) {
    const b = el('button', '', label);
    if (hint) b.append(el('kbd', '', hint));
    b.onmousedown = (e) => e.preventDefault(); // keep the selection
    b.onclick = () => { closeSelMenu(); fn(); };
    selMenu.append(b);
  }
  document.body.append(selMenu);
  const r = selMenu.getBoundingClientRect();
  selMenu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  selMenu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
}

document.addEventListener('contextmenu', (e) => {
  const text = selectedText();
  if (!text || !e.target.closest('.code, pre, input, textarea, .diff')) return closeSelMenu();
  e.preventDefault();
  openSelMenu(e.clientX, e.clientY, [
    ['Convert selection', () => toConverter(text), IS_MAC ? '⌘E' : 'Ctrl+E'],
    ['Compare selection', () => toCompare(text, 'Selected text')],
    ['Copy', () => copyText(text)],
  ]);
});
document.addEventListener('mousedown', (e) => { if (selMenu && !selMenu.contains(e.target)) closeSelMenu(); });
window.addEventListener('blur', closeSelMenu);
document.addEventListener('scroll', closeSelMenu, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSelMenu();
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.code === 'KeyE') {
    const text = selectedText();
    if (text) { e.preventDefault(); toConverter(text); } else toast('Select some text first', 'error');
  }
});
