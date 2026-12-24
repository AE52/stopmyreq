// Project menu: save, open, import.
//
// A feature that keeps its data in the window adds itself to projectSections (made in tools.js):
//   projectSections.name = { get: () => data, set: (data) => {} }   // data is undefined if the project has none
// set gets data from a file that may come from someone else. It must not start anything.
(() => {
const base = (file) => file.split(/[\\/]/).pop();
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

// Yes/no question. lines: paragraphs
function ask(title, lines, yes) {
  const box = $('ask');
  $('askTitle').textContent = title;
  $('askText').replaceChildren(...lines.filter(Boolean).map((t) => el('p', '', t)));
  $('askYes').textContent = yes;
  return new Promise((resolve) => {
    const done = (answer) => { resolve(answer); if (box.open) box.close(); };
    box.onclose = () => done(false); // Escape
    $('askYes').onclick = () => done(true);
    $('askNo').onclick = () => done(false);
    box.showModal();
  });
}

window.ask = ask; // also used by scripts.js

let file = '';
function setFile(f) {
  file = f;
  $('prName').textContent = f ? base(f).replace(/\.smrproj$/, '') : 'Project';
  $('btnProject').title = f || 'Save or open history, scope, rules, Repeater tabs and findings';
}

let busy = false;
async function run(fn) {
  menu(false);
  if (busy || $('ask').open) return;
  busy = true;
  $('btnProject').disabled = true;
  try { await fn(); } catch (e) { toast(cleanErr(e), 'error'); } finally { busy = false; $('btnProject').disabled = false; }
}

async function save(saveAs) {
  // Once per file is enough
  if ((saveAs || !file) && !await ask('Project files contain secrets', [
    'The file holds the recorded requests and responses as they are. That includes cookies, tokens, passwords and personal data.',
    'It is not encrypted. Keep it private, and check it before you share it with somebody.',
  ], 'Choose a file')) return;
  const ui = {};
  for (const [name, s] of Object.entries(window.projectSections)) ui[name] = await s.get();
  const r = await call('projectSave', { ui, saveAs });
  if (!r) return;
  setFile(r.file);
  toast(`Saved ${many(r.count, 'request')} to ${base(r.file)}`, 'ok');
}

async function openProject() {
  const p = await call('projectOpen');
  if (!p) return;
  const ok = await ask(`Open ${base(p.file)}?`, [
    `It has ${many(p.count, 'request')}, ${many(p.scope, 'active scope rule')} and ${many(p.rules, 'active match and replace rule')}.`,
    p.rules ? 'The match and replace rules start to change your traffic right away. Only open files you trust.' : '',
    p.left ? `The oldest ${many(p.left, 'request')} did not fit into the history limit and will be missing.` : '',
    `Your current scope, rules, Repeater tabs, findings, Runner and Token test${p.current ? ` and the ${many(p.current, 'request')} in History` : ''} will be replaced.`,
    p.scripts ? `The file has ${many(p.scripts, 'script')}. ${p.scripts === 1 ? 'It arrives' : 'They arrive'} turned off. Read ${p.scripts === 1 ? 'it' : 'them'} before you turn ${p.scripts === 1 ? 'it' : 'them'} on.` : '',
    `Runs that are active stop, and active checks are turned off.${p.ownScripts ? ' Your own scripts stay, but are turned off too.' : ''}`,
  ], 'Open project');
  if (!ok) { await call('projectCancel'); return; }
  const r = await call('projectApply');
  for (const [name, s] of Object.entries(window.projectSections)) {
    try { await s.set(r.ui[name]); } catch (e) { toast(`${name}: ${cleanErr(e)}`, 'error'); }
  }
  setFile(r.file);
  toast(`Opened ${base(r.file)}`, 'ok');
}

async function importHar() {
  const r = await call('harImport');
  if (!r) return;
  const notes = [r.skipped && `${r.skipped} could not be read`, r.cut && 'the file is not complete', r.left && `${many(r.left, 'older request')} dropped because of the history limit`].filter(Boolean);
  toast(`Imported ${many(r.count, 'request')}${notes.length ? `, ${notes.join(', ')}` : ''}`, r.cut ? 'error' : 'ok');
  showTab('history');
}

// ---------- menu ----------

function menu(open) {
  $('prMenu').classList.toggle('hidden', !open);
  $('btnProject').setAttribute('aria-expanded', String(open));
  if (open) $('prOpen').focus();
}
$('btnProject').onclick = () => menu($('prMenu').classList.contains('hidden'));
$('prOpen').onclick = () => run(openProject);
$('prSave').onclick = () => run(() => save(false));
$('prSaveAs').onclick = () => run(() => save(true));
$('prHar').onclick = () => run(importHar);
$('prMenu').onkeydown = (e) => {
  const list = [...$('prMenu').querySelectorAll('button')];
  const i = list.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') list[(i + 1) % list.length].focus();
  else if (e.key === 'ArrowUp') list[(i - 1 + list.length) % list.length].focus();
  else if (e.key === 'Escape') { menu(false); $('btnProject').focus(); }
  else return;
  e.preventDefault();
  e.stopPropagation();
};
document.addEventListener('mousedown', (e) => { if (!e.target.closest('.menu-box')) menu(false); });
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
  if (e.code === 'KeyO') { e.preventDefault(); run(openProject); }
  else if (e.code === 'KeyS' && activeTab() !== 'settings') { e.preventDefault(); run(() => save(false)); }
});

setFile('');
call('projectInfo').then((r) => setFile(r.file)).catch(() => {});
})();
