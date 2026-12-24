// Commands of the traffic features (scope, site map, ...) for the UI. main.js passes unknown commands on to these.
const { Scope, cleanRules, ruleError, ruleFromUrl, sameRule } = require('./scope');
const { buildSiteMap } = require('./sitemap');

// app: { proxy, settings(), setSettings(patch) }
function trafficCommands({ proxy, settings, setSettings }) {
  return {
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
  };
}

module.exports = { trafficCommands };
