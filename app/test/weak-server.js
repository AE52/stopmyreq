// A small site with deliberate mistakes, only for tests. Listens on 127.0.0.1.
const http = require('http');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function start() {
  const hits = [];
  let open = 0;
  const stats = { peak: 0 };
  let counter = 1000;
  const server = http.createServer((req, res) => {
    const chunks = [];
    stats.peak = Math.max(stats.peak, ++open);
    res.on('close', () => { open--; });
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const q = u.searchParams;
      const body = Buffer.concat(chunks).toString();
      hits.push({ at: Date.now(), method: req.method, url: req.url, headers: req.headers, body });
      const html = (s, status = 200) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end(`<!doctype html><p>${s}</p>`); };
      const json = (o, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
      switch (u.pathname) {
        case '/echo': return html(q.get('q'));                       // reflects as is
        case '/safe-echo': return html(esc(q.get('q')));
        case '/item': {                                              // quote breaks the made-up query
          const id = q.get('id') || '';
          if ((id.match(/'/g) || []).length % 2) return html("You have an error in your SQL syntax near '1''", 500);
          return html(`item ${esc(id)}`);
        }
        case '/always-error': return html('SQLSTATE[42000]: an article about database errors');
        case '/go': res.writeHead(302, { location: q.get('next') || '/' }); return res.end();
        case '/safe-go': res.writeHead(302, { location: `/home?from=${encodeURIComponent(q.get('next') || '')}` }); return res.end();
        case '/file': {                                              // resolves ../ in the name
          const name = require('path').posix.normalize(`/${q.get('name') || ''}`);
          return name === '/readme.txt' ? html('read me') : html('not found', 404);
        }
        case '/safe-file': return q.get('name') === 'readme.txt' ? html('read me') : html('not found', 404);
        case '/cors': return json({ me: 1 }, req.headers.origin ? { 'access-control-allow-origin': req.headers.origin, 'access-control-allow-credentials': 'true' } : {});
        case '/safe-cors': return json({ me: 1 }, { 'access-control-allow-origin': 'https://app.example' });
        case '/status': res.writeHead(Number(q.get('code')) || 200); return res.end('x'.repeat(Number(q.get('len')) || 0));
        case '/slow': return setTimeout(() => html('slow'), Number(q.get('ms')) || 100);
        case '/token': res.setHeader('set-cookie', `sid=${require('crypto').randomBytes(16).toString('hex')}; Path=/`); return json({ token: `T-${counter++}` });
        case '/away': res.writeHead(302, { location: q.get('to') }); return res.end();
        default: return html(`page ${esc(u.pathname)}`);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port, host: `127.0.0.1:${server.address().port}`, hits, stats,
      paths: () => hits.map((h) => h.url),
      close: () => { server.close(); server.closeAllConnections(); },
    }));
  });
}

// Stand-in with the same contract as app/scope.js: { matches(url), empty }
const scopeOf = (...hosts) => ({ empty: !hosts.length, matches: (url) => { try { return hosts.includes(new URL(url).host); } catch { return false; } } });

module.exports = { start, scopeOf };
