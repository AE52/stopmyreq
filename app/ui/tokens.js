// Token test screen: collect or paste tokens, then see how random they look.
addScreen({
  id: 'tokens', label: 'Token test', badge: 'kCount',
  icon: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M13.5 9.5l2 2"/>',
  html: `
    <div class="toolbar">
      <div class="segmented" id="kSource"><button data-v="paste" class="on">Paste a list</button><button data-v="collect">Collect from a request</button></div>
      <button id="kTest" class="primary">Test tokens</button>
      <button id="kStart" class="primary hidden">Collect</button>
      <button id="kPause" class="hidden">Pause</button>
      <button id="kStop" class="danger-ghost hidden">Stop</button>
      <span id="kInfo" class="muted ellipsis"></span>
    </div>
    <div id="kNote" class="notebar hidden"></div>
    <div class="split h" data-split="tokens">
      <div class="pane" id="kPaste">
        <div class="pane-head"><span>Tokens</span><span id="kLines" class="muted"></span></div>
        <textarea id="kList" class="code" spellcheck="false" placeholder="One token per line, in the order they were made."></textarea>
      </div>
      <div class="pane hidden" id="kCollect">
        <div class="pane-head"><span>Request</span><div class="segmented tiny copy" id="kScheme"><button data-v="https:" class="on">HTTPS</button><button data-v="http:">HTTP</button></div></div>
        <textarea id="kReq" class="code" spellcheck="false" placeholder="Send a request here from History or Repeater. Pick one whose response has a new token each time."></textarea>
        <div class="form kform">
          <div class="row"><button id="kFind">Find tokens</button><span class="muted">Sends the request once and lists values that look like tokens.</span></div>
          <div id="kFound" class="kfound"></div>
          <div class="grid3 kwhere">
            <label class="field"><span>Token is in</span><select id="kFrom"><option value="cookie">Cookie</option><option value="header">Header</option><option value="body">Body</option></select></label>
            <label class="field"><span id="kNameLabel">Cookie name</span><input id="kName" spellcheck="false"></label>
            <label class="field" id="kAfterBox"><span>Text after it</span><input id="kAfter" spellcheck="false"></label>
          </div>
          <div class="grid3">
            <label class="field"><span>Requests</span><input id="kMany" type="number" min="1" max="20000" value="200"></label>
            <label class="field"><span>Delay (ms)</span><input id="kDelay" type="number" min="0" max="60000" value="100"></label>
            <label class="field"><span>At the same time</span><input id="kConc" type="number" min="1" max="5" value="1"></label>
          </div>
          <label class="check"><input type="checkbox" id="kDrop"> Leave out cookies, so the server treats every request as a new visitor</label>
        </div>
      </div>
      <div class="gutter"></div>
      <div class="pane"><div id="kOut" class="kout"></div></div>
    </div>`,
});

let kState = { state: 'idle', got: 0, missed: 0, count: 0 };
const kSource = segmented('kSource', () => renderTokenState());
const kScheme = segmented('kScheme');

function tokenConfig() {
  const from = $('kFrom').value;
  return {
    raw: $('kReq').value, scheme: kScheme.value, count: $('kMany').value, delay: $('kDelay').value, concurrency: $('kConc').value, dropCookies: $('kDrop').checked,
    where: from === 'body' ? { from, before: $('kName').value, after: $('kAfter').value } : { from, name: $('kName').value.trim() },
  };
}

function setWhere(w) {
  $('kFrom').value = w.from;
  $('kName').value = w.from === 'body' ? w.before : w.name;
  $('kAfter').value = w.after || '';
  renderWhere();
}

function renderWhere() {
  const from = $('kFrom').value;
  $('kNameLabel').textContent = { cookie: 'Cookie name', header: 'Header name', body: 'Text before it' }[from];
  $('kAfterBox').classList.toggle('hidden', from !== 'body');
}

