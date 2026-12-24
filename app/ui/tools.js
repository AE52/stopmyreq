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

// Data of the screens for project files, see project.js: name: { get, set }, both may be async
window.projectSections = {};
const oneOf = (list, v, def) => (list.includes(v) ? v : def);
const asText = (v) => (typeof v === 'string' ? v : '');

const fail = (e) => toast(cleanErr(e), 'error');
const viewText = (id) => ($(id).tagName === 'TEXTAREA' ? $(id).value : $(id).dataset.raw || '');
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

// ---------- small menus ----------

let menuBox = null;
const closeMenu = () => { menuBox?.remove(); menuBox = null; };

function openMenu(x, y, items) {
  closeMenu();
  menuBox = el('div', 'ctx');
  for (const [label, fn, hint] of items) {
    const b = el('button', '', label);
    if (hint) b.append(el('kbd', '', hint));
    b.onmousedown = (e) => e.preventDefault(); // keep the selection
    b.onclick = () => { closeMenu(); fn(); };
    menuBox.append(b);
  }
  document.body.append(menuBox);
  const r = menuBox.getBoundingClientRect();
  menuBox.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  menuBox.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
}
document.addEventListener('mousedown', (e) => { if (menuBox && !menuBox.contains(e.target)) closeMenu(); });
window.addEventListener('blur', closeMenu);
document.addEventListener('scroll', closeMenu, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// Tools that take a request or text from other screens: { label, request, run({ text, label, url }) }.
// request: true means it only works with a request.
const sendTargets = [];
const isOriginal = (id) => !$(id).classList.contains('hidden') && $(id).querySelector('.on')?.dataset.v === 'orig';
const SEND_SOURCES = {
  // Only HTTP requests can be sent again, not a WebSocket or a tunnel
  hReq: () => ({ label: `History #${hSel} request${isOriginal('hReqVer') ? ', original' : ''}`, url: hist.get(hSel)?.kind === 'http' ? $('hReq').dataset.url : '' }),
  hRes: () => ({ label: `History #${hSel} response${isOriginal('hResVer') ? ', original' : ''}` }),
  wsText: () => ({ label: `History #${hSel}, message ${$('wsText').dataset.n}${isOriginal('wsVer') ? ', original' : ''}` }),
  rReq: () => ({ label: 'Repeater request', url: requestTarget($('rReq').value, rScheme).split(' ')[1] }),
  rRes: () => ({ label: `Repeater response, send ${(rt.tab?.pos ?? 0) + 1}` }),
};

function wireSendButton(b) {
  b.onclick = () => {
    const text = viewText(b.dataset.send);
    if (!text) return toast('Nothing to send yet', 'error');
    const src = SEND_SOURCES[b.dataset.send]();
    const r = b.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, sendTargets.filter((t) => !t.request || src.url).map((t) => [t.label, () => t.run({ text, ...src })]));
  };
}
document.querySelectorAll('[data-send]').forEach(wireSendButton);
