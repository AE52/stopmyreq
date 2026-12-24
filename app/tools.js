// Commands of the tool screens. Keeps main.js small: it only passes unknown commands here.
const path = require('path');
const { RepeaterStore } = require('./repeater');
const { diff } = require('./diff');
const { runChain, listOps } = require('./convert');
const { FindingStore, toHtml, toJson } = require('./findings');
const { PassiveChecks } = require('./passive');
const { Gate } = require('./send');
const { Runner, listSteps } = require('./runner');
const { TokenCollector } = require('./tokens');
const { analyse } = require('./randomness');
const { ActiveChecks } = require('./active');

// Without the scope module nothing is in scope, so nothing that needs it can run
let Scope = null;
try { ({ Scope } = require('./scope')); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
const NO_SCOPE = { empty: true, matches: () => false };
const MAX_FILE = 10 * 1024 * 1024;

class Tools {
  // { dir, proxy, settings, version, send(msg), saveFile({ title, name, ext, text }), openFile({ title, max }) }
  constructor(ctx) {
    this.ctx = ctx;
    const { proxy } = ctx;
    const findings = this.findings = new FindingStore();
    findings.on('change', () => ctx.send?.({ type: 'findings' }));
    const passive = this.passive = new PassiveChecks(findings, {
      lookup: (id) => proxy.history.get(id), enabled: () => ctx.settings?.passiveChecks !== false,
    });
    // Runs after a response is stored, so the browser never waits for it
    proxy.on('history', (items) => { for (const h of items) if (h.done) passive.add(proxy.history.get(h.id)); });

    const repeater = this.repeater = new RepeaterStore(path.join(ctx.dir, 'repeater.json'));
    const gate = this.gate = new Gate({ scope: () => this.scope(), killed: () => !!ctx.settings?.kill });
    const runner = this.runner = new Runner({ gate });
    runner.on('change', (data) => ctx.send?.({ type: 'runner', data }));

    const tokens = this.tokens = new TokenCollector({ gate });
    tokens.on('change', (data) => ctx.send?.({ type: 'tokens', data }));

    const active = this.active = new ActiveChecks({ gate, store: findings, lookup: (id) => proxy.history.get(id), entries: () => proxy.history.values() });
    active.on('change', (data) => ctx.send?.({ type: 'active', data }));

    this.cmds = {
      rtState: () => repeater.state(),
      rtAdd: (m) => repeater.add(m.tab),
      rtDuplicate: (m) => repeater.duplicate(m.id),
      rtSelect: (m) => repeater.select(m.id),
      rtUpdate: (m) => repeater.update(m.id, m.patch),
      rtClose: (m) => repeater.close(m.id),
      rtStep: (m) => repeater.step(m.id, m.dir),
      rtPair: (m) => repeater.pair(m.id),
      rtSend: (m) => this.repeaterSend(m),
      diff: (m) => diff(m.a, m.b, m.mode === 'word' ? 'word' : 'line'),
      convert: (m) => runChain(m.input, m.steps),
      convertOps: () => listOps(),
      findings: () => ({ items: findings.list(), dropped: findings.dropped, checked: passive.checked, skipped: passive.skipped }),
      clearFindings: () => findings.clear(),
      exportFindings: (m) => this.exportFindings(m.format, m.ids),
      runnerState: () => ({ ...runner.state(), rows: runner.rows, steps: listSteps() }),
      runnerPreview: (m) => runner.preview(m.cfg),
      runnerStart: (m) => runner.start(m.cfg),
      runnerPause: () => runner.pause(),
      runnerResume: () => runner.resume(),
      runnerStop: () => runner.stop(),
      runnerClear: () => runner.clear(),
      runnerDetail: (m) => runner.detail(m.n),
      runnerFile: async () => {
        const f = await ctx.openFile({ title: 'Choose a payload file', max: MAX_FILE });
        return f && runner.addFile(f.name, f.text);
      },
      tokenState: () => tokens.state(),
      tokenFind: (m) => tokens.find(m.cfg),
      tokenStart: (m) => tokens.start(m.cfg),
      tokenPause: () => tokens.pause(),
      tokenResume: () => tokens.resume(),
      tokenStop: () => tokens.stop(),
      tokenList: () => tokens.tokens,
      tokenTest: (m) => analyse(m.list ?? tokens.tokens),
      activeState: () => active.state(),
      activeEnable: (m) => active.setEnabled(m.on === true),
      activeConfirm: (m) => active.confirm(m.host, m.allowed),
      activeTargets: () => active.targets(),
      activeStart: (m) => active.start(m.opts),
      activePause: () => active.pause(),
      activeResume: () => active.resume(),
      activeStop: () => active.stop(),
    };
  }

  // The rules can change at any time, so build the scope again when they do
  scope() {
    const rules = this.ctx.settings?.scopeRules;
    if (!Scope) return NO_SCOPE;
    if (!this.scopeNow || this.scopeRules !== rules) { this.scopeRules = rules; this.scopeNow = new Scope(rules || []); }
    return this.scopeNow;
  }

  // Kill switch and quit: end everything that sends on its own
  stopAll(reason) {
    this.runner.stop(reason);
    this.tokens.stop(reason);
    this.active.stop(reason);
  }

  has(cmd) { return Object.hasOwn(this.cmds, cmd); }
  handle(msg) { return this.cmds[msg.cmd](msg); }

  async repeaterSend({ id, raw, scheme, follow }) {
    this.repeater.update(id, { raw, scheme, follow });
    let result;
    try {
      const r = await this.ctx.proxy.repeat(raw, scheme, follow);
      result = { response: r.raw, ms: r.ms, size: r.size, status: Number(r.raw.match(/^HTTP\/\S+\s+(\d{3})/m)?.[1]) || null };
    } catch (e) {
      result = { response: `[error] ${e.message}`, error: true };
    }
    return this.repeater.record(id, { raw, scheme, ...result });
  }

  exportFindings(format, ids) {
    const want = new Set(ids);
    const list = this.findings.list().filter((f) => !ids || want.has(f.id));
    const ext = format === 'json' ? 'json' : 'html';
    const text = (ext === 'json' ? toJson : toHtml)(list, this.ctx.version);
    return this.ctx.saveFile({ title: 'Export findings', name: 'stopmyreq-findings', ext, text }).then((path) => path && { path, count: list.length });
  }

  // Before quit
  close() {
    this.stopAll('The app is closing');
    this.repeater.flush();
  }
}

module.exports = { Tools };
