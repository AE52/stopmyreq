// Target scope: which hosts and paths belong to the test.
// rules: [{ enabled, include, mode: 'simple'|'regex', protocol: 'any'|'http'|'https', host, path }]
//
// simple: host is a name with optional * wildcards and an optional port ("example.com", "*.example.com", "localhost:3000").
//         path is a prefix that ends at a / ("/api" covers /api and /api/users, not /apis), * matches anything.
// regex:  host has to match the whole host name (with or without the port), path is searched in the path and query.
// Exclude rules win. Without an include rule nothing is in scope.
const { domainToASCII } = require('url');

const DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const PROTOCOLS = ['any', 'http', 'https'];
const lit = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

// "example.com:8080" -> [host, port]. IPv6 hosts are written with brackets, like in a URL.
function splitPort(s) {
  const m = s.match(/^(\[[^\]]*\]|[^:]*)(?::(\d+|\*))?$/);
  return m ? [m[1], m[2] || ''] : [s, ''];
}

function hostTester(rule) {
  const text = rule.host.trim();
  if (rule.mode === 'regex') {
    if (!text) return () => true;
    const re = new RegExp(`^(?:${text})$`, 'i');
    return (host, port) => re.test(host) || re.test(`${host}:${port}`);
  }
  if (!text) return () => true;
  const [name, port] = splitPort(text);
  const ascii = (name.startsWith('[') ? name : domainToASCII(name) || name).toLowerCase().replace(/\.$/, '');
  const re = new RegExp(`^${lit(ascii).replace(/\*+/g, '.*')}$`);
  return (h, p) => (!port || port === '*' || port === p) && re.test(h);
}

function pathTester(rule) {
  const text = rule.path.trim();
  if (!text || text === '/') return () => true;
  if (rule.mode === 'regex') {
    const re = new RegExp(text);
    return (path, search) => re.test(path + search);
  }
  const want = text.startsWith('/') || text.startsWith('*') ? text : `/${text}`;
  const re = new RegExp(`^${lit(want).replace(/\*+/g, '.*')}${/[/*]$/.test(want) ? '' : '(?:[/?]|$)'}`, 's');
  return (path, search) => re.test(path + search);
}

// Error text for a rule that can't be used, '' if it is fine
function ruleError(rule) {
  const r = cleanRule(rule);
  if (r.include && !r.host.trim()) return 'Enter a host. Use * for every host.';
  if (r.mode === 'simple') {
    if (/[/\s]/.test(r.host.trim())) return 'Enter only the host, without http:// or a path.';
    return '';
  }
  for (const k of ['host', 'path']) {
    try { new RegExp(k === 'host' ? `^(?:${r.host})$` : r.path); }
    catch (e) { return `${k === 'host' ? 'Host' : 'Path'}: ${e.message.replace(/^Invalid regular expression: (\/.*\/\w*: )?/s, '')}`; }
  }
  return '';
}

function cleanRule(r) {
  return {
    enabled: r?.enabled !== false,
    include: r?.include !== false,
    mode: r?.mode === 'regex' ? 'regex' : 'simple',
    protocol: PROTOCOLS.includes(r?.protocol) ? r.protocol : 'any',
    host: String(r?.host ?? ''),
    path: String(r?.path ?? ''),
  };
}

const cleanRules = (rules) => (Array.isArray(rules) ? rules.filter((r) => r && typeof r === 'object').map(cleanRule) : []);

class Scope {
  constructor(rules) {
    this.rules = cleanRules(rules);
    this.include = [];
    this.exclude = [];
    for (const r of this.rules) {
      if (!r.enabled) continue;
      const bad = ruleError(r);
      // A broken include rule adds nothing, a broken exclude rule blocks everything: never test more than was asked for
      if (bad && r.include) continue;
      const host = bad ? () => true : hostTester(r);
      const path = bad ? () => true : pathTester(r);
      (r.include ? this.include : this.exclude).push({ protocol: r.protocol, host, path });
    }
  }

