// Windows integration: system proxy (registry), which process a connection comes from,
// pausing the browser's network process.
const fs = require('fs');
const { execFile } = require('child_process');
const { BROWSERS, IDS, canReconnect, browserForExe } = require('./browsers');

const run = (cmd, args, timeout = 15000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    (err, stdout, stderr) => resolve({ err, stdout: String(stdout), stderr: String(stderr) }));
});
const ps = (script) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]);
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---------- system proxy ----------

const KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const FIELDS = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL'];

// Let running apps know the settings changed (Chrome also watches the registry)
const REFRESH = `
Add-Type -Namespace SMR -Name Inet -MemberDefinition '[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);' | Out-Null
[SMR.Inet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
[SMR.Inet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null`;

async function readSettings() {
  const { stdout, err } = await ps(`$p = Get-ItemProperty -Path ${q(KEY)}
[pscustomobject]@{ ${FIELDS.map((f) => `${f} = $p.${f}`).join('; ')} } | ConvertTo-Json -Compress`);
  if (err) throw new Error(`Could not read proxy settings: ${err.message}`);
  return JSON.parse(stdout);
}

function writeScript(values) {
  const lines = [];
  for (const f of FIELDS) {
    const v = values[f];
    if (v == null || v === '') lines.push(`Remove-ItemProperty -Path ${q(KEY)} -Name ${f} -ErrorAction SilentlyContinue`);
    else if (f === 'ProxyEnable') lines.push(`Set-ItemProperty -Path ${q(KEY)} -Name ProxyEnable -Value ${Number(v) ? 1 : 0} -Type DWord`);
    else lines.push(`Set-ItemProperty -Path ${q(KEY)} -Name ${f} -Value ${q(v)}`);
  }
  return lines.join('\n') + REFRESH;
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
    if (!fs.existsSync(this.stateFile)) fs.writeFileSync(this.stateFile, JSON.stringify(await readSettings()));
    const r = await ps(writeScript({ ProxyEnable: 1, ProxyServer: `127.0.0.1:${port}`, ProxyOverride: '<local>', AutoConfigURL: null }));
    if (r.err) throw new Error((r.stderr || r.err.message).trim());
    this.enabled = true;
  }

  async restore() {
    if (!fs.existsSync(this.stateFile)) { this.enabled = false; return; }
    const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    if (saved.ProxyServer === `127.0.0.1:${this.ourPort}`) { saved.ProxyEnable = 0; saved.ProxyServer = null; }
    await ps(writeScript(saved));
    fs.rmSync(this.stateFile, { force: true });
    this.enabled = false;
  }
}

// ---------- client port -> process ----------

const procCache = new Map(); // pid -> { pid, name, browser }
let pending = new Map();     // port -> [resolve]
let timer = null;

// Looks up many ports with a single netstat call
async function flush() {
  timer = null;
  const batch = pending;
  pending = new Map();
  const { stdout } = await run('netstat', ['-ano', '-p', 'tcp']);
  const pids = new Map();
  for (const line of stdout.split('\n')) {
    // The state column is localized on non-English Windows, so don't match on it
    const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+:\d+\s+\S+\s+(\d+)$/i);
    const pid = m && Number(m[2]);
    if (m && pid > 0 && pid !== process.pid && batch.has(Number(m[1]))) pids.set(Number(m[1]), pid);
  }
  const unknown = [...new Set(pids.values())].filter((p) => !procCache.has(p));
  if (unknown.length) {
    const r = await run('tasklist', ['/FO', 'CSV', '/NH']);
    for (const line of r.stdout.split('\n')) {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      if (!m) continue;
      const pid = Number(m[2]);
      if (!unknown.includes(pid)) continue;
      const name = m[1].replace(/\.exe$/i, '');
      procCache.set(pid, { pid, name, browser: browserForExe(name) });
    }
    while (procCache.size > 500) procCache.delete(procCache.keys().next().value);
  }
  for (const [port, waiters] of batch) {
    const info = procCache.get(pids.get(port)) || null;
    for (const w of waiters) w(info);
  }
}

function processForPort(clientPort) {
  return new Promise((resolve) => {
    if (!pending.has(clientPort)) pending.set(clientPort, []);
    pending.get(clientPort).push(resolve);
    if (!timer) timer = setTimeout(() => flush().catch(() => {
      for (const ws of pending.values()) for (const w of ws) w(null);
      pending = new Map();
    }), 25);
  });
}

// ---------- pausing the browser's network process ----------

const NT = `Add-Type -Namespace SMR -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);' | Out-Null`;

