// StopMyReq: Electron main process.
const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, nativeImage, nativeTheme, shell, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { CertAuthority } = require('./ca');
const { InterceptProxy } = require('./proxy');
const system = require('./system');
const { BROWSERS, IDS, canReconnect } = require('./browsers');
const { Reconnect } = require('./reconnect');
const { toCurl } = require('./export');
const { parseRawRequest } = require('./raw');
const { McpServer, newToken } = require('./mcp');
const { Tools } = require('./tools');
const { migrateScope, cleanRules } = require('./scope');
const { cleanRules: cleanReplaceRules } = require('./rules');
const { trafficCommands } = require('./traffic');
const { cleanScripts } = require('./scripts');
const { createScriptWindow } = require('./script-window');

const isMac = process.platform === 'darwin';

const { SystemProxy, freezeBrowsers: pauseBrowsers, inspect } = system;

// Testing: leave OS settings and other processes alone
const HANDS_OFF = !!process.env.SMR_NO_SYSPROXY;
const freezeBrowsers = HANDS_OFF ? async () => 0 : pauseBrowsers;

// A second copy would undo the first one's proxy settings, so only allow one
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

const DEFAULTS = {
  port: 8899,
  systemProxy: true,   // point the OS proxy settings at this app
  mitm: true,          // decrypt HTTPS (if the CA is trusted)
  chromeOnly: true,    // only stop/capture the browsers below, other apps pass through untouched
  browsers: ['chrome', 'chromium'],
  freezeOnKill: true,  // also pause the browser's network process on kill
  reconnectOnStart: false, // see reconnect.js
  capture: true,
  intercept: false,
  interceptResponses: false,
  interceptMessages: false, // WebSocket messages
  kill: false,
  scope: '',           // extra intercept filter (regex)
  scopeRules: [],      // target scope, see scope.js
  interceptInScope: false,
  captureInScope: false,
  replaceRules: [],    // match and replace, see rules.js
  scripts: [],         // see scripts.js
  exclude: '\\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css|js|mjs|map)(\\?|#|$)',
  historyLimit: 5000,
  killShortcut: 'CommandOrControl+Shift+9',
  mcp: false,          // MCP server for AI tools (Claude Code etc.)
  mcpPort: 8898,
  mcpWrite: true,      // let the AI change things, not only read
  passiveChecks: true, // look for common problems in recorded responses
};
const PERSIST_SKIP = new Set(['kill', 'intercept']);

const ICON = path.join(__dirname, 'assets', 'icon.png');

let win, tray, proxy, ca, sysProxy, mcp, traffic, tools, reconnect;
let mcpTokenFile;
let S;
let settingsFile;
let quitting = false;
let frozenCount = 0;

function loadSettings() {
  let s;
  try { s = { ...DEFAULTS, ...migrateScope(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))), kill: false, intercept: false }; }
  catch { s = { ...DEFAULTS }; }
  s.browsers = Array.isArray(s.browsers) ? s.browsers.filter((b) => IDS.includes(b)) : DEFAULTS.browsers;
  s.scopeRules = cleanRules(s.scopeRules);
  s.replaceRules = cleanReplaceRules(s.replaceRules);
  s.scripts = cleanScripts(s.scripts);
  return s;
}

function saveSettings() {
  const out = {};
  for (const [k, v] of Object.entries(S)) if (!PERSIST_SKIP.has(k)) out[k] = v;
  fs.writeFileSync(settingsFile, JSON.stringify(out, null, 2));
}

function send(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('evt', msg);
}

function status() {
  const { scripts, ...settings } = S; // the window asks for scripts itself, and MCP does not get them
  return {
    type: 'status', settings, caTrusted: proxy?.caTrusted, systemProxy: sysProxy?.enabled,
    port: proxy?.port || S.port, listening: !!proxy?.port, queued: proxy?.queue.size || 0, connections: proxy?.clientSockets.size || 0, frozen: frozenCount,
    direct: reconnect?.status(),
    caPath: ca?.certPath,
    mcp: { running: !!mcp?.running, port: mcp?.port || S.mcpPort, error: mcp?.error || '' },
  };
}

function refreshUi() {
  send(status());
  updateTray();
}

