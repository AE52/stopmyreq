// macOS integration: system proxy, which process a connection comes from, pausing Chrome's network process.
const fs = require('fs');
const { execFile } = require('child_process');
const { IDS, browserForApp, outerApp } = require('./browsers');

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

// ---------- client port -> process ----------

const procCache = new Map(); // pid -> { name, isChrome }

async function processForPort(clientPort) {
  // Client side of the connection: the socket whose source port is clientPort (not our own process)
  const { stdout } = await run('lsof', ['-nP', '-a', `-iTCP:${clientPort}`, '-sTCP:ESTABLISHED', '-Fpn']);
  let pid = null;
  let cur = null;
  for (const line of stdout.split('\n')) {
    if (line[0] === 'p') cur = Number(line.slice(1));
    else if (line[0] === 'n' && cur !== process.pid && line.includes(`:${clientPort}->`)) { pid = cur; break; }
  }
  if (!pid) return null;
  let info = procCache.get(pid);
  if (!info) {
    const r = await run('ps', ['-o', 'comm=', '-p', String(pid)]);
    const full = r.stdout.trim();
    const app = outerApp(full);
    info = { pid, name: app || full.split('/').pop(), browser: browserForApp(app) };
    procCache.set(pid, info);
    if (procCache.size > 500) procCache.delete(procCache.keys().next().value);
  }
  return info;
}

// ---------- pausing the browser's network process ----------

// Network service processes of the given browsers (all known browsers by default)
async function networkPids(ids = IDS) {
  const { stdout } = await run('ps', ['-axo', 'pid=,stat=,command=']);
  const out = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[3];
    if (!cmd.includes('network.mojom.NetworkService')) continue;
    const browser = browserForApp(outerApp(cmd));
    if (browser && ids.includes(browser)) out.push({ pid: Number(m[1]), browser, stopped: m[2].includes('T') });
  }
  return out;
}

// freeze: pause the selected browsers. Resume always covers every known browser.
async function freezeBrowsers(freeze, ids = IDS) {
  const pids = await networkPids(freeze ? ids : IDS);
  for (const p of pids) {
    try { process.kill(p.pid, freeze ? 'SIGSTOP' : 'SIGCONT'); } catch { /* process is gone */ }
  }
  return pids.length;
}

module.exports = { SystemProxy, processForPort, networkPids, freezeBrowsers };