  // True when no include rule is active, so nothing can be in scope
  get empty() { return !this.include.length; }

  matches(url) {
    if (this.empty) return false;
    let u;
    try { u = new URL(url); } catch { return false; }
    const port = u.port || DEFAULT_PORT[u.protocol];
    if (!port) return false;
    const proto = /^(https|wss):$/.test(u.protocol) ? 'https' : 'http';
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const hit = (r, path) => (r.protocol === 'any' || r.protocol === proto) && r.host(host, port) && r.path(path, u.search);
    if (!this.include.some((r) => hit(r, u.pathname))) return false;
    // /%6Cogout is the same page as /logout for most servers
    let plain = u.pathname;
    try { plain = decodeURIComponent(plain); } catch { /* not valid percent encoding */ }
    return !this.exclude.some((r) => hit(r, u.pathname) || hit(r, plain));
  }
}

// Rule for a captured URL: the whole host, or the host and the path below it
function ruleFromUrl(url, { include = true, path = false } = {}) {
  const u = new URL(url);
  return cleanRule({ include, mode: 'simple', protocol: 'any', host: u.port ? `${u.hostname}:${u.port}` : u.hostname, path: path ? u.pathname : '' });
}

const sameRule = (a, b) => ['include', 'mode', 'protocol', 'host', 'path'].every((k) => a[k] === b[k]);

// ---------- old "Only intercept URLs matching" regex ----------

const FILE_LIKE = /\.(html?|php\d?|aspx?|jsp|js|mjs|json|xml|css|do|action|cgi|txt|png|jpe?g|gif|svg|ico)$/i;

// Turn the old regex into scope rules if it clearly names hosts ("api\.example\.com", "a\.com|b\.com/path").
// Returns null for anything else: it stays a plain intercept filter, so it can't put unexpected hosts in scope.
function rulesFromOldScope(text) {
  const rules = [];
  for (const part of String(text || '').trim().split('|')) {
    const m = part.match(/^(\^)?(?:(https\?|https|http):(?:\\?\/){2})?((?:\.\*(?:\\\.|\.))?(?:[a-z0-9-]|\\?\.(?![*+?{]))+)(?::(\d+))?((?:\\?\/)(?:[\w~%-]|\\?\/|\\\.)*)?(\$|\.\*)?$/i);
    if (!m) return null;
    const host = m[3].replace(/^\.\*(\\\.|\.)/, '*.').replace(/\\\./g, '.').toLowerCase();
    const bare = host.replace(/^\*\./, '');
    if (!/^(localhost|\d+(\.\d+){3}|([a-z0-9-]+\.)+[a-z][a-z0-9-]+)$/.test(bare) || (FILE_LIKE.test(bare) && !m[2])) return null;
    const port = m[4] ? `:${m[4]}` : '';
    let path = (m[5] || '').replace(/\\/g, '');
    if (path && path !== '/' && !path.endsWith('/') && m[6] !== '$') path += '*';
    const base = { protocol: m[2] === 'https' || m[2] === 'http' ? m[2] : 'any', path };
    rules.push(cleanRule({ ...base, host: host + port }));
    // The old regex also matched subdomains, unless it said where the host starts
    if (!m[2] && !host.startsWith('*.') && bare.includes('.') && !/^[\d.]+$/.test(bare)) rules.push(cleanRule({ ...base, host: `*.${bare}${port}` }));
  }
  return rules.length ? rules : null;
}

// Settings saved before scope rules existed -> new settings
function migrateScope(saved) {
  if (saved.scopeRules !== undefined || !saved.scope) return saved;
  const rules = rulesFromOldScope(saved.scope);
  return rules ? { ...saved, scope: '', scopeRules: rules, interceptInScope: true } : saved;
}

module.exports = { Scope, cleanRules, ruleError, ruleFromUrl, sameRule, rulesFromOldScope, migrateScope };
