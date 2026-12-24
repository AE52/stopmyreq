// Site map: history grouped by site and path.
const MAX_DEPTH = 40; // deeper paths end up in one node

const newNode = (key, name, url) => ({ key, name, url, ids: [], total: 0, errors: 0, statuses: {}, status: null, type: '', inScope: false, partScope: false, children: new Map() });

// "wss://host" belongs to the same site as "https://host"
function siteOf(u) {
  const proto = u.protocol.replace(/^ws/, 'http');
  return u.host && /^https?:$/.test(proto) ? `${proto}//${u.host}` : null;
}

// items: history summaries (see histSummary in proxy.js), scope: Scope
// Returns sites sorted by name: { key, name, url, ids, total, errors, statuses, status, type, inScope, partScope, children }
// ids are the requests of the node itself, total and statuses also count everything below it.
function buildSiteMap(items, scope) {
  const sites = new Map();
  for (const h of items) {
    let u;
    try { u = new URL(h.url); } catch { continue; }
    const site = siteOf(u);
    if (!site) continue;
    let node = sites.get(site);
    if (!node) sites.set(site, node = newNode(site, site, `${site}/`));
    const chain = [node];
    const parts = h.kind === 'tunnel' ? [] : u.pathname.split('/').slice(1);
    for (let i = 0; i < parts.length && i < MAX_DEPTH; i++) {
      const last = i === parts.length - 1 || i === MAX_DEPTH - 1;
      const name = i === MAX_DEPTH - 1 ? parts.slice(i).join('/') : parts[i];
      // "/a/" is the index page of folder a, "/" the one of the site
      const key = `${node.key}/${name}`;
      let next = node.children.get(name);
      if (!next) node.children.set(name, next = newNode(key, name || '/', key));
      chain.push(node = next);
      if (last) break;
    }
    node.ids.push(h.id);
    for (const n of chain) {
      n.total++;
      if (h.error) n.errors++;
      if (h.status) n.statuses[h.status] = (n.statuses[h.status] || 0) + 1;
    }
    node.status = h.error ? 'error' : h.status ?? node.status;
    node.type = h.kind === 'ws' ? 'websocket' : h.kind === 'tunnel' ? 'tunnel' : h.mime || node.type;
  }
  const finish = (n) => {
    n.inScope = scope.matches(n.url);
    n.children = [...n.children.values()].map(finish).sort((a, b) => a.name.localeCompare(b.name));
    n.partScope = !n.inScope && n.children.some((c) => c.inScope || c.partScope);
    return n;
  };
  return [...sites.values()].map(finish).sort((a, b) => a.name.replace(/^https?:\/\//, '').localeCompare(b.name.replace(/^https?:\/\//, '')));
}

module.exports = { buildSiteMap };
