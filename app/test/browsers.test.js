const test = require('node:test');
const assert = require('node:assert');
const B = require('../browsers');

test('mac app bundles', () => {
  assert.equal(B.outerApp('/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper'), 'Google Chrome');
  assert.equal(B.browserForApp('Google Chrome'), 'chrome');
  assert.equal(B.browserForApp('Google Chrome Canary'), 'chrome');
  assert.equal(B.browserForApp('Microsoft Edge Beta'), 'edge');
  assert.equal(B.browserForApp('Brave Browser'), 'brave');
  assert.equal(B.browserForApp('Opera GX'), 'opera');
  // Other Electron/Chromium apps must not match
  assert.equal(B.browserForApp('Arcade'), null);
  assert.equal(B.browserForApp('Orca'), null);
  assert.equal(B.browserForApp('ChatGPT'), null);
  assert.equal(B.browserForApp(null), null);
});

test('windows exe names', () => {
  assert.equal(B.browserForExe('chrome.exe'), 'chrome');
  assert.equal(B.browserForExe('MSEDGE.EXE'), 'edge');
  assert.equal(B.browserForExe('msedgewebview2'), null);
  assert.equal(B.browserForExe('Code'), null);
});