function renderTokenState() {
  const collect = kSource.value === 'collect';
  const s = kState;
  const active = s.state === 'running' || s.state === 'paused';
  $('kPaste').classList.toggle('hidden', collect);
  $('kCollect').classList.toggle('hidden', !collect);
  $('kTest').classList.toggle('hidden', collect);
  $('kStart').classList.toggle('hidden', !collect);
  $('kStart').disabled = active || !$('kReq').value.trim();
  $('kFind').disabled = active || !$('kReq').value.trim();
  $('kPause').classList.toggle('hidden', !active);
  $('kPause').textContent = s.state === 'paused' ? 'Resume' : 'Pause';
  $('kStop').classList.toggle('hidden', !active);
  $('kStop').classList.toggle('stop-on', active);
  $('kCount').textContent = active ? `${s.got}/${s.count}` : '';
  const lines = $('kList').value.split('\n').filter((l) => l.trim()).length;
  $('kLines').textContent = lines ? plural(lines, 'line') : '';
  $('kTest').disabled = !lines;
  const word = { running: 'Collecting', paused: 'Paused', done: 'Finished', stopped: 'Stopped' }[s.state];
  $('kInfo').textContent = word && (collect || active) ? `${word}, ${plural(s.got, 'token')} of ${s.count.toLocaleString('en-US')}${s.missed ? `, ${s.missed} without a token` : ''}` : '';
  $('kNote').textContent = s.reason || '';
  $('kNote').classList.toggle('hidden', !s.reason || !(collect || active));
}

const VERDICT = { clean: 'ok', part: 'info', few: 'warn', none: 'info', doubt: 'warn', weak: 'bad' };

function bar(value, max) {
  const b = el('div', 'kbar');
  const i = el('i');
  i.style.width = `${Math.min(100, (value / max) * 100)}%`;
  b.append(i);
  return b;
}

function renderResult(r) {
  const out = $('kOut');
  out.textContent = '';
  const head = el('div', `kverdict ${VERDICT[r.verdict]}`);
  head.append(el('h3', '', r.headline), el('p', '', r.summary));
  out.append(head);
  if (r.verdict === 'none') { out.append(needBox(r)); return; }

  if (r.findings.length) {
    const ul = el('ul', 'kpoints');
    for (const f of r.findings) ul.append(el('li', f.level, f.text));
    out.append(ul);
  }

  const facts = [['Tokens', r.total], ['Different', r.unique], ['Length', r.length]];
  const c = r.characters;
  if (c) {
    facts.push(['Characters used', `${c.alphabet} (${c.size})`], ['Changing characters', `${c.moving} of ${r.length}`], ['Entropy, at most', `${Math.round(c.entropy)} bits`]);
    facts.push(['Uneven characters', c.uneven == null ? `needs ${c.need.toLocaleString('en-US')} tokens` : c.uneven]);
  }
  if (r.bits) {
    const b = r.bits;
    facts.push(['Changing bits', `${b.varying} of ${b.width}`], ['Bits that lean', b.biased], ['Linked neighbour bits', b.near], ['Bits linked to the token before', b.before]);
  }
  const grid = el('dl', 'kfacts');
  for (const [k, v] of facts) grid.append(el('dt', '', k), el('dd', '', typeof v === 'number' ? v.toLocaleString('en-US') : v));
  out.append(grid);
  if (r.bitsNote) out.append(el('p', 'muted', r.bitsNote));

  if (c) {
    out.append(el('h4', '', 'Entropy per character'), el('p', 'muted', `The most a character can have here is ${c.max.toFixed(1)} bits. "At most" above is the sum, as if no character depended on another.`));
    const chart = el('div', 'kcols');
    for (const x of c.columns.slice(0, 256)) {
      const col = el('div', `kcol${x.uneven ? ' bad' : ''}`);
      col.title = `Character ${x.pos}: ${x.entropy} bits, ${plural(x.distinct, 'different value')}${x.uneven ? ', not evenly spread' : ''}`;
      const i = el('i');
      i.style.height = `${c.max ? Math.max(2, (x.entropy / c.max) * 100) : 2}%`;
      col.append(i);
      chart.append(col);
    }
    out.append(chart);
  }
  out.append(needBox(r));
}

function needBox(r) {
  const box = el('div', 'kneed');
  const n = r.used || 0;
  box.append(el('h4', '', 'How many tokens a result needs'));
  for (const [need, what] of [[r.need.any, 'Repeats, order and a first look at the characters'], [r.characters?.need || r.need.characters, 'Character test: is every character evenly spread?'], [r.need.bits, 'Bit test: do bits lean, or depend on each other?']]) {
    const row = el('div', `kneed-row${n >= need ? ' ok' : ''}`);
    row.append(el('span', 'kneed-n', need.toLocaleString('en-US')), el('span', '', what), bar(n, need));
    box.append(row);
  }
  box.append(el('p', 'muted', 'Fewer tokens only show large problems. No number of tokens can prove that they are safe.'));
  return box;
}

