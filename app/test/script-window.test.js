// The real script process in Electron: what a script can reach, and what happens to one that never ends.
// Starts an Electron without a window, a temporary profile and servers on 127.0.0.1 only.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let electron = '';
try {
  const dist = path.join(path.dirname(require.resolve('electron/package.json')), 'dist');
  electron = path.join(dist, fs.readFileSync(path.join(dist, '..', 'path.txt'), 'utf8'));
} catch { /* not installed */ }
const skip = !electron || !fs.existsSync(electron) ? 'Electron is not installed' : process.platform === 'linux' && !process.env.DISPLAY ? 'no display' : false;

let r;
test('the script process starts', { skip, timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-window-'));
  const child = spawn(electron, [path.join(__dirname, 'script-window-app.js'), dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 80000);
  await new Promise((done) => { child.on('close', done); });
  clearTimeout(timer);
  fs.rmSync(dir, { recursive: true, force: true });
  const line = text.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, text);
  r = JSON.parse(line.slice(7));
  assert.equal(r.failed, undefined);
  if (process.env.SMR_SHOW) console.log(JSON.stringify(r, null, 1));
});

const no = (list) => list.filter(([, v]) => !/^(no|silent|null)/.test(v));

test('a script has the language and nothing else', { skip }, () => {
  const { names, tries } = r.script;
  for (const n of ['require', 'process', 'module', 'global', 'Buffer', 'fetch', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'navigator', 'location',
    'indexedDB', 'caches', 'BroadcastChannel', 'MessageChannel', 'postMessage', 'addEventListener', 'setTimeout', 'setInterval', 'queueMicrotask', 'self', 'window', 'document', 'WebAssembly', 'Atomics', 'SharedArrayBuffer',
    'FileReader', 'Blob', 'Notification', 'RTCPeerConnection', 'smr', 'smrRegister', 'ipcRenderer', 'electron']) assert.ok(!names.includes(n), n);
  for (const n of ['JSON', 'Math', 'URL', 'TextDecoder', 'crypto', 'console', 'log']) assert.ok(names.includes(n), n);
  assert.deepEqual(no(tries), []);
});

test('the process has no Node, files or network, also without what the script code takes away', { skip }, () => {
  assert.deepEqual(r.prefs.slice(0, 4), [true, true, false, false]);
  assert.ok(!r.prefs[4], 'no preload script');
  for (const k of ['page', 'worker']) assert.deepEqual(no(r[k]), [], k);
  assert.deepEqual(r.seenInside, []);
  assert.equal(r.url, 'data:text/html;');
  // No policy in the page: the session still stops everything
  const got = [...r.bare, ...r.bareWorker].filter(([k, v]) => !['eval', 'storage'].includes(k) && !/^(no|silent|null)/.test(v));
  assert.deepEqual(got, []);
  assert.deepEqual(r.seenBare, []);
});

test('a script that never ends loses its process, the app does not wait for it', { skip }, () => {
  for (const k of ['loop', 'async']) {
    assert.match(r[k].error, /Took longer than 1000 ms/, k);
    assert.ok(r[k].ms >= 990 && r[k].ms < 4000, `${k} ${r[k].ms}`);
    assert.equal(r[k].ended, true, k);
    assert.equal(r[k].next, 2, `${k}: other scripts go on`);
  }
  assert.ok(r.worstGap < 700, `the app stood still for ${r.worstGap} ms`);
  assert.equal(r.closed, true, 'no process when no script is on');
});

test('mistakes come back with their line, big results are refused', { skip }, () => {
  assert.match(r.line, /^Line 4: TypeError/);
  assert.match(r.bad, /^Line 2: .*SyntaxError/);
  assert.match(r.big, /too big/);
});
