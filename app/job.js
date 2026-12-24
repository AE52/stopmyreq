// Runs many small tasks: a few at a time, with a gap between starts, and with pause and stop.
const { EventEmitter } = require('events');

class Job extends EventEmitter {
  // next() returns the next task or undefined. work(task, signal) does it.
  constructor({ next, work, concurrency = 1, delay = 0 }) {
    super();
    Object.assign(this, { next, work, concurrency, delay });
    this.state = 'running'; // running, paused, done, stopped
    this.reason = '';
    this.ctrl = new AbortController();
    this.nextAt = 0;
    this.wake = new Set();
    this.ended = Promise.all(Array.from({ length: concurrency }, () => this.lane())).then(() => {
      if (this.state !== 'stopped') this.state = 'done';
      this.emit('change');
    });
  }

  get active() { return this.state === 'running' || this.state === 'paused'; }

  set(state, reason = '') {
    this.state = state;
    this.reason = reason;
    for (const fn of [...this.wake]) fn();
    this.emit('change');
  }

  pause(reason) { if (this.state === 'running') this.set('paused', reason); }
  resume() { if (this.state === 'paused') this.set('running'); }
  // Also cuts requests that are on their way
  stop(reason) {
    if (!this.active) return;
    this.set('stopped', reason);
    this.ctrl.abort();
  }

  // Until the time is over or the state changes
  sleep(ms) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { clearTimeout(timer); this.wake.delete(done); resolve(); };
      this.wake.add(done);
      if (ms != null) timer = setTimeout(done, ms);
    });
  }

  // Waits for this lane's turn. False when the job is over.
  async turn() {
    for (;;) {
      if (this.state === 'stopped') return false;
      const wait = this.nextAt - Date.now();
      if (this.state === 'paused') await this.sleep();
      else if (wait > 0) await this.sleep(wait);
      else { this.nextAt = Date.now() + this.delay; return true; }
    }
  }

  async lane() {
    await null; // let the caller add listeners first
    while (await this.turn()) {
      const task = this.next();
      if (task === undefined) return;
      try { await this.work(task, this.ctrl.signal); }
      catch (e) { this.stop(e.message); }
    }
  }
}

module.exports = { Job };
