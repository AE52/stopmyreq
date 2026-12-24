// Compare screen: two texts side by side, differences by line or by word.
addScreen({
  id: 'compare', label: 'Compare',
  icon: '<path d="M3 5h7v14H3zM14 5h7v14h-7z"/><path d="M5.5 9h2M5.5 12h2M16.5 12h2M16.5 15h2"/>',
  html: `
    <div class="toolbar">
      <div class="segmented" id="cMode"><button data-v="line" class="on">By line</button><button data-v="word">By word</button></div>
      <label class="check"><input type="checkbox" id="cOnly"> Only differences</label>
      <div class="toolbar-spacer"></div>
      <span id="cInfo" class="muted"></span>
      <button id="btnCSwap">Swap</button>
      <button id="btnCClear" class="danger-ghost">Clear</button>
    </div>
    <div class="split v" data-split="compare">
      <div class="split h inner" data-split="compare-in">
        <div class="pane">
          <div class="pane-head"><span>A</span><span id="cLabelA" class="muted ellipsis"></span></div>
          <textarea id="cA" class="code" spellcheck="false" placeholder="Paste text here, or press Compare next to a request or response."></textarea>
        </div>
        <div class="gutter"></div>
        <div class="pane">
          <div class="pane-head"><span>B</span><span id="cLabelB" class="muted ellipsis"></span></div>
          <textarea id="cB" class="code" spellcheck="false" placeholder="The second text goes here."></textarea>
        </div>
      </div>
      <div class="gutter"></div>
      <div class="pane"><div id="cOut" class="diff"></div></div>
    </div>`,
});

const cLabels = { A: '', B: '' };
let cTimer = null;
let cRun = 0;
let cResult = null;
const cMode = segmented('cMode', () => runCompare());

function setSlot(slot, text, label) {
  $(`c${slot}`).value = text;
  cLabels[slot] = label || '';
  $(`cLabel${slot}`).textContent = cLabels[slot];
}

// First text goes to A, the next to B. After that B moves to A, so the last two are compared.
function toCompare(text, label) {
  if (!text) return toast('Nothing to compare here yet', 'error');
  const slot = !$('cA').value ? 'A' : 'B';
  if (slot === 'B' && $('cB').value) setSlot('A', $('cB').value, cLabels.B);
  setSlot(slot, text, label);
  if (slot === 'A') toast('Added as A. Pick a second one to compare.', 'ok');
  else { showTab('compare'); runCompare(); }
}

function diffCell(run, side, mode) {
  const own = run.t === 'same' || run.t === (side === 'a' ? 'del' : 'add');
  const c = el('div', `dcell ${own && run.t !== 'same' ? run.t : ''}${own ? '' : ' none'}`);
  if (!own) return c;
  if (mode === 'line') c.append(el('span', 'dnum', side === 'a' ? run.la : run.lb));
  c.append(el('pre', '', run.text === '' ? ' ' : run.text));
  return c;
}

function renderDiff() {
  const out = $('cOut');
  out.textContent = '';
  const r = cResult;
  if (!r) return;
  const only = $('cOnly').checked;
  const unit = r.mode === 'word' ? 'word' : 'line';
  $('cInfo').textContent = !r.added && !r.removed ? 'No differences'
    : `${plural(r.removed, unit)} only in A, ${r.added.toLocaleString('en-US')} only in B`;
  if (r.cut) out.append(el('div', 'dnote', 'Only the first 1 MB of each text is compared.'));
  if (r.coarse) out.append(el('div', 'dnote', 'The texts differ too much to line up, so the whole middle part is marked as changed.'));
  if (!r.added && !r.removed) out.append(el('div', 'dnote', 'Both texts are the same.'));

  if (r.mode === 'word') {
    const row = el('div', 'drow');
    for (const side of ['a', 'b']) {
      const cell = el('div', 'dcell');
      const pre = el('pre');
      for (const run of r.runs) {
        if (run.t === 'same') {
          pre.append(only && run.text.length > 80 ? `${run.text.slice(0, 30)} … ${run.text.slice(-30)}` : run.text);
        } else if (run.t === (side === 'a' ? 'del' : 'add')) pre.append(el('mark', run.t, run.text));
      }
      cell.append(pre);
      row.append(cell);
    }
    out.append(row);
    return;
  }
  for (let i = 0; i < r.runs.length; i++) {
    const run = r.runs[i];
    if (run.t === 'same' && only) { out.append(el('div', 'dnote', `${plural(run.n, 'equal line')}`)); continue; }
    const next = r.runs[i + 1];
    const row = el('div', 'drow');
    // A removed and an added block next to each other share one row
    if (run.t !== 'same' && next && next.t !== 'same') {
      const [del, add] = run.t === 'del' ? [run, next] : [next, run];
      row.append(diffCell(del, 'a', 'line'), diffCell(add, 'b', 'line'));
      i++;
    } else row.append(diffCell(run, 'a', 'line'), diffCell(run, 'b', 'line'));
    out.append(row);
  }
}

async function runCompare() {
  clearTimeout(cTimer);
  const a = $('cA').value;
  const b = $('cB').value;
  const id = ++cRun;
  $('btnCClear').disabled = !a && !b;
  $('btnCSwap').disabled = !a && !b;
  if (!a || !b) { cResult = null; $('cInfo').textContent = ''; renderDiff(); return; }
  try {
    const r = await call('diff', { a, b, mode: cMode.value });
    if (id !== cRun) return;
    cResult = r;
    renderDiff();
  } catch (e) { fail(e); }
}

for (const s of ['A', 'B']) {
  $(`c${s}`).oninput = () => {
    cLabels[s] = '';
    $(`cLabel${s}`).textContent = '';
    clearTimeout(cTimer);
    cTimer = setTimeout(runCompare, 300);
  };
}
$('cOnly').onchange = renderDiff;
$('btnCSwap').onclick = () => {
  const [a, b, la, lb] = [$('cA').value, $('cB').value, cLabels.A, cLabels.B];
  setSlot('A', b, lb);
  setSlot('B', a, la);
  runCompare();
};
$('btnCClear').onclick = () => { setSlot('A', ''); setSlot('B', ''); runCompare(); };

const COMPARE_LABELS = {
  hReq: () => `History #${hSel} request`, hRes: () => `History #${hSel} response`,
  rReq: () => 'Repeater request', rRes: () => `Repeater response, send ${(rt.tab?.pos ?? 0) + 1}`,
};
for (const b of document.querySelectorAll('[data-compare]')) {
  b.onclick = () => toCompare(viewText(b.dataset.compare), COMPARE_LABELS[b.dataset.compare]());
}
$('btnRPair').onclick = async () => {
  try {
    const { a, b } = await call('rtPair', { id: rt.active });
    setSlot('A', a.text, a.label);
    setSlot('B', b.text, b.label);
    showTab('compare');
    runCompare();
  } catch (e) { fail(e); }
};
runCompare();
