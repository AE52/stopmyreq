// Runs work that depends on a user's regex with a time limit. A slow pattern would block the whole app, kill switch included.
const vm = require('vm');

const ctx = vm.createContext(Object.create(null));
const script = new vm.Script('fn()');

function guarded(fn, ms = 500) {
  const outer = ctx.fn;
  ctx.fn = fn;
  try { return script.runInContext(ctx, { timeout: ms }); }
  catch (e) {
    if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw Object.assign(new Error('The pattern took too long'), { slow: true });
    throw e;
  } finally { ctx.fn = outer; }
}

module.exports = { guarded };
