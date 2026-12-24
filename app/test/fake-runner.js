// Stand-in for the closed script process (script-window.js) in tests without Electron. It runs the real worker code in a
// vm context. That is no wall, but the scripts in these tests are ours. A call that loops never answers, like in the app.
const vm = require('vm');
const { workerSource } = require('../script-code');

function fakeRunner({ readyMs = 0, crash } = {}) {
  const made = [];
  const createRunner = (onGone) => {
    const workers = new Map();
    let gone = false;
    const end = () => { if (!gone) { gone = true; onGone(); } };
    const never = new Promise(() => {});
    const go = (fn) => { try { fn(); return true; } catch (e) { if (e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return false; throw e; } };
    const box = {
      calls: 0,
      alive: () => !gone,
      ready: new Promise((r) => { setTimeout(r, readyMs, true); }),
      load: (id, code) => {
        let answer;
        const x = { done: null, ctx: null };
        const got = new Promise((r) => { x.done = r; });
        const ctx = x.ctx = vm.createContext({});
        ctx.postMessage = (text) => { x.done?.(text); x.done = null; };
        ctx.addEventListener = (_t, fn) => { answer = fn; };
        ctx.fetch = ctx.setTimeout = () => {};
        try {
          if (!go(() => vm.runInContext(`var self = globalThis; ${workerSource(code)}`, ctx, { timeout: 100 }))) return never;
        } catch (e) {
          const line = Number(String(e.stack).match(/evalmachine\.<anonymous>:(\d+)/)?.[1]);
          return Promise.resolve(JSON.stringify({ error: `${e.name}: ${e.message}`, line }));
        }
        x.fire = (text) => { ctx.fireNow = () => answer({ data: text }); return go(() => vm.runInContext('fireNow()', ctx, { timeout: 100 })); };
        workers.set(id, x);
        return got;
      },
      call: (id, text) => {
        box.calls++;
        if (crash?.(id, text)) { setTimeout(end, 5); return never; }
        const x = workers.get(id);
        const got = new Promise((r) => { x.done = r; });
        return x.fire(text) ? got : never;
      },
      unload: (id) => { workers.delete(id); },
      kill: end,
    };
    made.push(box);
    return box;
  };
  return { createRunner, made };
}

module.exports = { fakeRunner };
