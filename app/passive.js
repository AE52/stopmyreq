// Passive checks: look at stored responses for common problems. Nothing is sent.
const zlib = require('zlib');
const { SECRET_PARAM, mask, clip } = require('./findings');

const MAX_BODY = 256 * 1024;  // bytes looked at per response, after decompression
const MAX_QUEUE = 2000;

const get = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];
const all = (headers, name) => headers.filter(([k]) => k.toLowerCase() === name).map(([, v]) => String(v));
const isLoopback = (h) => /^(localhost|127(\.\d+){3}|\[::1\]|.*\.localhost)$/i.test(h);
// Rough "same site": the last two labels match. Only used to stay quiet about sister domains.
const site = (h) => h.toLowerCase().split('.').slice(-2).join('.');

const SESSION_COOKIE = /(^|[_.-])(sess(ion)?(id)?|sid|auth(entication)?|token|jwt|remember(me)?)([_.-]|$)|sess(ion)?_?id$|^connect\.sid$|session$/i;
const NOT_SESSION = /csrf|xsrf|consent|analytics|locale|theme/i;
const isSessionCookie = (name) => SESSION_COOKIE.test(name) && !NOT_SESSION.test(name);

const SECRETS = [
  ['private-key', 'Private key', 'high', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\s{0,4}(?:\\n)?[A-Za-z0-9+/=]{16}/],
  ['aws-key', 'AWS access key ID', 'medium', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github-token', 'GitHub token', 'high', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,90})\b/],
  ['slack-token', 'Slack token', 'high', /\bxox[abprs]-[0-9]{8,14}-[A-Za-z0-9-]{16,80}\b/],
  ['stripe-key', 'Stripe secret key', 'high', /\b[rs]k_live_[A-Za-z0-9]{20,100}\b/],
  ['npm-token', 'npm token', 'high', /\bnpm_[A-Za-z0-9]{36}\b/],
];

// By hand: a regex for this gets very slow on pages with many unclosed comments
function dropComments(s) {
  let out = '';
  let at = 0;
  for (;;) {
    const start = s.indexOf('<!--', at);
    if (start < 0) return out + s.slice(at);
    out += s.slice(at, start);
    const end = s.indexOf('-->', start + 4);
    if (end < 0) return out;
    at = end + 3;
  }
}

// { reqHeaders, resHeaders, url, method, status } and the start of the body as text -> findings
function checkResponse(e, body = '') {
  const out = [];
  const add = (check, severity, title, evidence, advice, key) => out.push({ kind: 'passive', check, severity, title, evidence, advice, key });
  let u;
  try { u = new URL(e.url); } catch { return out; }
  if (!/^https?:$/.test(u.protocol)) return out;
  const secure = u.protocol === 'https:';
  const h = e.resHeaders;
  const type = String(get(h, 'content-type') || '').split(';')[0].trim().toLowerCase();
  const html = type === 'text/html' || type === 'application/xhtml+xml';
  const ok = e.status >= 200 && e.status < 300;

  // ---------- security headers ----------
  const csp = all(h, 'content-security-policy').join(', ');
  const hsts = get(h, 'strict-transport-security');
  if (secure && ok && html && !isLoopback(u.hostname)) {
    const age = Number(/max-age\s*=\s*"?(\d+)/i.exec(hsts || '')?.[1] ?? NaN);
    if (!hsts) {
      add('hsts', 'low', 'No Strict-Transport-Security header', 'The header is missing on an HTTPS page.',
        'Send Strict-Transport-Security with a max-age of at least six months, so browsers never fall back to HTTP.');
    } else if (!(age > 0)) {
      add('hsts', 'low', 'Strict-Transport-Security is switched off', `Strict-Transport-Security: ${hsts}`, 'Set max-age to at least six months.', 'off');
    }
  }
  if (ok && html) {
    if (!csp && !/<meta[^>]{0,200}http-equiv\s*=\s*["']?content-security-policy/i.test(body)) {
      add('csp', 'low', 'No Content-Security-Policy', 'The header is missing on an HTML page.',
        'Add a policy that limits where scripts can come from. It makes injected scripts much harder to run.');
    }
    if (!get(h, 'x-frame-options') && !/frame-ancestors/i.test(csp)) {
      add('framing', 'low', 'Page can be put in a frame by other sites', 'Neither X-Frame-Options nor frame-ancestors is set.',
        "Send Content-Security-Policy: frame-ancestors 'self', or X-Frame-Options: SAMEORIGIN.");
    }
    if (!/nosniff/i.test(get(h, 'x-content-type-options') || '')) {
      add('nosniff', 'info', 'No X-Content-Type-Options header', 'X-Content-Type-Options: nosniff is missing.', 'Send X-Content-Type-Options: nosniff.');
    }
  }

  // ---------- cookies ----------
  for (const line of all(h, 'set-cookie')) {
    const [pair, ...attrs] = line.split(';').map((s) => s.trim());
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    const flags = new Map(attrs.map((a) => { const i = a.indexOf('='); return i < 0 ? [a.toLowerCase(), ''] : [a.slice(0, i).trim().toLowerCase(), a.slice(i + 1).trim().toLowerCase()]; }));
    const expires = Date.parse(flags.get('expires') || '');
    if (!pair.slice(eq + 1) || flags.get('max-age') === '0' || expires < Date.now()) continue; // being deleted
    const session = isSessionCookie(name);
    const shown = `Set-Cookie: ${name}=${mask(pair.slice(eq + 1))}${attrs.length ? `; ${attrs.join('; ')}` : ''}`;
    if (flags.get('samesite') === 'none' && !flags.has('secure')) {
      add('cookie-samesite', 'low', `Cookie "${name}" uses SameSite=None without Secure`, shown, 'Browsers reject this cookie. Add Secure, or use SameSite=Lax.', name);
    }
    if (session && !flags.has('secure') && !isLoopback(u.hostname)) {
      add('cookie-secure', 'medium', `Session cookie "${name}" has no Secure flag`, shown, 'Add Secure, so the cookie is never sent over plain HTTP.', name);
    }
    if (session && !flags.has('httponly')) {
      add('cookie-httponly', 'medium', `Session cookie "${name}" can be read by scripts`, shown, 'Add HttpOnly, unless page scripts really need this cookie.', name);
    }
  }

  // ---------- CORS ----------
  const acao = get(h, 'access-control-allow-origin');
  const creds = String(get(h, 'access-control-allow-credentials') || '').trim().toLowerCase() === 'true';
  if (acao && creds) {
    const lines = `Access-Control-Allow-Origin: ${acao}\nAccess-Control-Allow-Credentials: true`;
    if (acao.trim() === 'null') {
      add('cors', 'medium', 'CORS allows the "null" origin with credentials', lines, 'Any site can get the null origin with a sandboxed frame. Remove it from the allow list.', 'null');
    } else if (acao.trim() === '*') {
      add('cors', 'info', 'CORS uses * together with credentials', lines, 'Browsers refuse this pair. Name the allowed origins, or drop the credentials header.', '*');
    } else {
      const origin = get(e.reqHeaders, 'origin');
      let other = '';
      try { other = new URL(origin).hostname; } catch {}
      if (other && origin === acao.trim() && site(other) !== site(u.hostname)) {
        add('cors', 'low', `CORS lets ${other} read responses with credentials`, lines,
          'Fine if this origin is on a fixed allow list. If the server copies any Origin back, every site can read private data.', other);
      }
    }
  }

  // ---------- secrets ----------
  for (const [k, v] of u.searchParams) {
    if (!SECRET_PARAM.test(k) || v.length < (/^pass|^pwd/i.test(k) ? 1 : 8)) continue;
    add('url-secret', 'medium', `Secret in the URL: "${k}"`, `${u.origin}${clip(u.pathname, 200)}?${k}=${mask(v)}`,
      'URLs end up in logs, history and Referer headers. Send the value in a header or in the body.', k.toLowerCase());
  }
  if (body) {
    for (const [id, name, severity, re] of SECRETS) {
      const m = re.exec(body);
      if (!m || /EXAMPLE/.test(m[0])) continue;
      add('body-secret', severity, `${name} in a response`, id === 'private-key' ? m[0].split(/\s*[\r\n\\]/)[0] : mask(m[0]),
        'Check if this value is meant to be public. If not, replace it with a new one and stop sending it.', id);
    }
  }

  // ---------- mixed content ----------
  if (secure && html && body) {
    const page = dropComments(body);
    const seen = new Set();
    for (const m of page.matchAll(/<(script|iframe|link|img|form|object|embed|audio|video|source)\b([^<>]{0,2000})/gi)) {
      const tag = m[1].toLowerCase();
      const attr = { link: 'href', form: 'action', object: 'data' }[tag] || 'src';
      const target = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*["']?(http:\\/\\/[^"'\\s>]{1,500})`, 'i').exec(m[2])?.[1];
      if (!target || (tag === 'link' && !/rel\s*=\s*["']?[^"'>]*(stylesheet|preload|icon|manifest)/i.test(m[2]))) continue;
      try { if (isLoopback(new URL(target).hostname)) continue; } catch { continue; }
      const active = /^(script|iframe|link|object|embed|form)$/.test(tag);
      if (seen.has(active)) continue;
      seen.add(active);
      add('mixed-content', active ? 'medium' : 'low', active ? 'HTTPS page uses HTTP for scripts, frames or forms' : 'HTTPS page loads media over HTTP',
        `<${tag} ${attr}="${clip(target, 200)}">`, 'Load it over HTTPS. Anyone on the network can read or change HTTP content.', active ? 'active' : 'media');
    }
  }

  // ---------- versions ----------
  for (const name of ['server', 'x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator']) {
    const v = get(h, name);
    if (v && (/[a-z)][/ ]v?\d+(\.\d+)+/i.test(v) || (name.startsWith('x-aspnet') && /^\d+(\.\d+)+$/.test(v.trim())))) {
      add('version', 'info', `Software version in the "${name}" header`, `${name}: ${v}`, 'Remove the version number. It tells others which known bugs to try.', `${name}:${v}`);
    }
  }

  // ---------- caching ----------
  const authorized = !!get(e.reqHeaders, 'authorization');
  const cookies = String(get(e.reqHeaders, 'cookie') || '').split(';').map((c) => c.split('=')[0].trim());
  const setsSession = all(h, 'set-cookie').some((c) => isSessionCookie(c.split('=')[0].trim()) && !/=\s*(;|$)|max-age=0/i.test(c));
  const personal = authorized || setsSession || cookies.some((c) => c && isSessionCookie(c));
  if (personal && e.method === 'GET' && e.status === 200 && (html || /[/+]json$/.test(type))) {
    const cc = String(get(h, 'cache-control') || '').toLowerCase();
    const why = authorized ? 'The request had an Authorization header.' : setsSession ? 'The response sets a session cookie.' : 'The request had a session cookie.';
    const shared = /(^|[\s,])public([\s,]|$)|s-maxage\s*=\s*"?[1-9]/.test(cc);
    const varies = /cookie|authorization|\*/i.test(get(h, 'vary') || '');
    if (!/no-store|private|no-cache/.test(cc) && shared && !varies) {
      add('cache', 'medium', 'Private response can be stored by shared caches', `Cache-Control: ${cc}\n${why}`,
        'Send Cache-Control: private or no-store on responses that belong to one user.', 'shared');
    }
  }
  return out;
}

// ---------- body ----------

const DECODERS = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress,
  zstd: zlib.createZstdDecompress };
const TEXTUAL = /^text\/|json|javascript|xml|x-www-form-urlencoded/i;

// First MAX_BODY bytes as text. Decompression runs off the main thread and stops at the limit.
async function bodyStart(buf, headers, max = MAX_BODY) {
  if (!buf?.length || !TEXTUAL.test(get(headers, 'content-type') || '')) return '';
  const enc = String(get(headers, 'content-encoding') || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buf.subarray(0, max).toString('utf8');
  const make = Object.hasOwn(DECODERS, enc) ? DECODERS[enc] : null;
  if (!make) return '';
  return new Promise((resolve) => {
    const z = make();
    const chunks = [];
    let size = 0;
    const done = () => { z.destroy(); resolve(Buffer.concat(chunks).subarray(0, max).toString('utf8')); };
    z.on('data', (c) => { chunks.push(c); size += c.length; if (size >= max) done(); });
    z.on('end', done);
    z.on('error', done); // cut or broken data: use what came out so far
    z.end(buf);
  });
}

// Takes finished history entries one by one, with a pause for other work in between
class PassiveChecks {
  // lookup(id) gives the stored entry. The queue holds ids only, so it does not keep old bodies in memory.
  constructor(store, { lookup, enabled = () => true }) {
    this.store = store;
    this.lookup = lookup;
    this.enabled = enabled;
    this.queue = [];
    this.seen = new WeakSet();
    this.running = false;
    this.checked = 0;
    this.skipped = 0;
  }

  add(e) {
    if (!e || !e.done || e.error || e.kind !== 'http' || !e.status || this.seen.has(e) || !this.enabled()) return;
    this.seen.add(e);
    if (this.queue.length >= MAX_QUEUE) { this.skipped++; return; }
    this.queue.push(e.id);
    if (!this.running) { this.running = true; setImmediate(() => this.work()); }
  }

  async work() {
    while (this.queue.length) {
      const e = this.lookup(this.queue.shift());
      if (!e) { this.skipped++; continue; }
      try {
        const body = await bodyStart(e.resBody, e.resHeaders);
        for (const f of checkResponse(e, body)) this.store.add(e.url, f, e.id);
      } catch (err) { console.warn('Passive check failed:', err.message); }
      this.checked++;
      await new Promise((r) => { setImmediate(r); });
    }
    this.running = false;
  }
}

module.exports = { PassiveChecks, checkResponse, bodyStart, isSessionCookie, MAX_BODY, MAX_QUEUE };
