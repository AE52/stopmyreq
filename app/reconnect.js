// Connections a browser opened before the system proxy was on go past StopMyReq. This finds them, and closes them by
// ending the browser's network process: Chromium starts a new one at once, and the pages stay open.
// The cost is real (downloads, uploads, calls, cookies that are not on disk), so it only runs when the user asks for it.
const { BROWSERS, canReconnect } = require('./browsers');

const nameOf = (id) => BROWSERS.find((b) => b.id === id)?.name || id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Reconnect {
  // system: see system.js. settings(): current settings. proxyOn(): the system proxy points here.
  // frozen(): number of paused processes. handsOff: never look at or touch a process.
  constructor({ system, settings, proxyOn, frozen, handsOff = false, onChange = () => {}, settleMs = 3000, pollMs = 100, restartMs = 5000 }) {
    Object.assign(this, { system, settings, proxyOn, frozen, handsOff, onChange, settleMs, pollMs, restartMs });
    this.old = new Map(); // connection -> { pid, browser }
    this.busy = null;
    this.round = 0;
  }

  ids() { return (this.settings().browsers || []).filter(canReconnect); }

  // Why it can't run now, or ''
  blocked() {
    if (this.handsOff) return 'Reconnecting is off in this test run';
    if (this.settings().kill) return 'Release the kill switch first';
    if (this.frozen()) return 'The network process is still paused';
    if (!this.proxyOn()) return 'Turn on the system proxy first';
    if (!this.ids().length) return 'None of the browsers you picked can be reconnected';
    return '';
  }

  status() {
    return { count: this.old.size, browsers: [...new Set([...this.old.values()].map((c) => nameOf(c.browser)))] };
  }

  async connections() {
    const ids = this.ids();
    const pids = ids.length ? await this.system.networkPids(ids) : [];
    const browser = new Map(pids.map((p) => [p.pid, p.browser]));
    const list = pids.length ? await this.system.openConnections(pids.map((p) => p.pid)) : [];
    return new Map(list.map((c) => [c.key, { pid: c.pid, browser: browser.get(c.pid) }]));
  }

  // Remembers what is open now. Call it when the proxy was turned on. Browsers need a moment to notice that.
  // Only these connections count later: a direct one opened afterwards is meant to be (an excluded host, a VPN extension).
  async watch() {
    const round = ++this.round;
    this.#set(new Map());
    if (this.handsOff || !this.proxyOn()) return;
    await sleep(this.settleMs);
    if (round !== this.round || !this.proxyOn()) return;
    const now = await this.connections();
    if (round === this.round) this.#set(now);
  }

  // Forgets the ones that are closed by now
  async check() {
    if (this.handsOff || !this.old.size || this.busy) return;
    const round = this.round;
    const list = await this.system.openConnections([...new Set([...this.old.values()].map((c) => c.pid))]);
    if (round !== this.round) return;
    const open = new Set(list.map((c) => c.key));
    this.#set(new Map([...this.old].filter(([key]) => open.has(key))));
  }

  #set(map) {
    const changed = map.size !== this.old.size;
    this.old = map;
    if (changed) this.onChange();
  }

  run() {
    this.busy ||= this.#run().finally(() => { this.busy = null; });
    return this.busy;
  }

  async #run() {
    const why = this.blocked();
    if (why) throw new Error(why);
    const ids = this.ids();
    // Asked again right before each signal: the kill switch may be pressed meanwhile
    const { ended, paused } = await this.system.endNetwork(ids, { allowed: () => !this.blocked() });
    if (!ended.length) throw new Error(this.blocked() || (paused ? 'The network process is paused, so it was left alone' : 'None of the browsers you picked is running'));
    const gone = new Set(ended.map((p) => p.pid));
    this.#set(new Map([...this.old].filter(([, c]) => !gone.has(c.pid))));
    // Wait for the new process, so that a kill switch pressed now finds it (see applySettings)
    let missing = ended;
    for (const end = Date.now() + this.restartMs; missing.length && Date.now() < end;) {
      await sleep(this.pollMs);
      const now = await this.system.networkPids(ids);
      const fresh = now.filter((p) => !gone.has(p.pid));
      missing = [...new Set(ended.map((p) => p.browser))].filter((b) => fresh.filter((p) => p.browser === b).length < ended.filter((p) => p.browser === b).length);
    }
    return { browsers: [...new Set(ended.map((p) => nameOf(p.browser)))], restarted: !missing.length };
  }
}

module.exports = { Reconnect };
