// Browsers StopMyReq knows how to spot.
// mac: app bundle names (a name also matches "<name> Beta", "<name> Canary" etc.)
// win: exe names without .exe (Chromium builds on Windows also use chrome.exe)
// Chromium has a network process of its own. Only Chrome is tested, the others use the same process layout.
// layout: 'firefox' does its networking in the main process, 'safari' in a WebKit process that launchd starts (see safariServices).
const BROWSERS = [
  { id: 'chrome', name: 'Google Chrome', mac: ['Google Chrome'], win: ['chrome'] },
  { id: 'edge', name: 'Microsoft Edge', mac: ['Microsoft Edge'], win: ['msedge'] },
  { id: 'brave', name: 'Brave', mac: ['Brave Browser'], win: ['brave'] },
  { id: 'arc', name: 'Arc', mac: ['Arc'], win: ['arc'] },
  { id: 'vivaldi', name: 'Vivaldi', mac: ['Vivaldi'], win: ['vivaldi'] },
  { id: 'opera', name: 'Opera', mac: ['Opera'], win: ['opera'] },
  { id: 'chromium', name: 'Chromium', mac: ['Chromium'], win: [] },
  { id: 'firefox', name: 'Firefox', mac: ['Firefox'], win: ['firefox'], layout: 'firefox' },
  { id: 'safari', name: 'Safari', mac: ['Safari'], win: [], layout: 'safari', macOnly: true },
];
const IDS = BROWSERS.map((b) => b.id);

// Only Chromium starts its network process again without harm. Firefox has none, and Safari's loses its cookies and page storage.
const canReconnect = (id) => BROWSERS.some((b) => b.id === id && !b.layout);

function browserForApp(appName) {
  if (!appName) return null;
  for (const b of BROWSERS) {
    if (b.mac.some((n) => appName === n || appName.startsWith(`${n} `))) return b.id;
  }
  return null;
}

function browserForExe(exe) {
  const name = String(exe || '').replace(/\.exe$/i, '').toLowerCase();
  return BROWSERS.find((b) => b.win.includes(name))?.id || null;
}

// Outermost .app bundle in a macOS path: "/Applications/Google Chrome.app/Contents/..." -> "Google Chrome"
function outerApp(path) {
  return (String(path).match(/([^/]+)\.app\//) || [])[1] || null;
}

// ---------- Firefox and Safari on macOS ----------

const WEBKIT_NETWORK = 'com.apple.WebKit.Networking';
const isWebKitNetwork = (path) => path.endsWith(`/${WEBKIT_NETWORK}`);
const isSafari = (path) => /\/(Safari[^/]*)\.app\/Contents\/MacOS\/\1$/.test(path) && browserForApp(outerApp(path)) === 'safari';
const isFirefox = (path) => browserForApp(outerApp(path)) === 'firefox';

// Processes of Firefox that talk to the network. path is the program, command also has the arguments.
// The main process does it all, only WebRTC goes through the "socket" child.
const isFirefoxNetwork = (path, command) => isFirefox(path)
  && (/\/[^/]+\.app\/Contents\/MacOS\/firefox$/.test(path) || (path.endsWith('/plugin-container') && / socket$/.test(command)));

// Every app that shows web content gets its own com.apple.WebKit.Networking. They all look the same and have launchd
// as parent, but launchd knows which app each one was started for: "launchctl print pid/<app>" lists them.
// Returns the pids of the network processes of that app, null if the text can't be understood.
function webKitServices(text, pid) {
  if (!new RegExp(`^pid/${pid} = \\{$`, 'm').test(text)) return null;
  const list = text.match(/^\tservices = \{\n([\s\S]*?)^\t\}$/m);
  if (!list) return null;
  const out = [];
  for (const line of list[1].split('\n')) {
    const m = line.match(/^\s*(\d+)\s+\S+\s+(\S+)$/);
    if (m && Number(m[1]) > 0 && (m[2] === WEBKIT_NETWORK || m[2].startsWith(`${WEBKIT_NETWORK}.`))) out.push(Number(m[1]));
  }
  return out;
}

module.exports = { BROWSERS, IDS, canReconnect, browserForApp, browserForExe, outerApp, isSafari, isFirefoxNetwork, isWebKitNetwork, webKitServices };
