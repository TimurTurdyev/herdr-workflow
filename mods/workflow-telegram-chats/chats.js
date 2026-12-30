import { checking, exec, hc, home, panes, pickFolder, shared, spaces, terminals } from "herdr";

const tool = () => home() + "/.local/bin/workflow-chat";
const quote = s => "'" + s.split("'").join("'\"'\"'") + "'";
const nameOK = s => typeof s === "string" && /^[a-z0-9][a-z0-9_-]{0,23}$/.test(s);
const validDir = s => typeof s === "string" && s.startsWith("/") && s !== "/" && s !== home()
  && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(s);
const starting = new Map();
const TIMEOUTS = { bind: 300000, revoke: 10000, start: 25000 };
const OUTCOMES = {
  bind: { 0: "bound", 2: "cancelled", 3: "occupied", 4: "conflict" },
  revoke: { 0: "revoked" },
  start: { 0: null },
};

export function project() {
  if (checking() || shared("names.hidden") === true) return { key: "private" };
  const space = spaces().find(s => s.active);
  if (space?.machine !== null) return { key: "remote" };
  const all = panes();
  const first = space.tabs.map(t => all.find(p => p.tab === t.id && p.terminal)).find(Boolean);
  const cwd = first?.cwd;
  return { key: JSON.stringify([space.id, cwd]), space: space.id, dir: validDir(cwd) ? cwd : null };
}

const SERVICES = ["setup", "ready", "offline", "busy", "locked", "expired"];

function rows(result) {
  if (result.code !== 0) throw Error();
  const { service, chats, reserved = [] } = JSON.parse(result.stdout);
  if (!Array.isArray(reserved) || !reserved.every(nameOK)) throw Error();
  if (!SERVICES.includes(service) || !Array.isArray(chats)) throw Error();
  const seen = new Set();
  const list = chats.map(({ name, state, messages, last_utc, access }) => {
    if (!nameOK(name) || seen.has(name) || typeof access !== "boolean") throw Error();
    seen.add(name);
    if (["idle", "partial", "unstarted"].includes(state)) {
      if (!Number.isSafeInteger(messages) || messages < 0 || (state === "unstarted" && messages)) throw Error();
      if (messages ? typeof last_utc !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(last_utc) : last_utc !== null) throw Error();
    } else if (!["hidden", "busy", "unavailable", "linked"].includes(state) || messages !== null || last_utc !== null) {
      throw Error();
    }
    return { name, state, messages, last_utc, access };
  });
  return { service, list, reserved: new Set(reserved) };
}

async function probe() {
  try {
    const r = await exec(tool(), ["version"], { cwd: "/", timeout: 5000 });
    if (r.code === 0 && r.stdout.trim() === "workflow-chat 2") return null;
  } catch {}
  const r = await exec("/bin/sh", ["-c", 'test -e "$1" || test -L "$1"', "sh", tool()], { cwd: "/", timeout: 3000 });
  return r.code === 1 ? "missing" : "broken";
}

function running(key) {
  const prior = starting.get(key);
  if (!prior) return false;
  return Date.now() < prior.until || terminals().some(t => t.state === "live" && t.labels?.["herdr.tab"] === prior.id);
}

export class Chats {
  constructor(context, dir = context.dir) {
    this.context = context;
    this.reserved = new Set();
    this.dir = dir;
    this.list = null;
    this.notice = null;
    this.pending = null;
    this.prepared = null;
    this.revoking = null;
    this.binding = null;
    this.service = null;
    this.removed = false;
  }

  current() {
    if (this.closed || this.stale || !this.context.space) return false;
    if (project().key !== this.context.key) this.stale = true;
    return !this.stale;
  }

  close() {
    this.closed = true;
    this.input?.release?.();
  }

