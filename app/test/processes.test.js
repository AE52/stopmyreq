// Which processes belong to which browser on macOS and Windows. All process lists are recorded or made up:
// nothing is looked up, and signals only go to a list in the test.
const test = require('node:test');
const assert = require('node:assert');
const B = require('../browsers');
const mac = require('../system-mac');
const win = require('../system-win');

const HELPERS = '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/140.0/Helpers';
const NET = '--type=utility --utility-sub-type=network.mojom.NetworkService --lang=en';
const FF = '/Applications/Firefox.app/Contents/MacOS';
const WK = '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit';
const SAFARI = '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari';
const wk = (n) => `${WK}.${n}.xpc/Contents/MacOS/com.apple.WebKit.${n}`;

// pid, state, program, arguments
const CHROME = [
  [100, 'S', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  [101, 'S', `${HELPERS}/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper`, NET],
  [102, 'S', `${HELPERS}/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)`, '--type=renderer'],
  [110, 'S', '/Applications/Slack.app/Contents/Frameworks/Slack Helper.app/Contents/MacOS/Slack Helper', NET],
];
const FIREFOX = [
  [200, 'S', `${FF}/firefox`],
  [201, 'S', `${FF}/plugin-container.app/Contents/MacOS/plugin-container`, '-parentBuildID 20260101 -prefsHandle 0:1 -appDir /Applications/Firefox.app/Contents/Resources/browser {abc} 200 gecko-crash-server-pipe.200 socket'],
  [202, 'S', `${FF}/plugin-container.app/Contents/MacOS/plugin-container`, '-childID 1 -isForBrowser -prefsHandle 0:1 {def} 200 gecko-crash-server-pipe.200 tab'],
  [203, 'S', `${FF}/gpu-helper.app/Contents/MacOS/Firefox GPU Helper`, '{ghi} 200 gecko-crash-server-pipe.200 gpu'],
  // Name the program, but are something else
  [210, 'S', '/usr/bin/tail', `-f ${FF}/firefox`],
  [211, 'S', '/bin/sh', `-c ${FF}/firefox socket`],
  [212, 'S', '/Applications/Firefoxy.app/Contents/MacOS/firefox'],
];
const WEBKIT = [
  [300, 'S', SAFARI],
  [301, 'S', wk('Networking')], // Safari's
  [302, 'S', wk('WebContent')],
  [310, 'S', '/System/Applications/Mail.app/Contents/MacOS/Mail'],
  [311, 'S', wk('Networking')], // Mail's
  [320, 'S', '/Applications/Safari Books.app/Contents/MacOS/Reader'],
  [321, 'S', wk('Networking')], // of that app
];
// Form and names as in the output for an app with a web view on macOS 26.7
const print = (pid, services) => `pid/${pid} = {\n\ttype = pid\n\thandle = ${pid}\n\tservice count = ${services.length}\n\tcreator = Safari[${pid}]\n\n\tenvironment = {\n\t\tHOME => /Users/me\n\t}\n\n\tservices = {\n${
  services.map(([p, n]) => `\t\t${String(p).padStart(8)}      - \t${n}`).join('\n')}\n\t}\n\n\tservice stubs = {\n\t\tcom.apple.WebKit.Networking\n\t}\n}\n`;
const OWNERS = { 300: print(300, [[302, 'com.apple.WebKit.WebContent.E5C8E935-7C36-40CE-A33F-4D765D2F338E'], [0, 'com.apple.WebKit.WebContent'], [0, 'com.apple.WebKit.Networking'],
  [301, 'com.apple.WebKit.Networking.44892133-1C3A-4C84-8CD2-0DACAC7409D9']]) };

function fake(list, { owners = OWNERS, lsof = '' } = {}) {
  const calls = [];
  const signals = [];
  const line = ([pid, stat, path, args], what) => `${String(pid).padStart(5)} ${what === 'comm' ? `${stat.padEnd(4)} ${path}` : `${stat.padEnd(4)} ${path}${args ? ` ${args}` : ''}`}`;
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'ps' && args[0] === '-axo') return { stdout: list.map((p) => line(p)).join('\n') };
    if (cmd === 'ps' && args[0] === '-xo') return { stdout: list.map((p) => line(p, 'comm')).join('\n') };
    if (cmd === 'ps') return { stdout: `${list.find(([pid]) => String(pid) === args.at(-1))?.[2] || ''}\n` };
    if (cmd === 'launchctl') { const pid = args[1].split('/')[1]; return owners[pid] ? { stdout: owners[pid] } : { err: new Error('x'), stdout: 'Could not find domain' }; }
    if (cmd === 'lsof') return { stdout: lsof };
    throw new Error(cmd);
  };
  const kill = (pid, sig) => {
    signals.push([pid, sig]);
    const p = list.find(([x]) => x === pid);
    if (!p) throw new Error('ESRCH');
    p[1] = sig === 'SIGSTOP' ? 'T' : 'S';
  };
  return { exec, kill, calls, signals };
}
const copy = (...lists) => lists.flat().map((p) => [...p]);