// Chromium has a network service process. Firefox uses its main process, and the "socket" child for WebRTC.
const CHROMIUM_NET = "$_.CommandLine -like '*network.mojom.NetworkService*'";
const FIREFOX_NET = "($_.Name -eq 'firefox.exe' -and $_.CommandLine -and ($_.CommandLine -notlike '*-contentproc*' -or $_.CommandLine -match ' socket\\s*$'))";

// Sets $procs to the network processes of the given browsers
function findScript(ids) {
  const exes = BROWSERS.filter((b) => ids.includes(b.id)).flatMap((b) => b.win.map((n) => `Name='${n}.exe'`));
  const test = ids.includes('firefox') ? `${CHROMIUM_NET} -or ${FIREFOX_NET}` : CHROMIUM_NET;
  return `$procs = @(Get-CimInstance Win32_Process -Filter "${exes.join(' OR ') || "Name=''"}" | Where-Object { ${test} })`;
}

// Network processes of the given browsers (all known browsers by default)
async function networkPids(ids = IDS) {
  const { stdout } = await ps(`${findScript(ids)}
$procs | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`);
  const out = [];
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m) out.push({ pid: Number(m[1]), browser: browserForExe(m[2]), stopped: false });
  }
  return out;
}

async function inspect(ids = IDS) {
  const pids = await networkPids(ids);
  return { pids, running: [...new Set(pids.map((p) => p.browser))], unsure: [] };
}

// freeze: pause the selected browsers. Resume always covers every known browser.
async function freezeBrowsers(freeze, ids = IDS) {
  // Suspend counts stack on Windows, so resume a few times to be sure
  const action = freeze ? '[SMR.Nt]::NtSuspendProcess($p.Handle) | Out-Null' : '1..5 | ForEach-Object { [SMR.Nt]::NtResumeProcess($p.Handle) | Out-Null }';
  const { stdout } = await ps(`${NT}
${findScript(freeze ? ids : IDS)}
foreach ($c in $procs) { try { $p = [Diagnostics.Process]::GetProcessById($c.ProcessId); ${action} } catch {} }
$procs.Count`);
  return Number(stdout.trim()) || 0;
}

// ---------- reconnecting ----------

const LOOPBACK = /^(127\.|\[::1\]|\[::ffff:127\.)/;

// TCP connections of these processes that leave this PC, from "netstat -ano": [{ pid, key }]. Those to the proxy are local.
function parseConnections(text, pids) {
  const out = [];
  for (const line of text.split('\n')) {
    // Listening sockets have remote port 0. The state is localized, see flush.
    const m = line.trim().match(/^TCP\s+(\S+)\s+(\S+):(\d+)\s+\S+\s+(\d+)$/i);
    if (m && m[3] !== '0' && pids.includes(Number(m[4])) && !LOOPBACK.test(m[2])) out.push({ pid: Number(m[4]), key: `${m[4]} ${m[1]}->${m[2]}:${m[3]}` });
  }
  return out;
}

async function openConnections(pids, { exec = run } = {}) {
  if (!pids.length) return [];
  const parts = await Promise.all(['tcp', 'tcpv6'].map((p) => exec('netstat', ['-ano', '-p', p])));
  return parseConnections(parts.map((r) => r.stdout).join('\n'), pids);
}

// Ends one process if it still is a network process of that browser and not suspended. Prints "ended" or "paused".
// The open handle keeps Windows from giving the id to another process between the check and the end.
function endScript(pid, browser) {
  const names = BROWSERS.filter((b) => b.id === browser && canReconnect(b.id)).flatMap((b) => b.win.map((n) => q(`${n}.exe`)));
  return `$p = [Diagnostics.Process]::GetProcessById(${Number(pid)}); $null = $p.Handle
$c = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"
if ($c -and @(${names.join(', ')}) -contains $c.Name -and $c.CommandLine -like '* --type=utility *' -and $c.CommandLine -like '* --utility-sub-type=network.mojom.NetworkService*') {
  if (@($p.Threads | Where-Object { $_.WaitReason -ne 'Suspended' }).Count) { $p.Kill(); 'ended' } else { 'paused' }
}`;
}

// Ends the network process of the given Chromium browsers. allowed() is asked right before each one.
async function endNetwork(ids, { find = networkPids, script = ps, allowed = () => true } = {}) {
  const ended = [];
  let paused = 0;
  for (const { pid, browser } of await find(ids.filter(canReconnect))) {
    if (!allowed()) break;
    const said = (await script(endScript(pid, browser))).stdout.trim();
    if (said === 'ended') ended.push({ pid, browser });
    else if (said === 'paused') paused++;
  }
  return { ended, paused };
}

module.exports = { SystemProxy, processForPort, inspect, networkPids, freezeBrowsers, findScript, parseConnections, openConnections, endScript, endNetwork };
