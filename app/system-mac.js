// macOS integration: system proxy, which process a connection comes from, pausing the browser's network process.
const fs = require('fs');
const { execFile } = require('child_process');
const { IDS, canReconnect, browserForApp, outerApp, isSafari, isFirefoxNetwork, isWebKitNetwork, webKitServices } = require('./browsers');

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 10000 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout), stderr: String(stderr) }));
});

// ---------- system proxy ----------

async function activeServices() {
  const { stdout } = await run('networksetup', ['-listallnetworkservices']);
  return stdout.split('\n').slice(1).map((s) => s.trim()).filter((s) => s && !s.startsWith('*'));
}

async function getProxy(service, kind) {
  const { stdout, err } = await run('networksetup', [`-get${kind}`, service]);
  if (err) return null;
  const get = (k) => (stdout.match(new RegExp(`^${k}: (.*)$`, 'm')) || [])[1] || '';
  return { enabled: get('Enabled') === 'Yes', server: get('Server'), port: Number(get('Port')) || 0 };
}

class SystemProxy {
  constructor(stateFile) {
    this.stateFile = stateFile;
    this.enabled = false;
  }

  // If the last run crashed, put the saved settings back
  async recover() {
    if (fs.existsSync(this.stateFile)) await this.restore();
  }

  async enable(port) {
    const services = await activeServices();
    const saved = fs.existsSync(this.stateFile) ? JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) : {};
    for (const s of services) {
      if (!saved[s]) {
        saved[s] = { web: await getProxy(s, 'webproxy'), secure: await getProxy(s, 'securewebproxy') };
        if (!saved[s].web) { delete saved[s]; continue; }
      }
    }
    fs.writeFileSync(this.stateFile, JSON.stringify(saved));
    const errors = [];
    for (const s of Object.keys(saved)) {
      for (const kind of ['webproxy', 'securewebproxy']) {
        const r = await run('networksetup', [`-set${kind}`, s, '127.0.0.1', String(port)]);
        if (r.err || /error/i.test(r.stdout)) errors.push(`${s}: ${(r.stderr || r.stdout).trim()}`);
      }
    }
    if (errors.length) throw new Error(errors.join('\n'));
    this.enabled = true;
  }

  async restore() {
    if (!fs.existsSync(this.stateFile)) { this.enabled = false; return; }
    const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    for (const [s, st] of Object.entries(saved)) {
      for (const [kind, v] of [['webproxy', st.web], ['securewebproxy', st.secure]]) {
        if (v && v.enabled && v.server && !(v.server === '127.0.0.1' && this.ourPort === v.port)) {
          await run('networksetup', [`-set${kind}`, s, v.server, String(v.port)]);
        } else {
          await run('networksetup', [`-set${kind}state`, s, 'off']);
        }
      }
    }
    fs.rmSync(this.stateFile, { force: true });
    this.enabled = false;
  }
}

// ---------- Safari's network process ----------

// Own processes: [{ pid, stat, path }]
async function ownProcesses(exec) {
  const { stdout } = await exec('ps', ['-xo', 'pid=,stat=,comm=']);
  return [...stdout.matchAll(/^\s*(\d+)\s+(\S+)\s+(.*?)\s*$/gm)].map((m) => ({ pid: Number(m[1]), stat: m[2], path: m[3] }));
}

// The WebKit network processes that belong to Safari: { running, pids }. pids is null if that can't be told for sure.
// Other apps have processes with the same name, so there is no guessing here: pausing one would freeze that app.
async function safariNetwork(processes, exec) {
  const safaris = processes.filter((p) => isSafari(p.path));
  const pids = [];
  for (const { pid } of safaris) {
    const { err, stdout } = await exec('launchctl', ['print', `pid/${pid}`]);
    const list = err ? null : webKitServices(stdout, pid);
    if (!list) return { running: true, pids: null };
    pids.push(...list);
  }
  const real = new Set(processes.filter((p) => isWebKitNetwork(p.path)).map((p) => p.pid));
  const found = pids.filter((pid) => real.has(pid));
  // Safari runs, there are such processes, and launchd names none for it: maybe they are started in another way now
  const odd = safaris.length > 0 && !found.length && real.size > 0;
  return { running: safaris.length > 0, pids: odd ? null : found };
}

// ---------- client port -> process ----------

const procCache = new Map(); // pid -> { pid, name, browser }

async function describe(pid, path, exec) {
  const app = outerApp(path);
  if (app || !isWebKitNetwork(path)) return { pid, name: app || path.split('/').pop(), browser: browserForApp(app) };
  const { pids } = await safariNetwork(await ownProcesses(exec), exec);
  if (pids?.includes(pid)) return { pid, name: 'Safari', browser: 'safari' };
  // Another app, or not known. Neither may count as Safari.
  return { pid, name: path.split('/').pop(), browser: null, unsure: !pids };
}

