// Shared parts of the tool screens. Loaded after app.js, so $, el, call, toast and friends are here.

// Adds a screen and its sidebar button. html is always our own markup, never captured text.
function addScreen({ id, label, icon, html, badge }) {
  const section = el('section', 'tab');
  section.id = id;
  section.innerHTML = html;
  document.querySelector('main').insertBefore(section, $('settings'));
  const b = el('button');
  b.dataset.tab = id;
  b.innerHTML = `<svg viewBox="0 0 24 24">${icon}</svg>`;
  b.append(el('span', '', label));
  if (badge) { const n = el('span', 'badge'); n.id = badge; b.append(n); }
  b.onclick = () => showTab(id);
  const nav = document.querySelector('nav');
  nav.insertBefore(b, nav.querySelector('[data-tab="settings"]'));
  section.querySelectorAll('.split').forEach(wireSplit);
  if (!IS_MAC) for (const k of section.querySelectorAll('.toolbar kbd')) k.textContent = k.textContent.replace('⌘', 'Ctrl+').replace('↵', 'Enter');
  return section;
}

// Turns the buttons of a .segmented group into a picker. Returns { value, set }.
function segmented(id, onPick) {
  const box = $(id);
  const pick = {
    value: box.querySelector('.on')?.dataset.v ?? '',
    set(v) {
      pick.value = v;
      for (const x of box.querySelectorAll('button')) x.classList.toggle('on', x.dataset.v === v);
    },
  };
  for (const b of box.querySelectorAll('button')) b.onclick = () => { pick.set(b.dataset.v); onPick?.(b.dataset.v); };
  return pick;
}

const fail = (e) => toast(cleanErr(e), 'error');
const viewText = (id) => ($(id).tagName === 'TEXTAREA' ? $(id).value : $(id).dataset.raw || '');
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
