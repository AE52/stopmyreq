// Reconnecting: which process gets the signal, when it is refused, and which connections count as old.
// Process lists and connections are made up, and signals only go to a list in the test.
const test = require('node:test');
const assert = require('node:assert');
const mac = require('../system-mac');
const win = require('../system-win');
const { canReconnect, IDS } = require('../browsers');
const { Reconnect } = require('../reconnect');

const helper = (app) => `/Applications/${app}.app/Contents/Frameworks/${app} Framework.framework/Versions/1/Helpers/${app} Helper.app/Contents/MacOS/${app} Helper`;
const NET = '--type=utility --utility-sub-type=network.mojom.NetworkService --lang=en';
const list = () => [
  [100, 'S', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  [101, 'S', `${helper('Google Chrome')} ${NET}`],
  [102, 'S', `${helper('Google Chrome')} --type=renderer`],
  [103, 'S', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --note=network.mojom.NetworkService'], // a main process that names it
  [120, 'S', `${helper('Brave Browser')} ${NET}`],
  [130, 'S', `/Applications/Slack.app/Contents/Frameworks/Slack Helper.app/Contents/MacOS/Slack Helper ${NET}`],
  [200, 'S', '/Applications/Firefox.app/Contents/MacOS/firefox'],
  [300, 'S', '/Applications/Safari.app/Contents/MacOS/Safari'],
];

// before: called when one process is looked up again, right before its signal
function fake(procs, { before = () => {} } = {}) {
  const signals = [];
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    assert.equal(cmd, 'ps');
    if (args[0] === '-axo') return { stdout: procs.map((p) => p.join(' ')).join('\n') };
    assert.deepEqual(args.slice(0, 3), ['-o', 'stat=,command=', '-p']);
    before(Number(args[3]));
    const p = procs.find(([pid]) => String(pid) === args[3]);
    return { stdout: p ? `${p[1]}    ${p[2]}\n` : '' };
  };
  return { exec, signals, calls, kill: (pid, sig) => signals.push([pid, sig]) };
}

test('only Chromium browsers can be reconnected', () => {
  assert.deepEqual(IDS.filter((id) => !canReconnect(id)), ['firefox', 'safari']);
  assert.equal(canReconnect('nope'), false);
});

test('macOS: only the network process of the chosen browsers gets SIGTERM', async () => {
  const f = fake(list());
  assert.deepEqual(await mac.endNetwork(['chrome'], f), { ended: [{ pid: 101, browser: 'chrome' }], paused: 0 });
  assert.deepEqual(f.signals, [[101, 'SIGTERM']]);
  assert.equal(f.calls.at(-1), 'ps -o stat=,command= -p 103', 'the main process was looked at and left alone');

  const all = fake(list());
  await mac.endNetwork(IDS, all);
  assert.deepEqual(all.signals, [[101, 'SIGTERM'], [120, 'SIGTERM']]);

  for (const ids of [[], ['firefox', 'safari']]) {
    const none = fake(list());
    assert.deepEqual(await mac.endNetwork(ids, none), { ended: [], paused: 0 });
    assert.deepEqual(none.signals, []);
  }
});

test('macOS: the process is checked again right before the signal', async () => {
  const becomes = {
    gone: (procs, i) => procs.splice(i, 1),
    'another program': (procs, i) => { procs[i] = [101, 'S', '/usr/bin/vim network.mojom.NetworkService']; },
    'another browser': (procs, i) => { procs[i] = [101, 'S', `${helper('Brave Browser')} ${NET}`]; },
    'a renderer': (procs, i) => { procs[i] = [101, 'S', `${helper('Google Chrome')} --type=renderer`]; },
    'the main process': (procs, i) => { procs[i] = [101, 'S', procs[0][2]]; },
  };
  for (const [name, change] of Object.entries(becomes)) {
    const procs = list();
    const f = fake(procs, { before: (pid) => { if (pid === 101) change(procs, procs.findIndex(([p]) => p === 101)); } });
    assert.deepEqual((await mac.endNetwork(['chrome'], f)).ended, [], name);
    assert.deepEqual(f.signals, [], name);
  }
  const procs = list();
  const f = fake(procs, { before: () => { procs[1][1] = 'T'; } });
  assert.deepEqual(await mac.endNetwork(['chrome'], f), { ended: [], paused: 1 });
  assert.deepEqual(f.signals, []);
});

test('macOS: the kill switch can stop it between two processes', async () => {
  const f = fake(list());
  const r = await mac.endNetwork(['chrome', 'brave'], { ...f, allowed: () => f.signals.length < 1 });
  assert.deepEqual(r.ended.map((p) => p.pid), [101]);
  assert.deepEqual(f.signals, [[101, 'SIGTERM']]);
});

test('macOS: open connections that do not go to the proxy', async () => {
  const calls = [];
  const stdout = ['p101', 'f20', 'n192.168.1.5:50001->93.184.216.34:443', 'f21', 'n127.0.0.1:50002->127.0.0.1:8899', 'f22', 'n[2001:db8::5]:50003->[2001:db8::1]:443',
    'f23', 'n[::1]:50004->[::1]:3000', 'f24', 'n*:5353', 'p999', 'f3', 'n192.168.1.5:50005->93.184.216.34:443', ''].join('\n');
  const exec = async (...a) => { calls.push(a); return { stdout }; };
  assert.deepEqual(await mac.openConnections([101, 120], { exec }), [
    { pid: 101, key: '101 192.168.1.5:50001->93.184.216.34:443' }, { pid: 101, key: '101 [2001:db8::5]:50003->[2001:db8::1]:443' }]);
  assert.equal(calls[0][1].join(' '), '-nP -a -p 101,120 -iTCP -sTCP:ESTABLISHED -Fpn');
  assert.deepEqual(await mac.openConnections([], { exec }), [], 'lsof without a process would list all');
  assert.equal(calls.length, 1);
});

test('Windows: connections and the end of one process', async () => {
  const text = '\r\nAktive Verbindungen\r\n\r\n  Proto  Lokale Adresse  Remoteadresse  Status  PID\r\n'
    + '  TCP    192.168.1.5:50001      93.184.216.34:443      HERGESTELLT     101\r\n  TCP    127.0.0.1:50002        127.0.0.1:8899         HERGESTELLT     101\r\n'
    + '  TCP    0.0.0.0:5353           0.0.0.0:0              ABHÖREN         101\r\n  TCP    [2001:db8::5]:50003    [2001:db8::1]:443      HERGESTELLT     101\r\n'
    + '  TCP    [::1]:50004            [::1]:3000             HERGESTELLT     101\r\n  TCP    192.168.1.5:50005      93.184.216.34:443      HERGESTELLT     999\r\n';
  assert.deepEqual(win.parseConnections(text, [101]).map((c) => c.key), ['101 192.168.1.5:50001->93.184.216.34:443', '101 [2001:db8::5]:50003->[2001:db8::1]:443']);

  const s = win.endScript(101, 'chrome');
  assert.match(s, /GetProcessById\(101\).*Handle[\s\S]*ProcessId=101[\s\S]*@\('chrome\.exe'\) -contains \$c\.Name[\s\S]*--type=utility[\s\S]*network\.mojom\.NetworkService[\s\S]*Suspended[\s\S]*\$p\.Kill\(\)/);
  assert.match(win.endScript(200, 'firefox'), /@\(\) -contains/, 'no name fits');

  const asked = [];
  const answers = { 1: 'ended\r\n', 2: 'paused\r\n', 3: '' };
  const deps = { find: async (ids) => { asked.push(ids); return [1, 2, 3].map((pid) => ({ pid, browser: 'chrome' })); }, script: async (x) => ({ stdout: answers[x.match(/ById\((\d)/)[1]] }) };
  assert.deepEqual(await win.endNetwork(['chrome', 'firefox', 'safari'], deps), { ended: [{ pid: 1, browser: 'chrome' }], paused: 1 });
  assert.deepEqual(asked, [['chrome']]);
  assert.deepEqual((await win.endNetwork(['chrome'], { ...deps, allowed: () => false })).ended, []);
});

// ---------- the feature ----------

function setup(more = {}) {
  const settings = { browsers: ['chrome', 'firefox'], kill: false };
  const x = { settings, pids: [{ pid: 101, browser: 'chrome' }], open: [], proxy: true, frozen: 0, ends: 0, looks: 0, changes: 0, next: 500 };
  x.system = {
    networkPids: async (ids) => { x.looks++; assert.deepEqual(ids, ['chrome']); return x.pids; },
    openConnections: async (pids) => { x.looks++; return x.open.filter((c) => pids.includes(c.pid)); },
    endNetwork: async (ids, { allowed }) => {
      if (!x.pids.length || !allowed()) return { ended: [], paused: 0 };
      x.ends++;
      const ended = x.pids;
      x.pids = [{ pid: x.next++, browser: 'chrome' }];
      x.open = [];
      return { ended, paused: 0 };
    },
  };
  x.r = new Reconnect({ system: x.system, settings: () => settings, proxyOn: () => x.proxy, frozen: () => x.frozen, onChange: () => x.changes++, settleMs: 5, pollMs: 2, restartMs: 60, ...more });
  return x;
}
const conn = (n, pid = 101) => ({ pid, key: `${pid} c${n}` });

test('the hint counts connections from before, not the ones opened later', async () => {
  const x = setup();
  x.open = [conn(1), conn(2)];
  await x.r.watch();
  assert.deepEqual(x.r.status(), { count: 2, browsers: ['Google Chrome'] });
  x.open = [conn(2), conn(3)];
  await x.r.check();
  assert.equal(x.r.status().count, 1);
  x.open = [conn(3)]; // for example a host that is excluded from the proxy
  await x.r.check();
  assert.deepEqual(x.r.status(), { count: 0, browsers: [] });
  const looks = x.looks;
  await x.r.check();
  assert.equal(x.looks, looks, 'nothing is looked up when there is nothing left to watch');
  assert.equal(x.changes, 3);
});

test('no hint without the proxy, and only the last watch counts', async () => {
  const x = setup();
  x.open = [conn(1)];
  x.proxy = false;
  await x.r.watch();
  assert.equal(x.looks, 0);
  x.proxy = true;
  const first = x.r.watch();
  x.proxy = false;
  await Promise.all([first, x.r.watch()]);
  assert.equal(x.r.status().count, 0);
});

test('reconnect ends the process once, forgets its connections and waits for the new one', async () => {
  const x = setup();
  x.open = [conn(1)];
  await x.r.watch();
  const [a, b] = await Promise.all([x.r.run(), x.r.run()]);
  assert.deepEqual(a, { browsers: ['Google Chrome'], restarted: true });
  assert.equal(a, b);
  assert.equal(x.ends, 1, 'a double click is one reconnect');
  assert.equal(x.r.status().count, 0);
  assert.equal(x.r.busy, null);
});

test('it says so when no new process appears', async () => {
  const x = setup();
  const end = x.system.endNetwork;
  x.system.endNetwork = async (...a) => { const r = await end(...a); x.pids = []; return r; };
  assert.equal((await x.r.run()).restarted, false);
});

test('refused while the kill switch is on, a process is paused, the proxy is off or nothing fits', async () => {
  const cases = [
    [(x) => { x.settings.kill = true; }, /kill switch/],
    [(x) => { x.frozen = 1; }, /paused/],
    [(x) => { x.proxy = false; }, /system proxy/],
    [(x) => { x.settings.browsers = ['firefox', 'safari']; }, /can be reconnected/],
    [(x) => { x.pids = []; }, /is running/],
  ];
  for (const [change, why] of cases) {
    const x = setup();
    change(x);
    await assert.rejects(x.r.run(), why);
    assert.equal(x.ends, 0);
    assert.equal(x.r.busy, null);
  }
  // Pressed while the processes are looked up
  const x = setup();
  const end = x.system.endNetwork;
  x.system.endNetwork = (...a) => { x.settings.kill = true; return end(...a); };
  await assert.rejects(x.r.run(), /kill switch/);
  assert.equal(x.ends, 0);
});

test('in a hands-off run nothing is looked up or ended', async () => {
  const x = setup({ handsOff: true });
  x.open = [conn(1)];
  await x.r.watch();
  await x.r.check();
  await assert.rejects(x.r.run(), /test run/);
  assert.deepEqual([x.looks, x.ends], [0, 0]);
});

test('no MCP tool mentions it, and main.js only offers it to the window', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const f of ['mcp.js', 'mcp-tools.js']) assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /reconnect|endNetwork/i, f);
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.equal(main.match(/reconnect\.run\(/g).length, 1); // never by itself
  const ui = fs.readFileSync(path.join(__dirname, '..', 'ui', 'reconnect.js'), 'utf8');
  assert.match(ui, /if \(!await ask\(/);
  assert.doesNotMatch(ui, /localStorage/); // asked every time
  assert.match(main, /handsOff: HANDS_OFF/);
});