// Changes run one at a time, so a fast double press can't leave the browser paused.
// patch can be a function of the current settings (for toggles).
let settingsChain = Promise.resolve();
function setSettings(patch) {
  const run = settingsChain.then(() => applySettings(typeof patch === 'function' ? patch(S) : patch));
  settingsChain = run.catch(() => {});
  return run;
}

async function applySettings(patch) {
  const prev = { ...S };
  Object.assign(S, patch);
  saveSettings();

  if (S.kill !== prev.kill) {
    if (S.kill) {
      tools.stopAll('The kill switch is on');
      // Close sockets first, pausing the network process can take a moment on Windows
      await proxy.applyKill();
      const replacing = reconnect.busy;
      if (S.freezeOnKill) frozenCount = await freezeBrowsers(true, S.browsers);
      if (S.freezeOnKill && replacing) { // a network process was just being replaced: pause the new one too
        await replacing.catch(() => {});
        frozenCount = await freezeBrowsers(true, S.browsers);
      }
    } else {
      await freezeBrowsers(false);
      frozenCount = 0;
    }
  } else if (S.kill && String(S.browsers) !== String(prev.browsers)) {
    // Browser list changed while stopped: stop the new ones too
    await proxy.applyKill();
    if (S.freezeOnKill) frozenCount = await freezeBrowsers(true, S.browsers);
  }
  if (!S.intercept && prev.intercept) {
    for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'forward' });
  }
  if (!S.interceptMessages && prev.interceptMessages) {
    for (const it of [...proxy.queue.values()]) if (it.stage === 'message') proxy.decide(it.id, { action: 'forward' });
  }
  if (S.systemProxy !== prev.systemProxy) {
    if (S.systemProxy) await sysProxy.enable(proxy.port);
    else await sysProxy.restore();
  }
  if (S.systemProxy !== prev.systemProxy || String(S.browsers) !== String(prev.browsers)) reconnect.watch().catch(() => {});
  if (S.scopeRules !== prev.scopeRules) proxy.refreshHistory();
  if (S.killShortcut !== prev.killShortcut) registerShortcut();
  if (S.mcp !== prev.mcp || S.mcpPort !== prev.mcpPort) await restartMcp();
  refreshUi();
}

function registerShortcut() {
  globalShortcut.unregisterAll();
  if (!S.killShortcut) return;
  try {
    if (!globalShortcut.register(S.killShortcut, () => setSettings((cur) => ({ kill: !cur.kill })))) {
      console.warn('Could not register shortcut:', S.killShortcut);
    }
  } catch (e) { console.warn('Shortcut error:', e.message); }
}

// ---------- MCP ----------

function mcpToken() {
  try {
    const t = fs.readFileSync(mcpTokenFile, 'utf8').trim();
    if (t) return t;
  } catch {}
  return resetMcpToken();
}

function resetMcpToken() {
  const t = newToken();
  fs.writeFileSync(mcpTokenFile, t, { mode: 0o600 });
  if (mcp) mcp.token = t;
  return t;
}

async function restartMcp() {
  mcp.stop();
  mcp.error = '';
  if (S.mcp) await mcp.start(S.mcpPort, mcpToken());
}

function mcpInfo() {
  const url = `http://127.0.0.1:${mcp.port || S.mcpPort}/mcp`;
  const token = mcpToken();
  return {
    url, token,
    command: `claude mcp add --transport http --scope user stopmyreq ${url} --header "Authorization: Bearer ${token}"`,
    json: JSON.stringify({ mcpServers: { stopmyreq: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
  };
}

// ---------- tray / menu bar ----------

function updateTray() {
  if (!tray) return;
  if (isMac) tray.setTitle(S.kill ? '⛔ STOP' : S.intercept ? `✋ ${proxy.queue.size || 'INT'}` : '● SMR');
  tray.setToolTip(S.kill ? 'StopMyReq: stopped' : S.intercept ? `StopMyReq: intercepting (${proxy.queue.size})` : 'StopMyReq');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: S.kill ? 'Release (turn off kill switch)' : 'Kill switch: stop everything', accelerator: S.killShortcut, click: () => setSettings((cur) => ({ kill: !cur.kill })) },
    { label: 'Intercept', type: 'checkbox', checked: S.intercept, click: () => setSettings((cur) => ({ intercept: !cur.intercept })) },
    { label: 'System proxy', type: 'checkbox', checked: S.systemProxy, click: () => setSettings((cur) => ({ systemProxy: !cur.systemProxy })) },
    { type: 'separator' },
    { label: 'Show window', click: showWindow },
    { label: 'Quit', role: 'quit' },
  ]));
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 1000, minHeight: 620, title: 'StopMyReq', backgroundColor: '#141518',
    icon: isMac ? undefined : ICON,
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 14 } } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  if (!isMac) win.removeMenu();
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('close', (e) => {
    if (!quitting && isMac) { e.preventDefault(); win.hide(); }
  });
}

