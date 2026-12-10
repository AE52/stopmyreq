// Root CA generation and per-host certificates signed on the fly.
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const crypto = require('crypto');
const { execFile } = require('child_process');
const forge = require('node-forge');

const CA_NAME = 'StopMyReq Local CA';

function genKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey: forge.pki.publicKeyFromPem(publicKey), privateKey: forge.pki.privateKeyFromPem(privateKey) };
}

class CertAuthority {
  constructor(dir) {
    this.dir = dir;
    this.certPath = path.join(dir, 'ca.pem');
    this.keyPath = path.join(dir, 'ca.key');
    this.cache = new Map();
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(this.certPath) && fs.existsSync(this.keyPath)) {
      this.caCert = forge.pki.certificateFromPem(fs.readFileSync(this.certPath, 'utf8'));
      this.caKey = forge.pki.privateKeyFromPem(fs.readFileSync(this.keyPath, 'utf8'));
    } else {
      this.generate();
    }
    // One key pair for all leaf certificates (keeps it fast)
    this.leafKeys = genKeys();
    this.leafKeyPem = forge.pki.privateKeyToPem(this.leafKeys.privateKey);
  }

  generate() {
    const keys = genKeys();
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + crypto.randomBytes(15).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 86400e3);
    cert.validity.notAfter = new Date(Date.now() + 5 * 365 * 86400e3);
    const attrs = [{ name: 'commonName', value: CA_NAME }, { name: 'organizationName', value: 'StopMyReq' }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    fs.writeFileSync(this.certPath, forge.pki.certificateToPem(cert));
    fs.writeFileSync(this.keyPath, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    this.caCert = cert;
    this.caKey = keys.privateKey;
  }

  contextFor(host) {
    let ctx = this.cache.get(host);
    if (ctx) return ctx;
    const cert = forge.pki.createCertificate();
    cert.publicKey = this.leafKeys.publicKey;
    cert.serialNumber = '02' + crypto.randomBytes(15).toString('hex');
    cert.validity.notBefore = new Date(Date.now() - 86400e3);
    cert.validity.notAfter = new Date(Date.now() + 397 * 86400e3);
    cert.setSubject([{ name: 'commonName', value: host.slice(0, 64) }]);
    cert.setIssuer(this.caCert.subject.attributes);
    const isIp = /^[\d.]+$|:/.test(host);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [isIp ? { type: 7, ip: host } : { type: 2, value: host }] },
    ]);
    cert.sign(this.caKey, forge.md.sha256.create());
    ctx = tls.createSecureContext({ key: this.leafKeyPem, cert: forge.pki.certificateToPem(cert) });
    this.cache.set(host, ctx);
    return ctx;
  }

  // SHA-1 thumbprint, as Windows shows it in the certificate store
  thumbprint() {
    return new crypto.X509Certificate(fs.readFileSync(this.certPath)).fingerprint.replace(/:/g, '');
  }

  // Is the CA trusted by the OS (keychain on macOS, certificate store on Windows)?
  isTrusted() {
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        const script = `[bool](Get-ChildItem Cert:\\CurrentUser\\Root, Cert:\\LocalMachine\\Root | Where-Object Thumbprint -eq '${this.thumbprint()}')`;
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true },
          (err, stdout) => resolve(!err && /True/.test(String(stdout))));
        return;
      }
      execFile('security', ['verify-cert', '-c', this.certPath, '-p', 'ssl', '-L', '-q'], (err) => resolve(!err));
    });
  }

  // Adds the CA to the user's trusted roots. The OS asks the user to confirm.
  trust() {
    if (process.platform === 'win32') {
      return new Promise((resolve, reject) => {
        execFile('certutil', ['-user', '-addstore', 'Root', this.certPath], { windowsHide: true },
          (err, stdout) => (err ? reject(new Error(String(stdout).trim() || err.message)) : resolve()));
      });
    }
    const keychain = path.join(require('os').homedir(), 'Library/Keychains/login.keychain-db');
    return new Promise((resolve, reject) => {
      execFile('security', ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', keychain, this.certPath],
        (err, _o, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
    });
  }
}

module.exports = { CertAuthority, CA_NAME };
