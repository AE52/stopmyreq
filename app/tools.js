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
const { Scope } = require('./scope');
const { Scripts } = require('./scripts');

const MAX_FILE = 10 * 1024 * 1024;

class Tools {
  // { dir, proxy, settings, version, send(msg), saveFile({ title, name, ext, text }), openFile({ title, max }),
  //   setSettings(patch), createRunner: see scripts.js }
  constructor(ctx) {
    this.ctx = ctx;
    const { proxy } = ctx;
    const findings = this.findings = new FindingStore();
    findings.on('change', () => ctx.send?.({ type: 'findings', count: findings.map.size }));
    const passive = this.passive = new PassiveChecks(findings, {
      lookup: (id) => proxy.history.get(id), enabled: () => ctx.settings?.passiveChecks !== false,
    });
    // Runs after a response is stored, so the browser never waits for it
    proxy.on('history', (items) => { for (const h of items) if (h.done) passive.add(proxy.history.get(h.id)); });
    let pending = null; // of a project that is being opened
    proxy.on('history-clear', () => { passive.reset(proxy.history.values(), pending); pending = null; });
    const scripts = this.scripts = new Scripts({
      settings: ctx.settings || {}, setSettings: ctx.setSettings || (async (p) => { Object.assign(ctx.settings, p); }), scope: () => this.scope(),
      findings, lookup: (id) => proxy.history.get(id), createRunner: ctx.createRunner || (() => { throw new Error('Scripts can only run in the app'); }),
    });
    scripts.on('change', () => ctx.send?.({ type: 'scripts', ...scripts.summary() }));
    proxy.scripts = scripts;
    // Parts of a project file that live in this process. Repeater, Runner and Token test are stored by the window.
    this.sections = {
      findings: {
        get: () => ({ items: findings.list(), pending: passive.pending(proxy.history.values()) }),
        set: (d) => {
          findings.replace(d?.items);
          pending = Array.isArray(d?.pending) ? new Set(d.pending) : null;
        },
      },
      scripts: scripts.section,
    };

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
      rtData: () => repeater.data(),
      rtReplace: (m) => repeater.replace(m.data),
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
      scriptsState: (m) => scripts.state(m.after),
      scriptSave: (m) => scripts.save(m),
      scriptEnable: (m) => scripts.enable(m.id, m.on),
      scriptRemove: (m) => scripts.remove(m.id),
      scriptMove: (m) => scripts.move(m.id, m.by),
      scriptTest: (m) => scripts.test({ script: m.script, id: m.request }),
      scriptClearLog: () => scripts.clearLog(),
    };
  }

  // The rules can change at any time, so build the scope again when they do
  scope() {
    const rules = this.ctx.settings?.scopeRules;
    if (!this.scopeNow || this.scopeRules !== rules) { this.scopeRules = rules; this.scopeNow = new Scope(rules || []); }
    return this.scopeNow;
  }

  // Kill switch and quit: end everything that sends on its own
  stopAll(reason) {
    this.runner.stop(reason);
    this.tokens.stop(reason);
    this.active.stop(reason);
  }

  // Before another project takes over: nothing goes on sending, and permissions given for hosts are not carried over
  projectOpening() {
    this.stopAll('Another project was opened');
    this.active.setEnabled(false);
    this.runner.clear();
    this.runner.tell(true);
    this.tokens.clear();
    return this.scripts.allOff(); // before the scope of the other project applies
  }

  has(cmd) { return Object.hasOwn(this.cmds, cmd); }
  handle(msg) { return this.cmds[msg.cmd](msg); }

  async repeaterSend({ id, raw, scheme, follow }) {
    this.repeater.update(id, { raw, scheme, follow });
    if (this.ctx.settings?.kill) throw new Error('The kill switch is on. Release it to send requests.');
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
    this.scripts.close();
    this.repeater.flush();
  }
}

module.exports = { Tools };