// Save dialog for the tool screens. Returns the path, or null if cancelled.
async function saveFile({ title, name, ext, text }) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title, defaultPath: `${name}-${stamp}.${ext}`, filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (canceled || !filePath) return null;
  fs.writeFileSync(filePath, text, { mode: 0o600 });
  return filePath;
}

// Open dialog for a text file: { name, text }, or null if cancelled
async function openFile({ title, max }) {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, { title, properties: ['openFile'] });
  if (canceled || !filePaths[0]) return null;
  if (fs.statSync(filePaths[0]).size > max) throw new Error(`The file is larger than ${Math.round(max / 1048576)} MB`);
  return { name: path.basename(filePaths[0]), text: fs.readFileSync(filePaths[0], 'utf8') };
}

// ---------- IPC ----------

async function handle(msg) {
  switch (msg.cmd) {
    case 'snapshot':
      return {
        status: status(),
        queue: [...proxy.queue.values()].map((i) => proxy.queueSummary(i)),
        history: [...proxy.history.values()].map((e) => proxy.histSummary(e)),
      };
    case 'set': return setSettings(msg.patch);
    case 'toggle':
      if (!['kill', 'intercept', 'capture'].includes(msg.key)) throw new Error(`Can't toggle ${msg.key}`);
      return setSettings((cur) => ({ [msg.key]: !cur[msg.key] }));
    case 'forward': return proxy.decide(msg.id, { action: 'forward', raw: msg.raw });
    case 'drop': return proxy.decide(msg.id, { action: 'drop' });
    case 'forwardAll': for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'forward' }); return;
    case 'dropAll': for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'drop' }); return;
    case 'detail': return proxy.detail(msg.id);
    case 'clearHistory': return proxy.clearHistory();
    case 'copy': clipboard.writeText(String(msg.text ?? '')); return true;
    case 'mcpInfo': return mcpInfo();
    case 'mcpNewToken': resetMcpToken(); return mcpInfo();
    case 'curl': return proxy.curl(msg.id);
    case 'curlRaw': {
      const p = parseRawRequest(msg.raw, msg.scheme);
      return toCurl({ ...p, body: p.body });
    }
    case 'exportHar': {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: 'Export HAR', defaultPath: `stopmyreq-${stamp}.har`, filters: [{ name: 'HAR', extensions: ['har'] }],
      });
      if (canceled || !filePath) return null;
      const har = proxy.har(msg.ids, app.getVersion());
      fs.writeFileSync(filePath, JSON.stringify(har, null, 2));
      return { path: filePath, count: har.log.entries.length };
    }
    case 'trustCA':
      await ca.trust();
      proxy.caTrusted = await ca.isTrusted();
      refreshUi();
      return proxy.caTrusted;
    case 'revealCA': return shell.showItemInFolder(ca.certPath);
    case 'reconnect': return reconnect.run(); // only from the window, there is no MCP tool for it
    case 'browsers': {
      const { running, unsure } = await inspect();
      return BROWSERS.filter((b) => isMac || !b.macOnly).map((b) => ({ id: b.id, name: b.name, running: running.includes(b.id), unsure: unsure.includes(b.id), supported: isMac || b.win.length > 0, reconnect: canReconnect(b.id) }));
    }
    default:
      if (Object.hasOwn(traffic, msg.cmd)) return traffic[msg.cmd](msg);
      if (tools.has(msg.cmd)) return tools.handle(msg);
      throw new Error(`Unknown command: ${msg.cmd}`);
  }
}