  task(cx, action, error) {
    if (this.busy || !this.current()) return;
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        if (this.current()) await action(cx);
      } catch {
        if (this.current()) this.notice = error;
      } finally {
        if (this.current()) {
          this.busy = false;
          cx.notify();
        }
      }
    });
  }

  pick(cx, change, prompt) {
    this.task(cx, async cx => {
      const dir = await pickFolder({ prompt });
      if (!this.current() || !dir) return;
      if (!validDir(dir)) this.notice = "folder";
      else change(dir, cx);
    }, "folder");
  }

  allowed(action, name) {
    const row = this.list?.find(r => r.name === name);
    if (action === "start") return this.service === "offline";
    if (action === "bind") {
      return this.service === "ready" && nameOK(name)
        && (!row || !row.access && (row.messages !== null || row.state === "linked"));
    }
    if (!row) return false;
    if (action === "hide") return this.pending === name && row.messages !== null && !row.access;
    if (action === "restore") return row.state === "hidden" && !row.access;
    if (action === "revoke") return this.revoking === name && row.access;
    return false;
  }

  load(cx, action = null, name = null) {
    if (!this.dir || !this.current() || this.busy) return;
    if (action && !this.allowed(action, name)) return;
    this.pending = this.prepared = this.revoking = this.list = null;
    this.binding = action === "bind" ? name : null;
    this.task(cx, async () => {
      const problem = await probe();
      if (!this.current()) return;
      if (problem) { this.notice = problem; return; }
      const opts = { cwd: this.dir, timeout: 15000 };
      let notice = null;
      if (action) {
        const args = action === "start" ? ["start"] : [action, name];
        const timeout = TIMEOUTS[action] ?? opts.timeout;
        try {
          const r = await exec(tool(), args, { ...opts, timeout });
          const known = OUTCOMES[action];
          notice = known && r.code in known ? known[r.code] : r.code === 0 ? action : "refused";
        } catch {
          notice = "unanswered";
        }
        this.binding = null;
        if (!this.current()) return;
      }
      const { service, list, reserved } = rows(await exec(tool(), ["panel", "--json"], opts));
      if (!this.current()) return;
      this.service = service;
      this.reserved = reserved;
      this.list = list;
      this.notice = notice;
      if (!list.some(r => r.state === "hidden")) this.removed = false;
    }, "failed");
  }

  prepare(cx, name) {
    if (!this.current() || this.busy || !this.list) return;
    const row = this.list.find(r => r.name === name);
    this.pending = this.prepared = this.revoking = null;
    this.notice = !nameOK(name) ? "invalid" : this.reserved.has(name) ? "reserved" : row?.access ? "linkedName" : row?.messages === null ? row.state : null;
    if (!this.notice) this.prepared = name;
    cx.notify();
  }

  bind(cx, name) {
    if (!this.current() || this.busy || !this.list) return;
    const row = this.list.find(r => r.name === name);
    if (!nameOK(name)) this.notice = "invalid";
    else if (row?.access) this.notice = "linkedName";
    else if (row && row.messages === null) this.notice = row.state;
    else return this.load(cx, "bind", name);
    this.pending = this.prepared = this.revoking = null;
    cx.notify();
  }

  copySetup(cx) {
    if (!this.current() || this.busy || !["setup", "locked", "expired"].includes(this.service)) return;
    cx.write_to_clipboard(quote(tool()) + (this.service === "expired" ? " reauth" : " setup"));
    this.notice = "copiedSetup";
    cx.notify();
  }

  copy(cx, name) {
    if (!this.current() || this.busy || this.prepared !== name || !nameOK(name)) return;
    cx.write_to_clipboard("(cd -P -- " + quote(this.dir) + " && " + quote(tool()) + " share " + quote(name) + ")");
    this.notice = "copied";
    cx.notify();
  }

  sync(cx, name) {
    if (this.reserved.has(name)) return;
    if (!this.current() || this.busy || !this.list || !nameOK(name)) return;
    const row = this.list.find(r => r.name === name);
    if (row ? row.messages === null && row.state !== "linked" : this.prepared !== name) return;
    const key = JSON.stringify([this.dir, name]);
    if (running(key)) { this.notice = "running"; cx.notify(); return; }
    this.pending = this.revoking = null;
    this.task(cx, async () => {
      for (const k of starting.keys()) if (!running(k)) starting.delete(k);
      const id = "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
      starting.set(key, { id, until: Date.now() + 15000 });
      const r = await hc(["run", "--bg", "--json", "--no-parent", "--keep", "--cwd", this.dir,
        "--label", "herdr.space=" + this.context.space, "--label", "herdr.tab=" + id, "--", tool(), "sync", name]);
      if (r.code > 0) starting.delete(key);
      if (this.current()) this.notice = r.code === 0 ? "started" : r.code > 0 ? "refused" : "uncertain";
    }, "uncertain");
  }
}
