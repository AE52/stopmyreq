// Commands of the traffic features (scope, site map, ...) for the UI. main.js passes unknown commands on to these.
const { Scope, cleanRules, ruleError, ruleFromUrl, sameRule } = require('./scope');
const { buildSiteMap } = require('./sitemap');
const R = require('./raw');
const rules = require('./rules');
const { searchHistory } = require('./search');

// app: { proxy, settings(), setSettings(patch) }
function trafficCommands({ proxy, settings, setSettings }) {
  let searchRun = 0;
  return {
    // Ids of requests that contain a text. ids: only look at these. A new full search stops the one before (null).
    historySearch: ({ query, ids }) => {
      const run = ids ? searchRun : ++searchRun;
      const list = ids ? ids.map((i) => proxy.history.get(i)).filter(Boolean) : [...proxy.history.values()];
      return searchHistory(list, query, () => run !== searchRun);
    },
    annotate: ({ id, note, color }) => proxy.annotate(id, { note, color }),

    messages: ({ id }) => proxy.messages(id),
    message: ({ id, n }) => proxy.message(id, n),
    sendMessage: ({ id, dir, binary, text }) => proxy.sendMessage(id, { dir, binary, text }),

    siteMap: () => buildSiteMap([...proxy.history.values()].map((e) => proxy.histSummary(e)), proxy.scope),

    // Check rules that are being edited: errors per rule, how much of history they cover, optionally one URL
    scopeCheck: ({ rules, url }) => {
      const scope = new Scope(rules);
      let hits = 0;
      for (const e of proxy.history.values()) if (scope.matches(e.url)) hits++;
      return { errors: cleanRules(rules).map(ruleError), empty: scope.empty, hits, total: proxy.history.size, match: url ? scope.matches(url) : null };
    },
    scopeSet: ({ rules }) => {
      const list = cleanRules(rules);
      const bad = list.map(ruleError).find(Boolean);
      if (bad) throw new Error(bad);
      return setSettings({ scopeRules: list });
    },
    // Add the host (or host and path) of a URL as a rule. Returns false when it was there already.
    scopeAdd: async ({ url, include = true, path = false }) => {
      const rule = ruleFromUrl(url, { include, path });
      const old = cleanRules(settings().scopeRules);
      if (old.some((r) => r.enabled && sameRule(r, rule))) return false;
      await setSettings({ scopeRules: [...old.filter((r) => !sameRule(r, rule)), rule] });
      return true;
    },

    replaceSet: ({ rules: list }) => {
      const clean = rules.cleanRules(list);
      const bad = clean.map(rules.ruleError).find(Boolean);
      if (bad) throw new Error(bad);
      return setSettings({ replaceRules: clean });
    },
    // Try rules that are being edited on a recorded request, without sending anything
    replaceTest: ({ rules: list, id }) => {
      const errors = rules.cleanRules(list).map(rules.ruleError);
      const e = proxy.history.get(id);
      if (!e) return { errors, sample: null };
      const replacer = new rules.Replacer(list);
      const o = e.origReq || { method: e.method, url: e.url, headers: e.reqHeaders, body: e.reqBody, truncated: e.reqTruncated };
      const p = e.origRes || { status: e.status, statusText: e.statusText, headers: e.resHeaders, body: e.resBody, truncated: e.resTruncated };
      const scoped = proxy.scope.matches(o.url);
      const req = replacer.request(o, scoped);
      const answered = p.status != null && e.kind === 'http';
      const canBody = answered && replacer.wantsResponseBody(scoped, { method: o.method, ...p });
      const res = answered ? replacer.response(canBody ? p : { ...p, body: null }, scoped) : null;
      if (res && !canBody) res.body = p.body;
      const showReq = (m) => R.buildRawRequest({ ...m, body: R.bodyForDisplay(m.body, m.headers, o.truncated) });
      const showRes = (m) => R.buildRawResponse({ ...m, body: R.bodyForDisplay(m.body, m.headers, p.truncated) });
      return {
        errors,
        sample: {
          id, method: o.method, url: o.url, inScope: scoped, hits: [...(req?.hits || []), ...(res?.hits || [])],
          request: { before: showReq(o), after: req ? showReq({ ...o, ...req }) : null },
          response: answered ? { before: showRes(p), after: res ? showRes(res) : null } : null,
        },
      };
    },
  };
}

module.exports = { trafficCommands };
