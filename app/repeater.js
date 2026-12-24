// Repeater tabs: named requests with their send history, kept in one JSON file.
const fs = require('fs');

const MAX_TABS = 50;
const MAX_SENDS = 50;                  // per tab
const MAX_RESPONSE = 256 * 1024;       // characters kept per response
const MAX_TOTAL = 8 * 1024 * 1024;     // characters kept in all tabs together
const SAVE_DELAY = 600;
const BLANK = 'GET / HTTP/1.1\nHost: example.com\nAccept: */*\n\n';
const CUT_NOTE = '\n\n[... truncated]';

const str = (v, max) => String(v ?? '').slice(0, max);
const sendSize = (s) => s.raw.length + s.response.length;
const num = (v) => (Number.isFinite(v) ? v : null);

// Tabs from a file. Project files can come from someone else, so take only what has the right type.
function readTabs(d) {
  return (Array.isArray(d?.tabs) ? d.tabs : []).filter((t) => typeof t?.raw === 'string').slice(0, MAX_TABS).map((t) => {
    const sends = (Array.isArray(t.sends) ? t.sends : []).filter((s) => typeof s?.raw === 'string' && typeof s.response === 'string').slice(-MAX_SENDS)
      .map((s) => ({ raw: s.raw, scheme: s.scheme === 'http:' ? 'http:' : 'https:', response: s.response.slice(0, MAX_RESPONSE + CUT_NOTE.length),
        status: Number.isInteger(s.status) ? s.status : null, ms: num(s.ms), size: num(s.size), error: !!s.error, ts: num(s.ts) ?? 0 }));
    const pos = Number.isInteger(t.pos) ? Math.min(Math.max(0, t.pos), sends.length) : sends.length;
    return { name: typeof t.name === 'string' ? t.name.slice(0, 80) : '', raw: t.raw, scheme: t.scheme === 'http:' ? 'http:' : 'https:',
      follow: !!t.follow, sends, pos, draft: typeof t.draft === 'string' ? t.draft : null };
  });
}

class RepeaterStore {
  constructor(file) {
    this.file = file;
    this.tabs = [];
    this.active = null;
    this.seq = 0;
    this.timer = null;
    this.load();
    if (!this.tabs.length) this.add();
  }

  // ---------- file ----------

