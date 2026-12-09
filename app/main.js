// StopMyReq — Electron ana süreci.
const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { CertAuthority } = require('./ca');
const { InterceptProxy } = require('./proxy');
const { SystemProxy, freezeChrome, chromeNetworkPids } = require('./system');

const DEFAULTS = {
  port: 8899,
  systemProxy: true,   // macOS sistem proxy'sini bu uygulamaya çevir
  mitm: true,          // HTTPS içeriğini çöz (CA güvenilirse)
  chromeOnly: true,    // sadece Chrome trafiğini durdur/yakala, diğer uygulamalar dokunulmadan geçer
  freezeOnKill: true,  // kill switch'te Chrome ağ sürecini de dondur (SIGSTOP)
  capture: true,
  intercept: false,
  interceptResponses: false,
  kill: false,
  scope: '',
  exclude: '\\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css|js|mjs|map)(\\?|#|$)',
  historyLimit: 5000,
  killShortcut: 'CommandOrControl+Shift+9',
};
const PERSIST_SKIP = new Set(['kill', 'intercept']);

let win, tray, proxy, ca, sysProxy;
let S;
let settingsFile;
let quitting = false;
let frozenCount = 0;

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')), kill: false, intercept: false }; }
  catch { return { ...DEFAULTS }; }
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
  return {
    type: 'status', settings: { ...S }, caTrusted: proxy?.caTrusted, systemProxy: sysProxy?.enabled,
    listening: !!proxy?.port, queued: proxy?.queue.size || 0, connections: proxy?.clientSockets.size || 0, frozen: frozenCount,
    caPath: ca?.certPath,
  };
}

function refreshUi() {
  send(status());
  updateTray();
}

async function setSettings(patch) {
  const prev = { ...S };
  Object.assign(S, patch);
  saveSettings();

  if (S.kill !== prev.kill) {
    if (S.kill) {
      if (S.freezeOnKill) frozenCount = await freezeChrome(true);
      await proxy.applyKill();
    } else {
      await freezeChrome(false);
      frozenCount = 0;
    }
  }
  if (!S.intercept && prev.intercept) {
    for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'forward' });
  }
  if (S.systemProxy !== prev.systemProxy) {
    if (S.systemProxy) await sysProxy.enable(S.port);
    else await sysProxy.restore();
  }
  if (S.killShortcut !== prev.killShortcut) registerShortcut();
  refreshUi();
}

function registerShortcut() {
  globalShortcut.unregisterAll();
  if (!S.killShortcut) return;
  try {
    if (!globalShortcut.register(S.killShortcut, () => setSettings({ kill: !S.kill }))) {
      console.warn('Kısayol kaydedilemedi:', S.killShortcut);
    }
  } catch (e) { console.warn('Kısayol hatası:', e.message); }
}

// ---------- tepsi (menü çubuğu) ----------

function updateTray() {
  if (!tray) return;
  tray.setTitle(S.kill ? '⛔ STOP' : S.intercept ? `✋ ${proxy.queue.size || 'INT'}` : '● SMR');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: S.kill ? 'Serbest bırak (Kill switch kapat)' : 'KILL SWITCH — her şeyi durdur', accelerator: S.killShortcut, click: () => setSettings({ kill: !S.kill }) },
    { label: 'Intercept', type: 'checkbox', checked: S.intercept, click: () => setSettings({ intercept: !S.intercept }) },
    { label: 'Sistem proxy\'si', type: 'checkbox', checked: S.systemProxy, click: () => setSettings({ systemProxy: !S.systemProxy }) },
    { type: 'separator' },
    { label: 'Pencereyi göster', click: showWindow },
    { label: 'Çıkış', role: 'quit' },
  ]));
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else { win.show(); win.focus(); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 880, minWidth: 900, minHeight: 600, title: 'StopMyReq', backgroundColor: '#1e1f22',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('close', (e) => {
    if (!quitting && process.platform === 'darwin') { e.preventDefault(); win.hide(); }
  });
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
    case 'forward': return proxy.decide(msg.id, { action: 'forward', raw: msg.raw });
    case 'drop': return proxy.decide(msg.id, { action: 'drop' });
    case 'forwardAll': for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'forward' }); return;
    case 'dropAll': for (const id of [...proxy.queue.keys()]) proxy.decide(id, { action: 'drop' }); return;
    case 'detail': return proxy.detail(msg.id);
    case 'repeat': return proxy.repeat(msg.raw, msg.scheme, msg.follow);
    case 'clearHistory': return proxy.clearHistory();
    case 'trustCA':
      await ca.trust();
      proxy.caTrusted = await ca.isTrusted();
      refreshUi();
      return proxy.caTrusted;
    case 'revealCA': return shell.showItemInFolder(ca.certPath);
    case 'chromeInfo': return chromeNetworkPids();
    default: throw new Error(`Bilinmeyen komut: ${msg.cmd}`);
  }
}

// ---------- yaşam döngüsü ----------

async function cleanup() {
  try { await freezeChrome(false); } catch {}
  try { await sysProxy.restore(); } catch {}
  proxy?.stop();
}

app.whenReady().then(async () => {
  const dir = app.getPath('userData');
  settingsFile = path.join(dir, 'settings.json');
  S = loadSettings();
  if (process.env.SMR_NO_SYSPROXY) S.systemProxy = false; // test/geliştirme: sistem ayarlarına dokunma
  sysProxy = new SystemProxy(path.join(dir, 'saved-proxy.json'));
  sysProxy.ourPort = S.port;
  await sysProxy.recover();
  await freezeChrome(false); // önceki çalıştırmadan donmuş kalan olursa çöz

  ca = new CertAuthority(path.join(dir, 'ca'));
  proxy = new InterceptProxy({ ca, settings: S });
  proxy.caTrusted = await ca.isTrusted();
  for (const ev of ['queue-add', 'queue-remove', 'history', 'history-remove', 'history-clear']) {
    proxy.on(ev, (data) => send({ type: ev, data }));
  }
  proxy.on('status', refreshUi);

  try {
    await proxy.start(S.port);
  } catch (e) {
    dialog.showErrorBox('StopMyReq', `Proxy ${S.port} portunda açılamadı: ${e.message}`);
    app.exit(1);
    return;
  }
  if (S.systemProxy) {
    try { await sysProxy.enable(S.port); }
    catch (e) { dialog.showErrorBox('StopMyReq', `Sistem proxy'si ayarlanamadı:\n${e.message}`); }
  }

  ipcMain.handle('cmd', async (_e, msg) => handle(msg));
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('StopMyReq');
  registerShortcut();
  createWindow();
  updateTray();
  setInterval(() => send(status()), 2000);
  if (process.env.SMR_SNAPSHOT) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      fs.writeFileSync(process.env.SMR_SNAPSHOT, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, 1500));
  }
});

app.on('activate', showWindow);
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  cleanup().finally(() => app.exit(0));
});
app.on('will-quit', () => globalShortcut.unregisterAll());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { quitting = true; cleanup().finally(() => process.exit(0)); });
}