async function processForPort(clientPort, { exec = run, cache = procCache } = {}) {
  // Client side of the connection: the socket whose source port is clientPort (not our own process)
  const { stdout } = await exec('lsof', ['-nP', '-a', `-iTCP:${clientPort}`, '-sTCP:ESTABLISHED', '-Fpn']);
  let pid = null;
  let cur = null;
  for (const line of stdout.split('\n')) {
    if (line[0] === 'p') cur = Number(line.slice(1));
    else if (line[0] === 'n' && cur !== process.pid && line.includes(`:${clientPort}->`)) { pid = cur; break; }
  }
  if (!pid) return null;
  let info = cache.get(pid);
  if (!info) {
    const r = await exec('ps', ['-o', 'comm=', '-p', String(pid)]);
    info = await describe(pid, r.stdout.trim(), exec);
    if (info.unsure) return info; // ask again next time
    cache.set(pid, info);
    if (cache.size > 500) cache.delete(cache.keys().next().value);
  }
  return info;
}

// ---------- pausing the browser's network process ----------

// Processes to pause for the given browsers (all known browsers by default), and what is running:
// { pids: [{ pid, browser, stopped }], running: [ids], unsure: [ids] }. unsure: running, but its process can't be told apart.
async function inspect(ids = IDS, { exec = run } = {}) {
  const { stdout } = await exec('ps', ['-axo', 'pid=,stat=,command=']);
  const pids = [];
  const commands = new Map();
  for (const line of stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[3];
    commands.set(Number(m[1]), cmd);
    if (!cmd.includes('network.mojom.NetworkService')) continue;
    const browser = browserForApp(outerApp(cmd));
    if (browser && ids.includes(browser)) pids.push({ pid: Number(m[1]), browser, stopped: m[2].includes('T') });
  }
  const running = new Set(pids.map((p) => p.browser));
  const unsure = [];
  if (ids.includes('firefox') || ids.includes('safari')) {
    const own = await ownProcesses(exec);
    const add = (p, browser) => { pids.push({ pid: p.pid, browser, stopped: p.stat.includes('T') }); running.add(browser); };
    if (ids.includes('firefox')) for (const p of own) if (isFirefoxNetwork(p.path, commands.get(p.pid) || '')) add(p, 'firefox');
    if (ids.includes('safari')) {
      const safari = await safariNetwork(own, exec);
      if (safari.running) running.add('safari');
      if (!safari.pids) unsure.push('safari');
      else for (const p of own) if (safari.pids.includes(p.pid)) add(p, 'safari');
    }
  }
  return { pids, running: [...running], unsure };
}

const networkPids = async (ids, deps) => (await inspect(ids, deps)).pids;

const paused = new Set(); // Safari's processes this run has paused. Safari may be gone or unclear when they are resumed.

// freeze: pause the selected browsers. Resume always covers every known browser.
async function freezeBrowsers(freeze, ids = IDS, { exec = run, kill = (pid, sig) => process.kill(pid, sig) } = {}) {
  const pids = await networkPids(freeze ? ids : IDS, { exec });
  const signal = (pid) => { try { kill(pid, freeze ? 'SIGSTOP' : 'SIGCONT'); } catch { /* process is gone */ } };
  for (const p of pids) {
    signal(p.pid);
    if (freeze && p.browser === 'safari') paused.add(p.pid);
    else paused.delete(p.pid);
  }
  if (!freeze && paused.size) {
    for (const p of await ownProcesses(exec)) if (paused.has(p.pid) && isWebKitNetwork(p.path) && p.stat.includes('T')) signal(p.pid);
    paused.clear();
  }
  return pids.length;
}

// ---------- reconnecting ----------

const LOOPBACK = /^(127\.|\[::1\]|\[::ffff:127\.)/;

// Open TCP connections of these processes that leave this Mac: [{ pid, key }]. Those to the proxy are local.
async function openConnections(pids, { exec = run } = {}) {
  if (!pids.length) return [];
  const { stdout } = await exec('lsof', ['-nP', '-a', '-p', pids.join(','), '-iTCP', '-sTCP:ESTABLISHED', '-Fpn']);
  const out = [];
  let pid = null;
  for (const line of stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    const remote = line[0] === 'n' && line.split('->')[1];
    if (remote && !LOOPBACK.test(remote) && pids.includes(pid)) out.push({ pid, key: `${pid} ${line.slice(1)}` });
  }
  return out;
}

// Ends the network process of the given Chromium browsers. Each one is looked up again right before its signal,
// and must still be that browser's network process and not be paused. allowed() can stop it up to the last moment.
async function endNetwork(ids, { exec = run, kill = (pid, sig) => process.kill(pid, sig), allowed = () => true } = {}) {
  const ended = [];
  let paused = 0;
  for (const { pid, browser } of await networkPids(ids.filter(canReconnect), { exec })) {
    const { stdout } = await exec('ps', ['-o', 'stat=,command=', '-p', String(pid)]);
    const [, stat, cmd] = stdout.match(/^\s*(\S+)\s+(.*?)\s*$/) || [];
    if (!cmd || !/ --type=utility /.test(cmd) || !/ --utility-sub-type=network\.mojom\.NetworkService( |$)/.test(cmd)) continue;
    if (browserForApp(outerApp(cmd)) !== browser) continue;
    if (stat.includes('T')) { paused++; continue; }
    if (!allowed()) break;
    try { kill(pid, 'SIGTERM'); ended.push({ pid, browser }); } catch { /* process is gone */ }
  }
  return { ended, paused };
}

module.exports = { SystemProxy, processForPort, inspect, networkPids, freezeBrowsers, openConnections, endNetwork };
