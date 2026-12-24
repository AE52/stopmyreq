// Commands of the tool screens. Keeps main.js small: it only passes unknown commands here.
const path = require('path');
const { RepeaterStore } = require('./repeater');
const { diff } = require('./diff');
const { runChain, listOps } = require('./convert');

class Tools {
  // { dir, proxy }
  constructor(ctx) {
    this.ctx = ctx;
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

  // Before quit
  close() {
    this.repeater.flush();
  }
}

module.exports = { Tools };
