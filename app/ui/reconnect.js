// Reconnect: the hint at the top and the button in Settings. See reconnect.js of the main process.
const RECONNECT_COST = 'Downloads, uploads and calls in progress stop, and you may be signed out of some sites.';

let hintHidden = false; // until the next start
let reconnecting = false;

const listNames = (names) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function reconnectHint(s) {
  const d = s.direct;
  if (!d?.count || hintHidden || reconnecting || s.settings.kill || s.frozen) return '';
  return `${listNames(d.browsers)} ${d.browsers.length === 1 ? 'has' : 'have'} ${d.count} connection${d.count === 1 ? '' : 's'} from before the proxy was on. ${d.count === 1 ? 'It goes' : 'They go'} past StopMyReq.`;
}

function renderReconnect() {
  const s = st.settings;
  const picked = browserList.filter((b) => (s.browsers || []).includes(b.id) && b.supported);
  const can = picked.filter((b) => b.reconnect);
  const cant = picked.filter((b) => !b.reconnect).map((b) => (b.id === 'firefox'
    ? 'Firefox has no separate network process, so restart it instead.' : `${b.name} would lose its cookies and page storage, so restart it instead.`));
  const why = s.kill || st.frozen ? 'Release the kill switch first.' : !st.systemProxy ? 'Turn on the system proxy first.' : '';
  $('btnReconnect').disabled = reconnecting || !!why || !can.length;
  $('rcText').textContent = [why || (can.length ? `Closes connections opened before StopMyReq, so they come back through it. Pages stay open. ${RECONNECT_COST} Private windows are signed out everywhere.` : ''), ...cant].filter(Boolean).join(' ');
}
onStatus.push(renderReconnect);

async function reconnectBrowsers() {
  if (reconnecting) return;
  // Said once, then the button works right away
  if (!localStorage.getItem('reconnect:asked')) {
    if (!await ask('Reconnect browsers?', [RECONNECT_COST], 'Reconnect')) return;
    localStorage.setItem('reconnect:asked', '1');
  }
  reconnecting = true;
  renderStatus(st);
  try {
    const r = await call('reconnect');
    if (r.restarted) toast(`Reconnected ${listNames(r.browsers)}`, 'ok');
    else toast(`The network process of ${listNames(r.browsers)} did not start again yet. Reload a page, or restart the browser.`, 'error');
  } catch (e) { toast(cleanErr(e), 'error'); }
  reconnecting = false;
  renderStatus(st);
}

$('btnReconnect').onclick = reconnectBrowsers;
$('bannerHide').onclick = () => { hintHidden = true; renderStatus(st); };