  load() {
    if (!this.file) return;
    let d;
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
      // Keep a damaged file, so a later save does not wipe what is left of it
      if (e.code !== 'ENOENT') { try { fs.renameSync(this.file, `${this.file}.bad`); } catch {} }
      return;
    }
    this.use(d);
  }

  // Ids go on counting, so an answer that is still on its way can't end up in another tab
  use(d) {
    this.tabs = readTabs(d).map((t) => ({ id: ++this.seq, ...t }));
    this.active = (this.tabs[d?.active] || this.tabs[0])?.id ?? null;
    this.trim();
  }

  // All tabs with their sends, for the file and for projects
  data() {
    return { version: 1, active: this.tabs.findIndex((t) => t.id === this.active), tabs: this.tabs.map(({ id, ...t }) => t) };
  }

  text() { return JSON.stringify(this.data()); }

  // Tabs of an opened project instead of the current ones
  replace(d) {
    this.use(d);
    if (!this.tabs.length) this.add();
    this.touch();
    return this.state();
  }

  touch() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.save(), SAVE_DELAY);
    this.timer.unref?.();
  }

  // Written in the background while the app runs, flush() is for quitting
  async save() {
    this.timer = null;
    if (this.saving) return this.touch();
    this.saving = true;
    const tmp = `${this.file}.tmp`;
    try {
      await fs.promises.writeFile(tmp, this.text(), { mode: 0o600 });
      if (!this.closed) await fs.promises.rename(tmp, this.file);
    } catch (e) { console.warn('Could not save Repeater tabs:', e.message); }
    this.saving = false;
  }

  // Requests can hold cookies and tokens, so only this user may read the file
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.closed = true;
    if (!this.file) return;
    const tmp = `${this.file}.quit`;
    fs.writeFileSync(tmp, this.text(), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // ---------- tabs ----------

  get(id) {
    const t = this.tabs.find((x) => x.id === id);
    if (!t) throw new Error('This Repeater tab is closed');
    return t;
  }

  // What the window needs to draw one tab. Response text only for the send on screen.
  view(t) {
    const cur = t.sends[t.pos];
    return {
      id: t.id, name: t.name, raw: t.raw, scheme: t.scheme, follow: t.follow, pos: t.pos, count: t.sends.length,
      hasNext: t.pos < t.sends.length - 1 || (t.pos < t.sends.length && t.draft != null),
      current: cur ? { ...cur } : null, hasPrevResponse: t.pos > 0 && t.pos < t.sends.length,
    };
  }

  state() {
    return { active: this.active, tabs: this.tabs.map((t) => ({ id: t.id, name: t.name, raw: t.raw.slice(0, 2000) })), tab: this.view(this.get(this.active)) };
  }

  add({ raw = BLANK, scheme = 'https:', name = '', follow = false } = {}) {
    if (this.tabs.length >= MAX_TABS) throw new Error(`Close a tab first, ${MAX_TABS} is the limit`);
    const t = { id: ++this.seq, name: str(name, 80), raw: String(raw), scheme: scheme === 'http:' ? 'http:' : 'https:',
      follow: !!follow, sends: [], pos: 0, draft: null };
    this.tabs.push(t);
    this.active = t.id;
    this.touch();
    return this.state();
  }

  duplicate(id) {
    const { raw, scheme, name, follow } = this.get(id);
    return this.add({ raw, scheme, follow, name: name && `${name} copy` });
  }

  select(id) {
    this.active = this.get(id).id;
    this.touch();
    return this.state();
  }

  update(id, patch) {
    const t = this.get(id);
    if (typeof patch.raw === 'string') t.raw = patch.raw;
    if (patch.name != null) t.name = str(patch.name, 80).trim();
    if (patch.scheme) t.scheme = patch.scheme === 'http:' ? 'http:' : 'https:';
    if (patch.follow != null) t.follow = !!patch.follow;
    this.touch();
  }

  close(id) {
    const i = this.tabs.indexOf(this.get(id));
    this.tabs.splice(i, 1);
    if (!this.tabs.length) return this.add();
    if (this.active === id) this.active = this.tabs[Math.min(i, this.tabs.length - 1)].id;
    this.touch();
    return this.state();
  }

  // ---------- send history ----------

  // { raw, scheme, response, status, ms, size, error }
  record(id, s) {
    const t = this.get(id);
    let response = String(s.response ?? '');
    if (response.length > MAX_RESPONSE) response = response.slice(0, MAX_RESPONSE) + CUT_NOTE;
    t.sends.push({ raw: String(s.raw), scheme: s.scheme === 'http:' ? 'http:' : 'https:', response, status: s.status || null,
      ms: s.ms ?? null, size: s.size ?? null, error: !!s.error, ts: Date.now() });
    // If the text changed while waiting for the answer, keep that text as the draft
    if (t.raw !== s.raw) t.draft = t.raw;
    else t.draft = null;
    t.raw = String(s.raw);
    if (t.sends.length > MAX_SENDS) t.sends.shift();
    t.pos = t.sends.length - 1;
    this.trim();
    this.touch();
    return this.view(t);
  }

  // Oldest sends go first, the newest one in each tab stays
  trim() {
    let total = 0;
    for (const t of this.tabs) for (const s of t.sends) total += sendSize(s);
    while (total > MAX_TOTAL) {
      let from = null;
      for (const t of this.tabs) if (t.sends.length > 1 && (!from || t.sends[0].ts < from.sends[0].ts)) from = t;
      if (!from) return;
      total -= sendSize(from.sends.shift());
      from.pos = Math.max(0, from.pos - 1);
    }
  }

  // dir -1 or 1. Text that was not sent yet waits at the end of the history.
  step(id, dir) {
    const t = this.get(id);
    const to = t.pos + (dir < 0 ? -1 : 1);
    const last = t.draft == null && t.pos < t.sends.length ? t.sends.length - 1 : t.sends.length;
    if (to < 0 || to > last) return this.view(t);
    if (t.raw !== t.sends[t.pos]?.raw) t.draft = t.raw;
    t.pos = to;
    const s = t.sends[to];
    if (s) { t.raw = s.raw; t.scheme = s.scheme; } else if (t.draft != null) { t.raw = t.draft; t.draft = null; }
    this.touch();
    return this.view(t);
  }

  // The last two responses up to the one on screen, for Compare
  pair(id) {
    const t = this.get(id);
    const b = t.sends[t.pos];
    const a = t.sends[t.pos - 1];
    if (!a || !b) throw new Error('Send the request at least twice first');
    return { a: { label: `Send ${t.pos}`, text: a.response }, b: { label: `Send ${t.pos + 1}`, text: b.response } };
  }
}

module.exports = { RepeaterStore, MAX_SENDS, MAX_RESPONSE, MAX_TOTAL };