test('Chromium: only the network process of the chosen browser, as before', async () => {
  const f = fake(copy(CHROME, FIREFOX, WEBKIT));
  assert.deepEqual(await mac.networkPids(['chrome', 'chromium'], f), [{ pid: 101, browser: 'chrome', stopped: false }]);
  assert.deepEqual(f.calls, ['ps -axo pid=,stat=,command='], 'nothing more is asked for when Firefox and Safari are not chosen');
  assert.equal(await mac.freezeBrowsers(true, ['chrome', 'chromium'], f), 1);
  assert.deepEqual(f.signals, [[101, 'SIGSTOP']]);
});

test('Firefox: main and socket process, no look-alikes', async () => {
  const f = fake(copy(CHROME, FIREFOX, WEBKIT));
  assert.deepEqual((await mac.networkPids(['firefox'], f)).map((p) => [p.pid, p.browser]), [[200, 'firefox'], [201, 'firefox']]);
  await mac.freezeBrowsers(true, ['firefox'], f);
  assert.deepEqual(f.signals, [[200, 'SIGSTOP'], [201, 'SIGSTOP']]);
  assert.equal(B.browserForApp('Firefox Developer Edition'), 'firefox');
  assert.equal(B.browserForApp('Firefox Nightly'), 'firefox');
  assert.equal(B.browserForApp('Firefoxy'), null);
  assert.equal(B.browserForExe('firefox.exe'), 'firefox');
});

test('Safari: only the network process launchd started for Safari', async () => {
  const f = fake(copy(CHROME, FIREFOX, WEBKIT));
  const r = await mac.inspect(['safari'], f);
  assert.deepEqual(r, { pids: [{ pid: 301, browser: 'safari', stopped: false }], running: ['safari'], unsure: [] });
  await mac.freezeBrowsers(true, ['safari'], f);
  assert.deepEqual(f.signals, [[301, 'SIGSTOP']]);
  assert.equal(f.calls.filter((c) => c.startsWith('launchctl')).join(), 'launchctl print pid/300,launchctl print pid/300');
});

