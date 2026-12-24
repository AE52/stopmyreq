// The process that runs the user's scripts: a page that is never shown, without Node, preload script, network or files.
// The app talks to it only with executeJavaScript, so the page has no way to call the app.
const { WebContentsView, session } = require('electron');
const { hostSource, workerSource } = require('./script-code');

const MAX_RESULT = 8 * 1024 * 1024; // characters
// Workers are the only thing the page may start, and they get the same policy. Without unsafe-eval, eval does not work either.
const CSP = "default-src 'none'; worker-src blob:; base-uri 'none'; form-action 'none'";
const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${CSP}"><title>scripts</title>`)}`;

let ses;
function closedSession() {
  if (ses) return ses;
  ses = session.fromPartition('smr-scripts'); // in memory
  ses.webRequest.onBeforeRequest((d, done) => done({ cancel: !/^(data:text\/html|blob:)/.test(d.url) }));
  ses.setPermissionRequestHandler((_wc, _what, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (e) => e.preventDefault());
  // If something gets past the rules above, it ends at a port where nobody listens
  ses.setProxy({ proxyRules: '127.0.0.1:1', proxyBypassRules: '<-loopback>' }).catch(() => {});
  return ses;
}

// onGone is called once, when the process has ended by itself or through kill()
function createScriptWindow(onGone) {
  const view = new WebContentsView({ webPreferences: {
    session: closedSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
    webSecurity: true, webviewTag: false, webgl: false, images: false, plugins: false, spellcheck: false, devTools: false, disableDialogs: true,
    navigateOnDragDrop: false, backgroundThrottling: false,
  } });
  const wc = view.webContents;
  let gone = false;
  const end = () => {
    if (gone) return;
    gone = true;
    onGone();
  };
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp'); // WebRTC does not follow the policy of the page
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('render-process-gone', () => { end(); setImmediate(() => { if (!wc.isDestroyed()) wc.close(); }); });
  wc.on('destroyed', end);
  const run = (code) => (gone ? Promise.reject(new Error('The script process has ended')) : wc.executeJavaScript(code));
  // Text goes in as a JSON string inside the code, so it stays text
  const say = (fn, ...args) => run(`smrHost.${fn}(${args.map((a) => JSON.stringify(String(a))).join(', ')})`);
  return {
    ready: wc.loadURL(PAGE).then(() => run(hostSource(MAX_RESULT))),
    load: (id, code) => say('start', id, workerSource(code)),
    call: (id, text) => say('call', id, text),
    unload: (id) => { say('stop', id).catch(() => {}); },
    kill: () => {
      if (gone) return;
      end();
      wc.forcefullyCrashRenderer(); // also ends a script that never gives control back
    },
    contents: wc,
    view, // without a reference it would be collected, and the process with it
  };
}

module.exports = { createScriptWindow };