// ---------- lifecycle ----------

async function cleanup() {
  await settingsChain; // let a pending pause finish before resuming
  try { await freezeBrowsers(false); } catch {}
  try { await sysProxy.restore(); } catch {}
  proxy?.stop();
  mcp?.stop();
  try { tools?.close(); } catch {}
}

app.on('second-instance', () => showWindow());

app.whenReady().then(async () => {
  if (!gotLock) return;
  const dir = app.getPath('userData');
  settingsFile = path.join(dir, 'settings.json');
  S = loadSettings();
  if (HANDS_OFF) S.systemProxy = false;
  sysProxy = new SystemProxy(path.join(dir, 'saved-proxy.json'));
  sysProxy.ourPort = S.port;
  await sysProxy.recover();
  await freezeBrowsers(false); // in case the last run left a browser paused

  ca = new CertAuthority(path.join(dir, 'ca'));
  proxy = new InterceptProxy({ ca, settings: S });
  proxy.caTrusted = await ca.isTrusted();
  for (const ev of ['queue-add', 'queue-remove', 'history', 'history-remove', 'history-clear', 'messages']) {
    proxy.on(ev, (data) => send({ type: ev, data }));
  }
  proxy.on('status', refreshUi);
  tools = new Tools({ dir, proxy, settings: S, version: app.getVersion(), send, saveFile, openFile, setSettings, createRunner: createScriptWindow });
  traffic = trafficCommands({
    proxy, settings: () => S, setSettings, version: app.getVersion(),
    pickSave: async (o) => { const r = await dialog.showSaveDialog(win, o); return r.canceled ? '' : r.filePath; },
    pickOpen: async (o) => { const r = await dialog.showOpenDialog(win, { ...o, properties: ['openFile'] }); return r.canceled ? '' : r.filePaths[0]; },
    sections: tools.sections, // features that keep data in this process and want it in project files
    beforeOpen: () => tools.projectOpening(),
  });

  reconnect = new Reconnect({
    system, settings: () => S, proxyOn: () => !!sysProxy.enabled, frozen: () => frozenCount, handsOff: HANDS_OFF, onChange: refreshUi,
  });

  try {
    await proxy.start(S.port);
  } catch (e) {
    dialog.showErrorBox('StopMyReq', `Could not start the proxy on port ${S.port}: ${e.message}`);
    app.exit(1);
    return;
  }
  mcpTokenFile = path.join(dir, 'mcp-token');
  mcp = new McpServer({
    proxy, status, tools, version: app.getVersion(),
    setSettings: (patch) => setSettings(patch),
    allowWrite: () => !!S.mcpWrite,
  });
  if (S.mcp) await mcp.start(S.mcpPort, mcpToken());

  if (S.systemProxy) {
    try { await sysProxy.enable(S.port); }
    catch (e) { dialog.showErrorBox('StopMyReq', `Could not set the system proxy:\n${e.message}`); }
  }

  ipcMain.handle('cmd', async (_e, msg) => handle(msg));
  nativeTheme.themeSource = 'dark';
  tray = new Tray(isMac ? nativeImage.createEmpty() : nativeImage.createFromPath(ICON));
  tray.setToolTip('StopMyReq');
  if (!isMac) tray.on('click', showWindow);
  registerShortcut();
  createWindow();
  updateTray();
  setInterval(() => send(status()), 2000);
  setInterval(() => reconnect.check().catch(() => {}), 15000);
  reconnect.watch()
    .then(() => { if (S.reconnectOnStart && reconnect.old.size) return reconnect.run(); })
    .catch((e) => console.warn('Reconnect:', e.message));
  if (process.env.SMR_SNAPSHOT) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      fs.writeFileSync(process.env.SMR_SNAPSHOT, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, 1500));
  }
});

app.on('activate', () => { if (gotLock && proxy) showWindow(); });
app.on('before-quit', (e) => {
  if (quitting || !gotLock) return;
  e.preventDefault();
  quitting = true;
  cleanup().finally(() => app.exit(0));
});
app.on('will-quit', () => globalShortcut.unregisterAll());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { if (!gotLock) process.exit(0); quitting = true; cleanup().finally(() => process.exit(0)); });
}
