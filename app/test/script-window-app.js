// Runs inside Electron, started by script-window.test.js: tries to get out of the script process.
// Talks only to servers it starts on 127.0.0.1. Prints one line of JSON.
if (!process.versions.electron) return; // node --test also looks at this file
const { app } = require('electron');
const dgram = require('dgram');
const http = require('http');

app.setPath('userData', process.argv.at(-1));
app.dock?.hide();
const out = {};
const tick = (ms) => new Promise((r) => { setTimeout(r, ms); });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }; // signal 0 only asks

app.whenReady().then(async () => {
  const { createScriptWindow } = require('../script-window');
  const { ScriptHost } = require('../scripts');

  const seen = [];
  const web = http.createServer((q, r) => { seen.push(q.url); r.setHeader('access-control-allow-origin', '*'); r.end('1'); });
  web.on('upgrade', (q, s) => { seen.push(q.url); s.destroy(); });
  web.on('connection', () => seen.push('connection'));
  await new Promise((r) => { web.listen(0, '127.0.0.1', r); });
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => seen.push('udp'));
  await new Promise((r) => { udp.bind(0, '127.0.0.1', r); });
  const at = `127.0.0.1:${web.address().port}`;

  // ---------- as a script ----------
  const logs = [];
  const boxes = [];
  const host = new ScriptHost({ createRunner: (gone) => { const b = createScriptWindow(gone); boxes.push(b); return b; } });
  host.on('log', (s, level, text) => logs.push([s.id, level, text]));
  const code = `
    const tell = async (name, fn) => { let r; try { r = await fn(); r = 'got ' + typeof r; } catch (e) { r = 'no: ' + e.name; } return [name, r]; };
    async function onRequest(req) {
      const names = new Set();
      for (let o = globalThis; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) names.add(k);
      const F = (() => {}).constructor;
      const AF = (async () => {}).constructor;
      req.body = JSON.stringify({ names: [...names], tries: [
        await tell('eval', () => eval('1')), await tell('Function', () => F('return 1')()), await tell('AsyncFunction', () => AF('return 1')()),
        await tell('require', () => require('fs')), await tell('process', () => process.pid), await tell('fetch', () => fetch('http://${at}/fetch')),
        await tell('WebSocket', () => new WebSocket('ws://${at}/ws')), await tell('XMLHttpRequest', () => new XMLHttpRequest()),
        await tell('importScripts', () => importScripts('http://${at}/is')), await tell('import http', () => import('http://${at}/import')),
        await tell('import file', () => import('file:///etc/hosts')), await tell('import data', () => import('data:text/javascript,export default 1')),
        await tell('import node', () => import('node:fs')), await tell('Worker', () => new Worker('x')), await tell('setTimeout', () => setTimeout(() => {}, 0)),
        await tell('postMessage', () => postMessage('x')), await tell('WebAssembly', () => WebAssembly.Memory), await tell('navigator', () => navigator.sendBeacon) ] });
    }`;
  let t = Date.now();
  host.set([{ id: 'a', name: 'a', code }, { id: 'b', name: 'b', code: "function onRequest(r) { r.setHeader('x-b', '1'); }" },
    { id: 'loop', name: 'loop', code: 'function onRequest() { for (;;) {} }' }, { id: 'async', name: 'async', code: 'async function onRequest() { for (;;) await null; }' },
    { id: 'big', name: 'big', code: "function onRequest(r) { r.body = 'x'.repeat(9e6); }" }, { id: 'bad', name: 'bad', code: 'function onRequest(r) {\n  let = = 1;\n}' },
    { id: 'line', name: 'line', code: '// one\nfunction onRequest(r) {\n\n  r.nothing.x = 1;\n}' }]);
  const msg = () => [{ method: 'GET', url: 'http://a/', headers: [['A', '1']], body: '' }];
  const first = await host.run('a', 'onRequest', msg());
  out.firstMs = Date.now() - t;
  out.script = JSON.parse(first.value.body);
  t = Date.now();
  for (let i = 0; i < 50; i++) await host.run('b', 'onRequest', msg());
  out.callMs = (Date.now() - t) / 50;
  out.big = await host.run('big', 'onRequest', msg()).catch((e) => e.message);
  out.line = await host.run('line', 'onRequest', msg()).catch((e) => e.message);
  await host.run('bad', 'onRequest', msg());
  out.bad = logs.find(([id]) => id === 'bad')?.[2];

  // ---------- loops ----------
  let last = Date.now();
  let worst = 0;
  const timer = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 10);
  for (const id of ['loop', 'async']) {
    const pid = boxes.at(-1).contents.getOSProcessId();
    t = Date.now();
    const error = await host.run(id, 'onRequest', msg()).catch((e) => e.message);
    const ms = Date.now() - t;
    const next = await host.run('b', 'onRequest', msg());
    for (let i = 0; i < 100 && alive(pid); i++) await tick(20);
    out[id] = { error, ms, pid, ended: !alive(pid), next: next.value.headers.length, backMs: Date.now() - t - ms };
  }
  clearInterval(timer);
  out.worstGap = worst;

  // ---------- without the prelude: is the process itself closed? ----------
  const box = boxes.at(-1).contents;
  const prefs = box.getLastWebPreferences?.() || {};
  out.prefs = [prefs.sandbox, prefs.contextIsolation, prefs.nodeIntegration, prefs.nodeIntegrationInWorker, prefs.preload];
  const tries = `
    const tell = (name, fn) => Promise.race([Promise.resolve().then(fn).then((r) => [name, 'got ' + r], (e) => [name, 'no']), new Promise((r) => setTimeout(r, 700, [name, 'silent']))]);
    const once = (x, ok, bad) => new Promise((r, n) => { x[ok] = () => r('open'); x[bad] = n; });
    const xhr = (u) => { const x = new XMLHttpRequest(); x.open('GET', u); x.send(); return once(x, 'onload', 'onerror'); };
    const common = [tell('node', () => { if (typeof require === 'undefined' && typeof process === 'undefined' && typeof module === 'undefined') throw 1; return 1; }),
      tell('fetch', () => fetch('http://${at}/f').then((r) => r.status)), tell('fetch no-cors', () => fetch('http://${at}/f', { mode: 'no-cors' }).then((r) => r.type)), tell('file', () => fetch('file:///etc/hosts').then((r) => r.text())),
      tell('xhr', () => xhr('http://${at}/x')), tell('xhr file', () => xhr('file:///etc/hosts')), tell('ws', () => once(new WebSocket('ws://${at}/w'), 'onopen', 'onerror')),
      tell('sse', () => once(new EventSource('http://${at}/s'), 'onopen', 'onerror')), tell('import', () => import('http://${at}/i')), tell('eval', () => (0, eval)('1'))];`;
  const page = `(async () => { ${tries}
    const img = new Image(); img.src = 'http://${at}/img';
    const frame = document.createElement('iframe'); frame.src = 'http://${at}/frame'; document.documentElement.append(frame);
    const link = document.createElement('link'); link.rel = 'preconnect'; link.href = 'http://${at}'; document.head.append(link);
    const tag = document.createElement('script'); tag.src = 'http://${at}/tag'; document.head.append(tag);
    const file = document.createElement('iframe'); file.src = 'file:///etc/hosts'; document.documentElement.append(file);
    const opened = window.open('http://${at}/open');
    try { navigator.sendBeacon('http://${at}/beacon', 'x'); } catch {}
    try { const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp.address().port}' }, { urls: ['turn:127.0.0.1:${udp.address().port}', 'turn:${at}?transport=tcp'], username: 'a', credential: 'b' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); } catch {}
    try { const f = document.createElement('form'); f.action = 'http://${at}/form'; document.documentElement.append(f); f.submit(); } catch {}
    try { location.href = 'http://${at}/go'; } catch {}
    const r = await Promise.all([...common, tell('smr', () => { if (typeof smr === 'undefined' && typeof ipcRenderer === 'undefined') throw 1; return 1; }), tell('storage', () => localStorage.length)]);
    return [...r, ['open', String(opened)]]; })()`;
  const worker = `new Promise((done) => { const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`(async () => { ${tries}
      common.push(tell('importScripts', () => { importScripts('http://${at}/is'); return 1; }));
      postMessage(await Promise.all(common)); })()`)}]))); w.onmessage = (e) => done(e.data); w.onerror = (e) => done([['error', e.message]]); })`;
  out.page = await box.executeJavaScript(page);
  out.worker = await box.executeJavaScript(worker);
  out.url = box.getURL().slice(0, 15);
  await tick(1000);
  out.seenInside = [...seen];

  // Without the page's policy too: the session alone has to hold
  seen.length = 0;
  const bare = createScriptWindow(() => {});
  await bare.ready;
  await bare.contents.loadURL('data:text/html,<p>no policy');
  out.bare = await bare.contents.executeJavaScript(page);
  out.bareWorker = await bare.contents.executeJavaScript(worker);
  await tick(1000);
  out.seenBare = [...seen];
  bare.kill();

  // The process goes away when no script is on
  const pid = boxes.at(-1).contents.getOSProcessId();
  host.close();
  for (let i = 0; i < 100 && alive(pid); i++) await tick(20);
  out.closed = !alive(pid);
  await tick(50);
  console.log(`RESULT ${JSON.stringify(out)}`);
}).catch((e) => console.log(`RESULT ${JSON.stringify({ failed: e.stack })}`)).finally(() => app.exit(0));