async function testTokens(list) {
  try { renderResult(await call('tokenTest', { list })); } catch (e) { fail(e); }
}

function toTokens(raw, url) {
  $('kReq').value = raw;
  try { kScheme.set(new URL(url).protocol === 'http:' ? 'http:' : 'https:'); } catch {}
  $('kFound').textContent = '';
  kSource.set('collect');
  renderTokenState();
  showTab('tokens');
}
sendTargets.splice(2, 0, { label: 'Token test', request: true, run: ({ text, url }) => toTokens(text, url) });

window.projectSections.tokens = {
  get: async () => {
    const busy = kState.state === 'running' || kState.state === 'paused';
    const { concurrency, dropCookies, count, delay, raw, scheme, where } = tokenConfig();
    return { source: kSource.value, list: busy ? (await call('tokenList')).join('\n') : $('kList').value, raw, scheme, where, count, delay, concurrency, dropCookies };
  },
  set: (d) => {
    const str = (v, def) => (['string', 'number'].includes(typeof v) ? String(v) : def);
    kSource.set(oneOf(['paste', 'collect'], d?.source, 'paste'));
    $('kList').value = asText(d?.list);
    $('kReq').value = asText(d?.raw);
    kScheme.set(oneOf(['http:', 'https:'], d?.scheme, 'https:'));
    const w = d?.where;
    setWhere({ from: oneOf(['cookie', 'header', 'body'], w?.from, 'cookie'), name: asText(w?.name), before: asText(w?.before), after: asText(w?.after) });
    for (const [id, v, def] of [['kMany', d?.count, '200'], ['kDelay', d?.delay, '100'], ['kConc', d?.concurrency, '1']]) $(id).value = str(v, def);
    $('kDrop').checked = !!d?.dropCookies;
    $('kFound').textContent = '';
    renderTokenState();
    testTokens([]);
  },
};

$('kFrom').onchange = renderWhere;
$('kReq').oninput = renderTokenState;
$('kList').oninput = renderTokenState;
$('kTest').onclick = () => testTokens($('kList').value.split('\n'));
$('kFind').onclick = async () => {
  const box = $('kFound');
  try {
    const r = await call('tokenFind', { cfg: tokenConfig() });
    box.textContent = '';
    if (!r.items.length) box.append(el('span', 'muted', `Nothing in the ${r.status} response looks like a token. Enter the place yourself.`));
    for (const c of r.items) {
      const b = el('button', 'small');
      b.append(el('span', '', c.label), el('code', 'ellipsis', c.sample));
      b.title = c.sample;
      b.onclick = () => { setWhere(c.where); for (const x of box.children) x.classList.toggle('on', x === b); };
      box.append(b);
    }
    box.firstChild?.click?.();
  } catch (e) { fail(e); }
};
$('kStart').onclick = async () => {
  try { kState = await call('tokenStart', { cfg: tokenConfig() }); renderTokenState(); } catch (e) { fail(e); }
};
$('kPause').onclick = () => call(kState.state === 'paused' ? 'tokenResume' : 'tokenPause').catch(fail);
$('kStop').onclick = () => call('tokenStop').catch(fail);

let kTested = 0;
window.smr.onEvent((m) => {
  if (m.type !== 'tokens') return;
  const wasActive = kState.state === 'running' || kState.state === 'paused';
  kState = m.data;
  renderTokenState();
  const over = kState.state === 'done' || kState.state === 'stopped';
  // Test now and then while collecting, and once more at the end
  if ((over && wasActive) || (!over && Date.now() - kTested > 3000 && kState.got >= 20)) { kTested = Date.now(); if (kState.got) testTokens(); }
  if (over && wasActive && kState.got) call('tokenList').then((l) => { if (l.length) $('kList').value = l.join('\n'); renderTokenState(); }).catch(fail);
});

renderWhere();
renderTokenState();
testTokens([]);
