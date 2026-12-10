// afterPack hook: signs the macOS app.
// With SMR_SIGN_P12 / SMR_SIGN_PASS set it uses that certificate (a self-signed one is fine),
// otherwise it falls back to an ad-hoc signature so the bundle is still valid.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts }).toString();

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  const p12 = process.env.SMR_SIGN_P12;

  if (!p12) {
    sh('codesign', ['--force', '--deep', '--sign', '-', app]);
    console.log('  • signed ad-hoc (set SMR_SIGN_P12 to use a certificate)');
    return;
  }

  const kc = path.join(os.tmpdir(), `smr-sign-${process.pid}.keychain-db`);
  const kcPass = crypto.randomBytes(16).toString('hex');
  const oldList = sh('security', ['list-keychains', '-d', 'user']).split('\n').map((l) => l.trim().replace(/^"|"$/g, '')).filter(Boolean);
  try {
    sh('security', ['create-keychain', '-p', kcPass, kc]);
    sh('security', ['unlock-keychain', '-p', kcPass, kc]);
    sh('security', ['set-keychain-settings', kc]);
    sh('security', ['import', p12, '-k', kc, '-P', process.env.SMR_SIGN_PASS || '', '-T', '/usr/bin/codesign']);
    sh('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', kcPass, kc]);
    sh('security', ['list-keychains', '-d', 'user', '-s', kc, ...oldList]);
    const hash = sh('security', ['find-identity', '-p', 'codesigning', kc]).match(/\b([0-9A-F]{40})\b/)?.[1];
    if (!hash) throw new Error('No code signing identity found in SMR_SIGN_P12');
    sh('codesign', ['--force', '--deep', '--timestamp=none', '--keychain', kc, '--sign', hash, app]);
    sh('codesign', ['--verify', '--deep', '--strict', app]);
    console.log(`  • signed ${path.basename(app)} with ${hash.slice(0, 8)}…`);
  } finally {
    try { sh('security', ['list-keychains', '-d', 'user', '-s', ...oldList]); } catch {}
    try { sh('security', ['delete-keychain', kc]); } catch {}
    fs.rmSync(kc, { force: true });
  }
};