test('Safari: when the owner is not clear, nothing is paused and it is reported', async () => {
  const text = OWNERS[300];
  const odd = { nothing: {}, empty: { 300: '' }, 'other pid': { 300: text.replaceAll('300', '310') }, 'no services': { 300: text.replace('\tservices = {', '\tthings = {') }, 'not listed': { 300: print(300, []) }, cut: { 300: text.slice(0, text.indexOf('com.apple.WebKit.Networking.44892133')) } };
  for (const [name, owners] of Object.entries(odd)) {
    const f = fake(copy(CHROME, WEBKIT), { owners });
    const r = await mac.inspect(['chrome', 'safari'], f);
    assert.deepEqual([r.pids.map((p) => p.pid), r.unsure, r.running.includes('safari')], [[101], ['safari'], true], name);
    await mac.freezeBrowsers(true, ['chrome', 'safari'], f);
    assert.deepEqual(f.signals, [[101, 'SIGSTOP']], name);
  }
  // Just started, without a network process
  const g = fake(copy(CHROME, WEBKIT).filter(([, , path]) => !path.endsWith('Networking')), { owners: { 300: print(300, []) } });
  assert.deepEqual(await mac.inspect(['safari'], g), { pids: [], running: ['safari'], unsure: [] });
  // A pid that is something else by now
  const f = fake(copy(WEBKIT).map((p) => (p[0] === 301 ? [301, 'S', '/usr/bin/vim'] : p)));
  assert.deepEqual((await mac.inspect(['safari'], f)).pids, []);
});

test('Safari not running: the WebKit processes of other apps are left alone', async () => {
  const f = fake(copy(WEBKIT).filter(([pid]) => pid > 302));
  assert.deepEqual(await mac.inspect(undefined, f), { pids: [], running: [], unsure: [] });
  assert.equal(await mac.freezeBrowsers(true, undefined, f), 0);
  assert.deepEqual(f.signals, []);
});

test('resume covers every browser, also a Safari process whose app is gone', async () => {
  const list = copy(CHROME, FIREFOX, WEBKIT);
  const f = fake(list);
  await mac.freezeBrowsers(true, ['firefox', 'safari'], f);
  list.splice(list.findIndex(([pid]) => pid === 300), 1); // Safari has quit, launchd has no list any more
  f.signals.length = 0;
  await mac.freezeBrowsers(false, ['chrome'], f);
  assert.deepEqual(f.signals.map(([pid, s]) => `${pid} ${s}`).sort(), ['101 SIGCONT', '200 SIGCONT', '201 SIGCONT', '301 SIGCONT']);
  f.signals.length = 0;
  await mac.freezeBrowsers(false, undefined, f);
  assert.ok(!f.signals.some(([pid]) => pid === 301), 'only once');
});

test('connections: Firefox, Safari and other WebKit apps are told apart', async () => {
  const list = copy(CHROME, FIREFOX, WEBKIT);
  const who = async (pid, more = {}, cache = new Map()) => {
    const f = fake(list, { ...more, lsof: `p${process.pid}\nn127.0.0.1:8899->127.0.0.1:5000\np${pid}\nn127.0.0.1:5000->127.0.0.1:8899\n` });
    const p = await mac.processForPort(5000, { exec: f.exec, cache });
    return [p.name, p.browser, cache.size];
  };
  assert.deepEqual(await who(101), ['Google Chrome', 'chrome', 1]);
  assert.deepEqual(await who(200), ['Firefox', 'firefox', 1]);
  assert.deepEqual(await who(201), ['Firefox', 'firefox', 1]);
  assert.deepEqual(await who(301), ['Safari', 'safari', 1]);
  assert.deepEqual(await who(311), ['com.apple.WebKit.Networking', null, 1]);
  // Not known: not Safari, and asked again for the next connection
  assert.deepEqual(await who(301, { owners: {} }), ['com.apple.WebKit.Networking', null, 0]);
});

test('Windows: the search for Chromium is the same as before, Firefox has its own', () => {
  assert.equal(win.findScript(['chrome', 'edge']),
    `$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*network.mojom.NetworkService*' })`);
  const s = win.findScript(['chrome', 'firefox', 'safari']);
  assert.match(s, /Name='chrome\.exe' OR Name='firefox\.exe'"/);
  assert.match(s, /-like '\*network\.mojom\.NetworkService\*' -or \(\$_\.Name -eq 'firefox\.exe' -and \$_\.CommandLine -and \(\$_\.CommandLine -notlike '\*-contentproc\*' -or \$_\.CommandLine -match ' socket\\s\*\$'\)\)/);
  assert.match(win.findScript(['safari']), /-Filter "Name=''"/);
});
