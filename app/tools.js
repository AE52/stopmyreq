// Commands of the tool screens. Keeps main.js small: it only passes unknown commands here.
const path = require('path');
const { RepeaterStore } = require('./repeater');
const { diff } = require('./diff');
const { runChain, listOps } = require('./convert');
const { FindingStore, toHtml, toJson } = require('./findings');
const { PassiveChecks } = require('./passive');

class Tools {
  // { dir, proxy, settings, version, send(msg), saveFile({ title, name, ext, text }) }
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
    };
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
    this.repeater.flush();
  }
}

module.exports = { Tools };
