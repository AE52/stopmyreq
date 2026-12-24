// MCP tools for scope, site map, search, rules, Runner and checks. mcp.js adds them to its own.
//
// An AI client can read the scope and see which hosts are confirmed, but nothing here changes either of them:
// only the user can do that, in the window. Runner and active checks go through the same gate as in the window.
const { buildSiteMap } = require('./sitemap');
const { searchHistory } = require('./search');
const { cleanRules: cleanScope, ruleError: scopeError } = require('./scope');
const { cleanRules, ruleError } = require('./rules');
const { SEVERITIES } = require('./findings');
const { listSteps, LIMITS, DEFAULTS } = require('./runner');
const { CHECKS, LIMITS: ACTIVE_LIMITS, DEFAULTS: ACTIVE_DEFAULTS } = require('./active');

const BY = 'an AI tool';
const WHERE = ['req-url', 'req-header', 'req-body', 'res-status', 'res-header', 'res-body'];
const cap = (v, def, max) => Math.min(max, Math.max(1, Math.floor(Number(v)) || def));

// kit: { write, obj, RO, RW, ToolError, clip, summary(history summary) } from mcp.js
function buildToolTools({ proxy, tools, status, setSettings }, { write, obj, RO, RW, ToolError, clip, summary }) {
  const { runner, active, findings } = tools;
  const SENDS = { ...RW, openWorldHint: true };
  const settings = () => status().settings;
  const matchesHost = (host, want) => !want || host.toLowerCase().includes(String(want).toLowerCase());

  // ---------- rules ----------

  const ruleOut = (r, index) => ({ index, enabled: r.enabled, name: r.name || undefined, where: r.where, mode: r.mode, ignore_case: r.ignoreCase, find: r.find, replace: r.replace,
    only_in_scope: r.inScope, error: ruleError(r) || undefined });
  const RULE = {
    name: { type: 'string' },
    where: { type: 'string', enum: WHERE, description: 'Part to change. url and status mean the whole value, header one "Name: value" line, body the decoded text' },
    mode: { type: 'string', enum: ['text', 'regex'], description: 'Default text' },
    find: { type: 'string', description: 'Empty with a header: adds the header in replace' },
    replace: { type: 'string', description: 'Empty removes what was found. In regex mode $1 is a group' },
    ignore_case: { type: 'boolean' },
    only_in_scope: { type: 'boolean', description: 'Only change requests in scope' },
    enabled: { type: 'boolean', description: 'Default true' },
  };
  const FIELDS = { name: 'name', where: 'where', mode: 'mode', find: 'find', replace: 'replace', ignore_case: 'ignoreCase', only_in_scope: 'inScope', enabled: 'enabled' };
  const ruleIn = (a, old = {}) => {
    const r = { ...old };
    for (const [from, to] of Object.entries(FIELDS)) if (a[from] !== undefined) r[to] = a[from];
    if (!WHERE.includes(r.where)) throw new ToolError(`where has to be one of ${WHERE.join(', ')}`);
    const [clean] = cleanRules([r]);
    const bad = ruleError(clean);
    if (bad) throw new ToolError(bad);
    return clean;
  };
  // edit(list) changes a copy of the rules
  const editRules = async (edit) => {
    await setSettings((cur) => { const list = [...cleanRules(cur.replaceRules)]; edit(list); return { replaceRules: list }; });
    return { rules: cleanRules(settings().replaceRules).map(ruleOut) };
  };
  const ruleAt = (list, i) => { if (!Number.isInteger(i) || !list[i]) throw new ToolError(`No rule with index ${i}. Use list_rules to see them.`); return list[i]; };

  // ---------- runner ----------

  const RUN = {
    raw: { type: 'string', description: 'Raw HTTP request with each position marked as ⟦value⟧, e.g. "GET /item?id=⟦1⟧ HTTP/1.1\\nHost: example.com\\n\\n"' },
    https: { type: 'boolean', description: 'Default true' },
    lists: { type: 'array', description: 'Payload lists. One for each and together, one per position for paired and combinations',
      items: { type: 'object', additionalProperties: false, properties: {
        values: { type: 'array', items: { type: 'string' } },
        range: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: { type: 'integer' }, to: { type: 'integer' }, step: { type: 'integer' }, digits: { type: 'integer' } } },
        steps: { type: 'array', description: 'Changes to every payload before it is sent, in order',
          items: { type: 'object', additionalProperties: false, required: ['op'], properties: { op: { type: 'string', enum: listSteps().map((s) => s.id) }, arg: { type: 'string' } } } },
      } } },
    mode: { type: 'string', enum: ['each', 'together', 'paired', 'combinations'], description: 'each: one position at a time (default). together: same payload everywhere. paired: first with first. combinations: all with all' },
    match: { type: 'string', description: 'Text to look for in the responses' },
    match_regex: { type: 'boolean' },
    follow_redirects: { type: 'boolean', description: 'Only followed while they stay in scope' },
    concurrency: { type: 'integer', minimum: 1, maximum: LIMITS.concurrency, description: `Default ${DEFAULTS.concurrency}` },
    delay_ms: { type: 'integer', minimum: 0, maximum: LIMITS.delay, description: `Between starts, default ${DEFAULTS.delay}` },
    max_requests: { type: 'integer', minimum: 1, maximum: LIMITS.max, description: `Default ${DEFAULTS.max}` },
  };
  const runConfig = (a) => ({
    raw: String(a.raw ?? ''), scheme: a.https === false ? 'http:' : 'https:', mode: a.mode, follow: a.follow_redirects === true, match: { text: String(a.match ?? ''), regex: a.match_regex === true },
    concurrency: a.concurrency, delay: a.delay_ms, max: a.max_requests, pauseOnLimit: true,
    lists: (Array.isArray(a.lists) ? a.lists : []).map((l) => {
      const steps = Array.isArray(l?.steps) ? l.steps.map((s) => ({ op: String(s?.op), arg: String(s?.arg ?? '') })) : [];
      if (l?.range) return { type: 'range', from: l.range.from, to: l.range.to, step: l.range.step ?? 1, pad: l.range.digits ?? 0, steps };
      const values = (Array.isArray(l?.values) ? l.values : []).map(String);
      if (values.some((v) => /[\r\n]/.test(v))) throw new ToolError('A payload can\'t have a line break. Use a step such as url-decode for that.');
      return { type: 'list', text: values.length ? `${values.join('\n')}\n` : '', steps };
    }),
  });
  const runState = () => { const { state, reason, sent, count, total, by } = runner.state(); return { state, reason: reason || undefined, sent, planned: count, possible: total, started_by: by || undefined }; };

  // ---------- active checks ----------

  const activeState = () => {
    const s = active.state();
    return { enabled: s.enabled, confirmed_hosts: s.hosts, state: s.state, reason: s.reason || undefined, sent: s.sent, max_requests: s.max, new_findings: s.found, started_by: s.by || undefined,
      left_out: s.skipped.slice(0, 50) };
  };
  const IN_WINDOW = 'Only the user can do that, in the StopMyReq window under Checks, Active checks.';

  const control = (name, title, job, state) => ({
    name, description: `Pause, resume or stop ${title}. Resume only works for what an AI tool started and the user did not pause.`,
    inputSchema: obj({ action: { type: 'string', enum: ['pause', 'resume', 'stop'] } }, ['action']),
    annotations: { ...RW, title: `Control ${title}` },
    run: (a) => {
      write();
      if (a.action === 'pause') job.pause('Paused by an AI tool');
      else if (a.action === 'resume') {
        const s = job.state();
        if (s.state === 'paused' && (s.by !== BY || !s.reason)) throw new ToolError(`${s.by === BY ? 'The user paused this.' : 'The user started this.'} Only the user can resume it.`);
        job.resume();
      }
      else if (a.action === 'stop') job.stop('Stopped by an AI tool');
      else throw new ToolError('action has to be pause, resume or stop');
      return state();
    },
  });

  return [
    {
      name: 'get_scope',
      description: 'The target scope: which hosts and paths belong to the test. Runner and active checks only send to URLs in scope. Read only, the user edits the scope in the window.',
      inputSchema: obj({ url: { type: 'string', description: 'Also say if this URL is in scope' } }),
      annotations: { ...RO, title: 'Get scope' },
      run: (a) => {
        const scope = tools.scope();
        return { empty: scope.empty, rules: cleanScope(settings().scopeRules).map((r) => ({ ...r, error: scopeError(r) || undefined })),
          ...(a.url ? { url: a.url, in_scope: scope.matches(a.url) } : {}) };
      },
    },
    {
      name: 'get_site_map',
      description: 'Sites and paths seen in history, with counts per status and the ids of the newest requests.',
      inputSchema: obj({
        host: { type: 'string', description: 'Only this host (substring match)' },
        in_scope_only: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Paths to return, default 200' },
      }),
      annotations: { ...RO, title: 'Get site map' },
      run: (a) => {
        const items = [...proxy.history.values()].map((e) => proxy.histSummary(e)).filter((h) => matchesHost(h.host, a.host));
        const out = [];
        const limit = cap(a.limit, 200, 2000);
        let total = 0;
        const walk = (n) => {
          if (n.ids.length && (!a.in_scope_only || n.inScope)) {
            total++;
            if (out.length < limit) out.push({ url: n.url, requests: n.ids.length, last_status: n.status, type: n.type || undefined, in_scope: n.inScope, newest_ids: n.ids.slice(-3) });
          }
          n.children.forEach(walk);
        };
        const sites = buildSiteMap(items, tools.scope());
        sites.forEach(walk);
        return { sites: sites.map((s) => ({ site: s.name, requests: s.total, statuses: s.statuses, in_scope: s.inScope, partly_in_scope: s.partScope || undefined })).slice(0, limit), total_paths: total, paths: out };
      },
    },
    {
      name: 'search_history',
      description: 'Find text in the headers and bodies of captured requests and responses, WebSocket messages included. Returns the newest matches, oldest first.',
      inputSchema: obj({
        text: { type: 'string' },
        regex: { type: 'boolean' },
        match_case: { type: 'boolean' },
        where: { type: 'string', enum: ['headers', 'bodies', 'all'], description: 'Default all, which also looks into notes and errors' },
        host: { type: 'string', description: 'Only this host (substring match)' },
        in_scope_only: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 50' },
      }, ['text']),
      annotations: { ...RO, title: 'Search history' },
      run: async (a) => {
        if (typeof a.text !== 'string' || !a.text) throw new ToolError('Enter the text to find');
        const scope = tools.scope();
        const list = [...proxy.history.values()].filter((e) => (!a.host || matchesHost(proxy.histSummary(e).host, a.host)) && (!a.in_scope_only || scope.matches(e.url)));
        const ids = await searchHistory(list, { text: a.text, regex: a.regex === true, matchCase: a.match_case === true, where: a.where });
        const found = ids.slice(-cap(a.limit, 50, 500)).map((id) => proxy.history.get(id)).filter(Boolean);
        return { total: ids.length, requests: found.map((e) => summary(proxy.histSummary(e))) };
      },
    },

    {
      name: 'list_rules',
      description: 'Match and replace rules. They change requests and responses by themselves while they pass through, from top to bottom.',
      inputSchema: obj({}),
      annotations: { ...RO, title: 'List rules' },
      run: () => ({ rules: cleanRules(settings().replaceRules).map(ruleOut) }),
    },
    {
      name: 'add_rule',
      description: 'Add a match and replace rule at the end. It changes the traffic of the user\'s browser right away, so tell the user about it.',
      inputSchema: obj(RULE, ['where']),
      annotations: { ...RW, title: 'Add rule' },
      run: (a) => { write(); const rule = ruleIn(a); return editRules((list) => { list.push(rule); }); },
    },
    {
      name: 'update_rule',
      description: 'Change fields of a match and replace rule, or turn it on or off. Fields that are left out stay as they are.',
      inputSchema: obj({ index: { type: 'integer', description: 'From list_rules' }, ...RULE }, ['index']),
      annotations: { ...RW, idempotentHint: true, title: 'Update rule' },
      run: (a) => { write(); return editRules((list) => { list[a.index] = ruleIn(a, ruleAt(list, a.index)); }); },
    },
    {
      name: 'delete_rule',
      description: 'Delete a match and replace rule. The indexes of the rules after it go down by one.',
      inputSchema: obj({ index: { type: 'integer', description: 'From list_rules' } }, ['index']),
      annotations: { ...RW, destructiveHint: true, title: 'Delete rule' },
      run: (a) => { write(); return editRules((list) => { ruleAt(list, a.index); list.splice(a.index, 1); }); },
    },

    {
      name: 'list_findings',
      description: 'Findings of the passive and active checks, one per problem and host. They are hints: look at the requests before you call something a problem.',
      inputSchema: obj({
        host: { type: 'string', description: 'Only this host (substring match)' },
        severity: { type: 'string', enum: SEVERITIES },
        kind: { type: 'string', enum: ['passive', 'active', 'script'] },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 100' },
      }),
      annotations: { ...RO, title: 'List findings' },
      run: (a) => {
        const list = findings.list().filter((f) => matchesHost(f.host, a.host) && (!a.severity || f.severity === a.severity) && (!a.kind || f.kind === a.kind));
        return { total: list.length, findings: list.slice(0, cap(a.limit, 100, 500)).map((f) => ({ severity: f.severity, kind: f.kind, host: f.host, title: f.title, evidence: f.evidence, advice: f.advice,
          seen: f.count, urls: f.urls, request_ids: f.entries.filter((id) => proxy.history.has(id)) })) };
      },
    },

    {
      name: 'runner_preview',
      description: 'Check a Runner setup without sending anything: how many requests it makes, what the first one looks like, and if something blocks it (scope, kill switch).',
      inputSchema: obj(RUN, ['raw', 'lists']),
      annotations: { ...RO, title: 'Preview run' },
      run: (a) => { const p = runner.preview(runConfig(a)); return { positions: p.positions, planned: p.count, possible: p.total, first_request: p.first, blocked: p.blocked || undefined }; },
    },
    {
      name: 'runner_start',
      description: 'Send one request many times with different payloads. Every request and redirect has to be in scope. It pauses by itself on 429, 503 or repeated failures and stops with the kill switch. '
        + 'Returns at once, follow it with runner_results. The user sees the run in the window and can stop it.',
      inputSchema: obj({ ...RUN, replace_results: { type: 'boolean', description: 'Needed when the Runner still shows results of a run the user started' } }, ['raw', 'lists']),
      annotations: { ...SENDS, title: 'Start run' },
      run: (a) => {
        write();
        if (runner.rows.length && !runner.state().by && a.replace_results !== true) throw new ToolError('The Runner still has results of the user. Ask before you replace them, then set replace_results.');
        runner.start(runConfig(a), BY);
        return runState();
      },
    },
    {
      name: 'runner_results',
      description: 'State of the run and its result rows. Use runner_result for the text of one of them.',
      inputSchema: obj({
        status: { type: 'string', description: '"2xx", "4xx", an exact code like "404", or "error"' },
        only_matches: { type: 'boolean', description: 'Only rows where match was found' },
        since: { type: 'integer', description: 'Only rows with a larger number (for polling)' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Default 100, the newest ones' },
      }),
      annotations: { ...RO, title: 'Runner results' },
      run: (a) => {
        const st = String(a.status || '').toLowerCase();
        const rows = runner.rows.filter((r) => (!a.since || r.n > a.since) && (!a.only_matches || r.match)
          && (!st || (st === 'error' ? !!r.error : /^\dxx$/.test(st) ? String(r.status ?? '')[0] === st[0] : String(r.status) === st)));
        return { ...runState(), total: rows.length, rows: rows.slice(-cap(a.limit, 100, 1000)).map((r) => ({ n: r.n, position: r.position, payload: r.values, status: r.status, size: r.size, ms: r.ms,
          match: r.match ?? undefined, error: r.error || undefined, note: r.note || undefined })) };
      },
    },
    {
      name: 'runner_result',
      description: 'Raw request and response of one Runner result.',
      inputSchema: obj({ n: { type: 'integer' }, max_chars: { type: 'integer', minimum: 200, description: 'Limit for each text, default 20000' } }, ['n']),
      annotations: { ...RO, title: 'Runner result' },
      run: (a) => { const d = runner.detail(a.n); const max = a.max_chars || 20000; return `--- request ---\n${clip(d.request, max)}\n\n--- response ---\n${clip(d.response, max)}`; },
    },
    control('runner_control', 'the run', runner, runState),

    {
      name: 'active_checks_status',
      description: `State of the active checks, the hosts the user confirmed, and the captured requests that can be tested. ${IN_WINDOW.replace('do that', 'turn them on and confirm hosts')}`,
      inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Requests to list, default 50' } }),
      annotations: { ...RO, title: 'Active checks status' },
      run: (a) => {
        const t = active.targets();
        const confirmed = new Set(active.state().hosts);
        return { ...activeState(), checks: CHECKS.map((c) => c.id), scope_empty: t.empty, total_requests: t.items.length + t.more,
          requests: t.items.slice(0, cap(a.limit, 50, 500)).map((x) => ({ id: x.id, method: x.method, url: x.url, host_confirmed: confirmed.has(x.host), left_out_because: x.risk || undefined })) };
      },
    },
    {
      name: 'active_checks_start',
      description: 'Send a few harmless probes for captured requests to look for problems. Works only if the user turned on active checks and confirmed the host in the window, and only in scope. '
        + 'Requests that look like logout, delete or payment and methods other than GET and HEAD are always left out here. Returns at once, follow it with active_checks_status and list_findings.',
      inputSchema: obj({
        request_ids: { type: 'array', items: { type: 'integer' }, maxItems: 500 },
        checks: { type: 'array', items: { type: 'string', enum: CHECKS.map((c) => c.id) }, description: 'Default all' },
        delay_ms: { type: 'integer', minimum: ACTIVE_LIMITS.minDelay, maximum: 60000, description: `Default ${ACTIVE_DEFAULTS.delay}` },
        max_requests: { type: 'integer', minimum: 1, maximum: ACTIVE_LIMITS.max, description: `Default ${ACTIVE_DEFAULTS.max}` },
      }, ['request_ids']),
      annotations: { ...SENDS, title: 'Start active checks' },
      run: (a) => {
        write();
        const s = active.state();
        if (!s.enabled) throw new ToolError(`Active checks are off. ${IN_WINDOW.replace('do that', 'turn them on')}`);
        const ids = (Array.isArray(a.request_ids) ? a.request_ids : []).slice(0, 500);
        for (const id of ids) {
          const e = proxy.history.get(id);
          if (!e || e.kind !== 'http') throw new ToolError(`No HTTP request with id ${id}`);
          const { host } = new URL(e.url);
          if (!s.hosts.includes(host)) throw new ToolError(`The user has not confirmed yet that ${host} may be tested. ${IN_WINDOW}`);
        }
        // careful stays empty: requests with a warning have to be picked by the user
        active.start({ ids, careful: [], checks: Array.isArray(a.checks) ? a.checks : undefined, delay: a.delay_ms, max: a.max_requests }, BY);
        return activeState();
      },
    },
    control('active_checks_control', 'the active checks', active, activeState),
  ];
}

module.exports = { buildToolTools };
