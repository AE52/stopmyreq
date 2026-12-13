// Chromium browsers StopMyReq knows how to spot.
// mac: app bundle names (a name also matches "<name> Beta", "<name> Canary" etc.)
// win: exe names without .exe (Chromium builds on Windows also use chrome.exe)
// Only Chrome is tested. The others use the same Chromium process layout.
const BROWSERS = [
  { id: 'chrome', name: 'Google Chrome', mac: ['Google Chrome'], win: ['chrome'] },
  { id: 'edge', name: 'Microsoft Edge', mac: ['Microsoft Edge'], win: ['msedge'] },
  { id: 'brave', name: 'Brave', mac: ['Brave Browser'], win: ['brave'] },
  { id: 'arc', name: 'Arc', mac: ['Arc'], win: ['arc'] },
  { id: 'vivaldi', name: 'Vivaldi', mac: ['Vivaldi'], win: ['vivaldi'] },
  { id: 'opera', name: 'Opera', mac: ['Opera'], win: ['opera'] },
  { id: 'chromium', name: 'Chromium', mac: ['Chromium'], win: [] },
];
const IDS = BROWSERS.map((b) => b.id);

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

module.exports = { BROWSERS, IDS, browserForApp, browserForExe, outerApp };
