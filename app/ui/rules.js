// Match and replace rules, their live test, and the original version in history.
(() => {
let ruRules = [];
let ruSaved = '[]';
let ruSaving = false;
let ruSel = -1;
let ruTimer = null;
let ruRun = 0;
let ruSide = 'request';
let ruResult = null;

const WHERE_TEXT = { 'req-url': 'Request URL', 'req-header': 'Request header', 'req-body': 'Request body',
  'res-status': 'Response status', 'res-header': 'Response header', 'res-body': 'Response body' };
const WHERE_HINT = {
  'req-url': 'Works on the full URL. The Host header follows a new host.',
  'req-header': 'Works on each "Name: value" line. Leave Find empty to add a header, replace the whole line with nothing to remove one.',
  'req-body': 'Works on the text of the body, up to 20 MB.',
  'res-status': 'Works on text such as "404 Not Found". Leave Find empty to always set the status.',
  'res-header': 'Works on each "Name: value" line. Leave Find empty to add a header, replace the whole line with nothing to remove one.',
  'res-body': 'Works on the unpacked text, up to 20 MB. Live streams, audio and video are left alone.',
};

const ruleName = (r) => r.name || WHERE_TEXT[r.where];

function renderRules() {
  $('ruList').replaceChildren(...ruRules.map((r, i) => {
    const row = el('div', `ru-item${i === ruSel ? ' sel' : ''}${r.enabled ? '' : ' off'}`);
    const chip = el('span', 'chip');
    const error = ruResult?.errors[i];
    const hits = ruResult?.sample?.hits.filter((h) => h.index === i) || [];
    const count = hits.reduce((n, h) => n + h.count, 0);
    if (error || hits.some((h) => h.error)) { chip.textContent = 'error'; chip.classList.add('danger'); }
    else if (count) { chip.textContent = `${count} hit${count === 1 ? '' : 's'}`; chip.classList.add('ok'); }
    else chip.classList.add('hidden');
    const text = r.find ? `${r.mode === 'regex' ? `/${r.find}/` : r.find} → ${r.replace || '(nothing)'}` : `+ ${r.replace}`;
    row.append(switchBox(r.enabled, 'Use this rule', (v) => { r.enabled = v; renderRules(); checkRules(); }),
      el('span', 'rname', ruleName(r)), chip, el('span', 'rtext', r.name ? `${WHERE_TEXT[r.where]}: ${text}` : text));
    row.onclick = (e) => { if (!e.target.closest('.sw')) selectRule(i); };
    return row;
  }));
  $('ruEmpty').classList.toggle('hidden', ruRules.length > 0);
  $('ruForm').classList.toggle('hidden', !ruRules[ruSel]);
  $('btnRuCopy').disabled = $('btnRuDel').disabled = !ruRules[ruSel];
  $('btnRuUp').disabled = ruSel < 1;
  $('btnRuDown').disabled = ruSel < 0 || ruSel >= ruRules.length - 1;
}

function fillRuleForm() {
  const r = ruRules[ruSel];
  if (!r) return;
  $('ruName').value = r.name;
  $('ruWhere').value = r.where;
  $('ruMode').value = r.mode;
  $('ruCase').checked = r.ignoreCase;
  $('ruScope').checked = r.inScope;
  $('ruFind').value = r.find;
  $('ruReplace').value = r.replace;
  ruleHint();
}

function ruleHint() {
  const r = ruRules[ruSel];
  if (!r) return;
  const hit = ruResult?.sample?.hits.find((h) => h.index === ruSel && h.error);
  const error = ruResult?.errors[ruSel] || (hit && `In the test: ${hit.error}`);
  $('ruHint').textContent = error || WHERE_HINT[r.where] + (r.mode === 'regex' ? ' $1 inserts a group, \\n a new line.' : '');
  $('ruHint').classList.toggle('bad', !!error);
}

function selectRule(i) {
  ruSel = i;
  if (ruRules[i]) showSide(ruRules[i].where.startsWith('req') ? 'request' : 'response');
  renderRules();
  fillRuleForm();
}

const FORM = { ruName: 'name', ruWhere: 'where', ruMode: 'mode', ruCase: 'ignoreCase', ruScope: 'inScope', ruFind: 'find', ruReplace: 'replace' };
for (const [id, key] of Object.entries(FORM)) {
  $(id).addEventListener('input', (e) => {
    const r = ruRules[ruSel];
    if (!r) return;
    r[key] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (key === 'where') showSide(r.where.startsWith('req') ? 'request' : 'response');
    renderRules();
    checkRules();
  });
}

function addRuleItem(rule) {
  ruRules.splice(ruSel < 0 ? ruRules.length : ruSel + 1, 0, rule);
  selectRule(ruSel < 0 ? ruRules.length - 1 : ruSel + 1);
  checkRules();
  $('ruFind').focus();
}
const newRule = () => addRuleItem({ enabled: true, name: '', where: 'req-header', mode: 'text', ignoreCase: false, find: '', replace: '', inScope: false });
$('btnRuAdd').onclick = newRule;
$('btnRuFirst').onclick = newRule;
$('btnRuCopy').onclick = () => addRuleItem({ ...ruRules[ruSel] });
$('btnRuDel').onclick = () => { ruRules.splice(ruSel, 1); selectRule(Math.min(ruSel, ruRules.length - 1)); checkRules(); };
const moveRule = (by) => {
  const [r] = ruRules.splice(ruSel, 1);
  ruRules.splice(ruSel + by, 0, r);
  selectRule(ruSel + by);
  checkRules();
};
$('btnRuUp').onclick = () => moveRule(-1);
$('btnRuDown').onclick = () => moveRule(1);

// Runs the test, and saves changed rules when none has a mistake
function checkRules(wait = 250) {
  clearTimeout(ruTimer);
  ruTimer = setTimeout(async () => {
    const run = ++ruRun;
    try {
      const r = await call('replaceTest', { rules: ruRules, id: Number($('ruSample').value) || 0 });
      if (run !== ruRun) return;
      ruResult = r;
    } catch (e) { return toast(cleanErr(e), 'error'); }
    renderRules();
    ruleHint();
    renderTest();
    const bad = ruResult.errors.filter(Boolean).length;
    $('ruState').textContent = bad ? `Not saved: ${bad} rule${bad === 1 ? ' needs' : 's need'} fixing` : ruRules.length ? 'Saved' : '';
    const text = JSON.stringify(ruRules);
    if (bad || text === ruSaved) return;
    ruSaving = true;
    try { await call('replaceSet', { rules: JSON.parse(text) }); ruSaved = text; } catch (e) { toast(cleanErr(e), 'error'); }
    ruSaving = false;
  }, wait);
}

// ---------- test ----------

function fillSamples() {
  const box = $('ruSample');
  const before = Number(box.value) || 0;
  const list = [...hist.values()].filter((h) => h.kind === 'http').slice(-100).reverse();
  const picked = hist.get(hSel);
  if (picked?.kind === 'http' && !list.includes(picked)) list.unshift(picked);
  box.replaceChildren(...list.map((h) => {
    const o = el('option', '', `#${h.id} ${h.method} ${h.host}${h.path}`.slice(0, 120));
    o.value = h.id;
    return o;
  }));
  box.disabled = !list.length;
  if (!list.length) { const o = el('option', '', 'No recorded requests yet'); o.value = '0'; box.append(o); }
  else if (list.some((h) => h.id === before)) box.value = before;
  else if (list.includes(picked)) box.value = picked.id;
}
$('ruSample').onchange = () => checkRules(0);

function showSide(v) {
  ruSide = v;
  $('ruSide').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  renderTest();
}
for (const b of $('ruSide').querySelectorAll('button')) b.onclick = () => showSide(b.dataset.v);

// Lines of b compared with a: [' ' | '-' | '+', line]
function diffLines(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const p = x.slice(s, x.length - e);
  const q = y.slice(s, y.length - e);
  const out = x.slice(0, s).map((l) => [' ', l]);
  if (p.length * q.length > 250000) out.push(...p.map((l) => ['-', l]), ...q.map((l) => ['+', l]));
  else {
    // Longest common lines of the part in the middle
    const w = q.length + 1;
    const t = new Uint32Array((p.length + 1) * w);
    for (let i = p.length - 1; i >= 0; i--) for (let j = q.length - 1; j >= 0; j--) t[i * w + j] = p[i] === q[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    let i = 0; let j = 0;
    while (i < p.length || j < q.length) {
      if (i < p.length && j < q.length && p[i] === q[j]) { out.push([' ', p[i++]]); j++; }
      else if (i < p.length && (j >= q.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) out.push(['-', p[i++]]);
      else out.push(['+', q[j++]]);
    }
  }
  out.push(...x.slice(x.length - e).map((l) => [' ', l]));
  return out;
}

window.lineDiff = diffLines; // also used by scripts.js

const DIFF_CHARS = 200000;
function renderTest() {
  const s = ruResult?.sample;
  const view = $('ruDiff');
  $('ruHits').classList.toggle('hidden', !s || !ruRules.length);
  if (!s) { view.replaceChildren(el('span', 'placeholder', 'Record a request, then see here what the rules do to it. Nothing is sent.')); return; }

  const lines = s.hits.map((h) => el('div', h.error ? 'bad' : '', `${h.index + 1}. ${ruleName(ruRules[h.index] || h)}: ${h.error || `${h.count} replaced`}`));
  if (!lines.length) lines.push(el('div', '', `No rule changes this request${ruRules.some((r) => r.enabled && r.inScope) && !s.inScope ? ' (it is not in scope)' : ''}.`));
  $('ruHits').replaceChildren(...lines);

  const part = s[ruSide];
  if (!part) { view.replaceChildren(el('span', 'placeholder', 'This request has no response.')); return; }
  const cut = (t) => (t.length > DIFF_CHARS ? `${t.slice(0, DIFF_CHARS)}\n[... only the first part is shown]` : t);
  view.replaceChildren(...diffLines(cut(part.before), cut(part.after ?? part.before)).map(([k, l]) => el('span', k === '-' ? 'd-del' : k === '+' ? 'd-add' : '', `${l}\n`)));
}

// ---------- original version in history ----------

function versionSwitch(id, view, now, orig) {
  const box = $(id);
  const pick = (v) => {
    box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
    if (orig != null) setView(view, v === 'orig' ? orig : now);
  };
  box.classList.toggle('hidden', orig == null);
  for (const b of box.querySelectorAll('button')) b.onclick = () => pick(b.dataset.v);
  pick('now');
}
onDetail.push((d) => {
  if (!d) { $('hReqVer').classList.add('hidden'); $('hResVer').classList.add('hidden'); return; }
  versionSwitch('hReqVer', 'hReq', d.request, d.originalRequest);
  versionSwitch('hResVer', 'hRes', d.response, d.originalResponse);
  const by = [...new Set(d.changes.map((c) => `${c.index < 0 ? c.name : `Rule ${c.name || c.index + 1}`}${c.error ? `: ${c.error}` : ''}`))];
  if (d.editedByHand) by.push('Edited by hand');
  $('hReqVer').title = $('hResVer').title = by.join('\n');
});

// ---------- hooks ----------

onStatus.push((s) => {
  const rules = s.settings.replaceRules || [];
  $('ruCount').textContent = rules.filter((r) => r.enabled).length || '';
  const now = JSON.stringify(rules);
  if (now === ruSaved || ruSaving) return;
  ruSaved = now;
  ruRules = JSON.parse(now);
  selectRule(Math.min(Math.max(ruSel, 0), ruRules.length - 1));
  if (activeTab() === 'rules') checkRules(0);
});
onTab.push((name) => {
  if (name !== 'rules') return;
  fillSamples();
  if (!ruRules.length || ruSel < 0) selectRule(ruRules.length ? 0 : -1);
  checkRules(0);
});
})();
