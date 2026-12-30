// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { checking, exec, hc, home, panes, run as command, shared, spaces, terminals } from "herdr";
import { language } from "./i18n.js";

export const MOD = "workflow-telegram";
const PAGE = 20;
const MAX_CHATS = 500;
const MAX_PAST = 1000;
const STARTING_MS = 15000;
const READ_MS = 20000;
// A search and a day both go through the whole copy.
const FIND_MS = 120000;
// Both wait for windows a person closes.
const FILE_MS = 600000;
const DIALOG_MS = 600000;
const REOPEN_MS = 3000;
const MAX_QUERY = 160;
export const MAX_PICKED = 20;
const LABEL = "workflow.telegram";
const DOWNLOAD = "workflow.telegram-run";
const downloadId = t => t.labels?.[DOWNLOAD] ?? t.labels?.["herdr.tab"];
const READABLE = ["idle", "partial"];
const STATES = [...READABLE, "unstarted", "linked", "busy", "unavailable"];
const PAGE_ERRORS = { 2: "occupied", 3: "changed" };
const FETCH_RESULTS = { 0: "fetched", 2: "occupied", 3: "changed", 4: "space", 5: "service" };
const FILE_RESULTS = { 1: "notOpened", 2: "occupied", 3: "changed", 4: "space", 5: "notOpened", 8: "inFinder" };
const FILE_STATES = ["ready", "missing", "none"];
const DIALOGS = {
  import: { command: "import-ui", results: { 0: "imported", 1: "notImported", 2: "occupied", 3: "changed", 4: "space", 5: "notImported", 6: "importCanceled", 10: "importLong" }, lost: "importLost" },
  reply: { command: "reply-ui", results: { 0: "replied", 1: "notReplied", 2: "replyOccupied", 3: "replyChanged", 4: "notReplied", 5: "replyService", 6: "replyCanceled" }, lost: "replyLost" },
};
const FEED = { kind: "feed" };

const tool = () => home() + "/.local/bin/workflow-chat";
const nameOK = s => typeof s === "string" && /^[a-z0-9][a-z0-9_-]{0,23}$/.test(s);
const tagOK = s => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const idOK = n => Number.isInteger(n) && n > 0 && n < 2 ** 31;
const UNSAFE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const textOK = (s, max) => typeof s === "string" && s.length <= max * 2 && [...s].length <= max && !UNSAFE.test(s);
const lineOK = (s, max) => textOK(s, max) && !s.includes("\n");
const validDir = s => typeof s === "string" && s.startsWith("/") && s !== "/" && s !== home() && !UNSAFE.test(s) && !s.includes("\n");

export const readable = row => READABLE.includes(row?.state);

function need(ok) {
  if (!ok) throw new Error("unexpected answer");
}

export function parseChats(stdout) {
  const { chats } = JSON.parse(stdout);
  need(Array.isArray(chats) && chats.length <= MAX_CHATS);
  const seen = new Set();
  return chats.map(({ name, state, messages, last_utc, access, tag, mode }) => {
    need(nameOK(name) && !seen.has(name) && STATES.includes(state) && typeof access === "boolean");
    seen.add(name);
    const closed = state === "busy" || state === "unavailable";
    need(closed ? tag === null : tagOK(tag));
    need(mode === null ? closed || !access : access && !closed && (mode === "tail" || mode === "history"));
    if (READABLE.includes(state) || state === "unstarted") need(Number.isSafeInteger(messages) && messages >= 0);
    else need(messages === null);
    need(messages ? typeof last_utc === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(last_utc)
      && !Number.isNaN(Date.parse(last_utc)) : last_utc === null);
    return { name, state, messages, last: last_utc && Date.parse(last_utc), access, tag, mode };
  });
}

// bound is the ID that `way` counts from, or null for the newest messages.
export function parsePage(stdout, { name, tag }, bound, view = FEED, way = "before") {
  const page = JSON.parse(stdout);
  need(page.name === name && page.tag === tag && Array.isArray(page.items) && page.items.length <= PAGE);
  let last = 0, plain = 0;
  const items = page.items.map(({ id, day, time, author, text, attachment, service, truncated, file_state, file_source = null, can_reply }) => {
    need(idOK(id) && id > last && (bound === null || way === "at" || (way === "after" ? id > bound : id < bound)));
    last = id;
    need(/^\d{4}-\d\d-\d\d$/.test(day) && /^\d\d:\d\d$/.test(time) && (view.kind !== "date" || day === view.day));
    need(lineOK(author, 100) && textOK(text, 8192) && lineOK(attachment, 180));
    need(typeof service === "boolean" && typeof truncated === "boolean");
    if (file_state === undefined && can_reply === undefined) plain++;
    else need(FILE_STATES.includes(file_state) && (file_state === "ready" ? ["local", "saved"].includes(file_source) : file_source === null) && typeof can_reply === "boolean");
    return { id, day, time, author, text, attachment, service, truncated, file: file_state ?? "none", desktop: file_source === "local", reply: can_reply === true && !service };
  });
  need(plain === 0 || plain === items.length);
  need(page.next === null || (items.length && page.next === items[0].id));
  const near = view.kind === "at";
  if (near) need(page.after === null || (items.length && page.after === last));
  if (way === "at") {
    const at = items.findIndex(m => m.id === bound);
    need(at >= 0 && (page.next === null || page.after === null || (at <= PAGE / 2 && items.length - at <= PAGE / 2)));
  }
  return { name, tag, view, before: near ? null : bound, items, next: page.next, after: near ? page.after : null, legacy: plain > 0 };
}

// The reader shows unprintable characters as spaces, so the search has to look for spaces too.
export function queryOf(text) {
  const query = [...text].map(c => c !== " " && /[\p{C}\p{Z}]/u.test(c) ? " " : c).join("").trim();
  return query && [...query].length <= MAX_QUERY ? query : null;
}

// A date without a year is the latest such day that has come.
export function dayFrom(text, now = new Date()) {
  const iso = text.trim().match(/^(\d{4})-(\d\d?)-(\d\d?)$/), dotted = text.trim().match(/^(\d\d?)[./](\d\d?)(?:[./](\d{4}|\d\d))?$/);
  if (!iso && !dotted) return null;
  const [d, m, y] = (iso ? [iso[3], iso[2], iso[1]] : dotted.slice(1)).map(v => v && Number(v));
  const real = year => {
    const day = new Date(year, m - 1, d);
    return day.getFullYear() === year && day.getMonth() === m - 1 && day.getDate() === d ? day : null;
  };
  const past = Array.from({ length: 9 }, (_, i) => real(now.getFullYear() - i)).find(day => day && day <= now);
  const day = y === undefined ? past : real(y < 100 ? 2000 + y : y);
  if (!day || day.getFullYear() < 1970) return null;
  const pad = n => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

export function place(id) {
  if (checking() || shared("names.hidden") === true) return { error: "private" };
  const space = spaces().find(s => s.id === id);
  if (!space || space.machine !== null) return { error: "remote" };
  if (!space.active) return { error: "away" };
  const tabs = new Set(space.tabs.map(t => t.id));
  const dirs = [...new Set(panes().filter(p => p.terminal && tabs.has(p.tab)).map(p => p.cwd))].sort();
  return dirs.length && dirs.every(validDir) ? { key: JSON.stringify(dirs), dirs } : { error: "folder" };
}

async function projectRoot(cwd) {
  const r = await exec(tool(), ["root"], { cwd, timeout: 5000 });
  if (r.code !== 0 || !r.stdout.endsWith("\n")) return null;
  const dir = r.stdout.slice(0, -1);
  return validDir(dir) && !dir.slice(1).split("/").some(part => !part || part === "." || part === "..") ? dir : null;
}

async function findRoot(dirs) {
  try {
    const r = await exec("/bin/test", ["-f", tool(), "-a", "-x", tool()], { cwd: "/", timeout: 3000 });
    if (r.code !== 0) return { problem: "missing" };
    const roots = await Promise.all(dirs.map(projectRoot));
    if (roots.some(root => !root)) return { problem: "folder" };
    return new Set(roots).size === 1 ? { root: roots[0] } : { problem: "ambiguous" };
  } catch { return { problem: "folder" }; }
}

// Downloads and system dialogs outlive tabs. Keys combine the project root and chat name.
const runs = new Map();
const dialogs = new Map();
// Chats whose last reply may or may not have been sent.
const doubts = new Set();

export class Inbox {
  constructor(space) {
    this.space = space;
    this.gen = 0;
    this.rev = 0;
    this.turns = { place: 0, list: 0, page: 0 };
    this.visit = 0;
    this.legacy = false;
    this.reset();
  }

  // Ignore late replies from a previous project.
  reset(error = null) {
    this.gen++;
    this.rev++;
    this.error = error;
    this.key = this.dirs = this.root = null;
    this.verified = this.unchecked = false;
    this.busy = { list: false, page: false };
    this.chats = this.notice = null;
    this.leave();
  }

  leave() {
    this.chat = this.page = null;
    this.past = [];
    this.stop();
    this.forget();
  }

  // Reading can't be interrupted, only its answer dropped.
  stop() {
    this.turns.page++;
    this.busy.page = false;
  }

  // What was looked for and picked belongs to one reading of one chat.
  forget() {
    this.confirm = this.picked = this.copied = null;
    this.trail = [];
    this.searching = false;
    this.visit++;
    this.opened = new Map();
  }

  close() {
    this.reset();
    this.closed = true;
  }

  look() {
    if (this.closed) return false;
    const now = place(this.space);
    if (now.error) {
      if (this.key !== null || this.error !== now.error) this.reset(now.error);
    } else if (now.key !== this.key) {
      this.rev++;
      this.turns.place++;
      this.key = now.key;
      this.dirs = now.dirs;
      this.error = null;
      this.verified = false;
      this.unchecked = true;
    }
    if (this.verified) {
      for (const t of terminals()) {
        const name = t.labels?.[LABEL], id = downloadId(t);
        if (t.state !== "live" || t.cwd !== this.root || !nameOK(name) || !id) continue;
        const key = this.root + "\n" + name;
        const run = runs.get(key);
        if (run) {
          if (run.id === id) run.started = true;
          continue;
        }
        runs.set(key, { id, launching: false, failed: false, at: Date.now(), started: true, visible: false, terminal: null });
        this.rev++;
      }
    }
    return this.verified;
  }

  follow(cx) {
    if (this.look()) this.outcomes(cx);
    if (this.closed || !this.unchecked) return;
    this.unchecked = false;
    const { gen, key, dirs } = this, turn = ++this.turns.place;
    cx.spawn(async cx => {
      const { root = null, problem = null } = await findRoot(dirs);
      this.look();
      if (this.closed || gen !== this.gen || turn !== this.turns.place) return;
      if (!root || root !== this.root) {
        this.reset(problem);
        Object.assign(this, { key, dirs, root });
      }
      this.verified = root !== null;
      this.rev++;
      cx.notify();
      if (root && !this.chats && !this.busy.list) this.load(cx);
    });
  }

  retry(cx) {
    if (this.look()) return this.load(cx);
    this.unchecked = this.key !== null;
    this.follow(cx);
  }

  ask(cx, kind, args, take, { timeout = READ_MS, busy = true } = {}) {
    const { gen, root } = this, turn = ++this.turns[kind];
    this.busy[kind] = busy;
    cx.notify();
    cx.spawn(async cx => {
      let answer = null;
      try { answer = await exec(tool(), args, { cwd: root, timeout }); } catch {}
      this.look();
      if (this.closed || gen !== this.gen || turn !== this.turns[kind]) return;
      this.busy[kind] = false;
      take(answer, cx);
      cx.notify();
    });
  }

  // New messages shift page boundaries, so restart at the newest page.
  load(cx, notice = null) {
    if (!this.look()) return;
    this.stop();
    this.forget();
    this.notice = notice;
    this.ask(cx, "list", ["inbox"], (answer, cx) => {
      this.chats = null;
      try { if (answer?.code === 0) this.chats = parseChats(answer.stdout); } catch {}
      if (!this.chats) this.notice = { key: "failed" };
      const row = this.row();
      if (!row) return this.leave();
      if (readable(row)) return this.show(cx, row, FEED);
      this.leave();
      this.chat = row.name;
    });
  }

  row(name = this.chat) {
    return this.chats?.find(r => r.name === name) ?? null;
  }

  // The open chat, if the page on screen still belongs to it.
  reading() {
    const row = this.look() && !this.busy.list ? this.row() : null, page = this.page;
    return row && page?.name === row.name && page.tag === row.tag ? row : null;
  }

  canRequest(row) {
    return !this.busy.page && this.reading() === row && !this.running(row.name);
  }

  open(cx, name) {
    const row = this.look() ? this.row(name) : null;
    if (!row) return;
    this.leave();
    this.chat = name;
    this.notice = null;
    if (readable(row)) this.show(cx, row, FEED);
    else cx.notify();
  }

  show(cx, row, view, { bound = null, way = "before", past = [], edge = "end", trail = this.trail } = {}) {
    if (this.page?.name !== row.name || this.page.tag !== row.tag) this.page = null;
    const what = { feed: [], find: ["--find", view.text], date: ["--date", view.day], at: ["--" + way] }[view.kind];
    this.ask(cx, "page", ["inbox", row.name, row.tag, ...what, ...(bound === null ? [] : [String(bound)])], answer => {
      let page = null;
      try {
        if (answer?.code === 0) page = { ...parsePage(answer.stdout, row, bound, view, way), edge };
      } catch {}
      if (page) {
        Object.assign(this, { page, past, trail });
        if (page.items.length) this.legacy = page.legacy;
        return;
      }
      this.notice = { key: PAGE_ERRORS[answer?.code] ?? (view.kind === "find" ? "notFound" : "unread"), name: row.name };
      // A search that failed leaves the messages it started from.
      if (view.kind !== "feed" && answer?.code !== 3) return;
      this.page = null;
      this.past = [];
      this.forget();
    }, { timeout: ["find", "date"].includes(view.kind) ? FIND_MS : READ_MS, busy: view.kind });
  }

  turnPage(cx, way) {
    const row = this.reading(), page = this.page;
    if (!row || this.busy.page) return;
    const { view } = page, near = view.kind === "at";
    this.notice = null;
    if (way === "older" && page.next !== null) return this.show(cx, row, view, { bound: page.next, past: near ? [] : [...this.past, page.before].slice(-MAX_PAST) });
    if (way === "newer" && near && page.after !== null) return this.show(cx, row, view, { bound: page.after, way: "after", edge: "start" });
    if (way === "newer" && this.past.length) return this.show(cx, row, view, { bound: this.past.at(-1), past: this.past.slice(0, -1), edge: "start" });
    if (way === "newest" && page.before !== null) return this.show(cx, row, view);
  }

  // view: { kind: "find", text } or { kind: "date", day }.
  find(cx, view) {
    const row = this.reading();
    if (!row || this.legacy || (this.busy.page && this.sought === JSON.stringify(view))) return;
    this.sought = JSON.stringify(view);
    this.notice = null;
    this.show(cx, row, view, { trail: this.trail.length ? this.trail.slice(0, 1) : [{ page: this.page, past: this.past, edge: "end" }] });
  }

  around(cx, page, m) {
    const row = this.holds(page, m);
    if (!row || this.busy.page || !["find", "date"].includes(page.view.kind)) return;
    this.notice = null;
    this.show(cx, row, { kind: "at", id: m.id }, { bound: m.id, way: "at", edge: m.id, trail: [...this.trail, { page, past: this.past, edge: m.id }] });
  }

  drop(cx) {
    this.stop();
    cx.notify();
  }

  back(cx) {
    const from = this.reading() && this.trail.at(-1);
    if (!from) return;
    this.trail = this.trail.slice(0, -1);
    this.page = { ...from.page, edge: from.edge, placed: false };
    this.past = from.past;
    this.notice = null;
    this.drop(cx);
  }

  // The open chat's row, if this message is on the page being shown.
  holds(page, m) {
    const row = this.reading();
    return row && page === this.page && page.items.includes(m) ? row : null;
  }

  pick(cx, page, m) {
    const row = this.holds(page, m);
    if (!row || page.legacy) return;
    const ids = new Set(this.picked?.ids);
    if (!ids.delete(m.id) && ids.size < MAX_PICKED) ids.add(m.id);
    this.picked = ids.size ? { name: row.name, tag: row.tag, ids } : null;
    this.copied = null;
    cx.notify();
  }

  unpick(cx) {
    this.picked = this.copied = null;
    cx.notify();
  }

  chosen() {
    const row = this.reading(), picked = this.picked;
    return row && picked?.name === row.name && picked.tag === row.tag ? { ...picked, ids: [...picked.ids].sort((a, b) => a - b) } : null;
  }

  // The answer comes when the viewer is closed, so it holds up nothing else.
  file(cx, page, m, command) {
    const row = this.holds(page, m), { gen, visit, root } = this;
    if (!row || m.file !== "ready" || Date.now() - (this.opened.get(m.id) ?? 0) < REOPEN_MS) return;
    this.opened.set(m.id, Date.now());
    this.notice = null;
    cx.notify();
    cx.spawn(async cx => {
      let answer = null;
      try { answer = await exec(tool(), [command, row.name, row.tag, String(m.id)], { cwd: root, timeout: FILE_MS }); } catch {}
      this.look();
      const key = FILE_RESULTS[answer?.code];
      if (!key || this.closed || gen !== this.gen || visit !== this.visit) return;
      this.notice = { key, name: row.name };
      cx.notify();
    });
  }

  running(name) {
    return runs.get(this.root + "\n" + name) ?? null;
  }

  dialog(name) {
    return dialogs.get(this.root + "\n" + name) ?? null;
  }

  doubt(name) {
    return doubts.has(this.root + "\n" + name);
  }

  checked(cx, name) {
    doubts.delete(this.root + "\n" + name);
    cx.notify();
  }

  // Only a known exit code confirms that the download finished.
  outcomes(cx) {
    for (const [key, { name, kind, done, code }] of dialogs) {
      if (!done || !key.startsWith(this.root + "\n") || this.busy.list || (kind === "import" && this.busy.page)) continue;
      dialogs.delete(key);
      const { results, lost } = DIALOGS[kind], notice = { key: results[code] ?? lost, name };
      if (notice.key === "replyLost") doubts.add(key);
      this.rev++;
      if (notice.key === "imported" || notice.key === "importLost") this.load(cx, notice);
      else this.notice = notice;
    }
    for (const { name } of this.chats ?? []) {
      const run = this.running(name);
      if (!run) continue;
      const t = terminals().find(t => downloadId(t) === run.id);
      // The terminal can start and finish before its tab appears.
      const live = t?.state === "live";
      const terminal = live && t.labels[DOWNLOAD] ? t.address : null;
      const visible = live && !terminal && spaces().some(s => s.tabs.some(tab => tab.id === run.id));
      if (run.visible !== visible || run.terminal !== terminal) {
        run.visible = visible;
        run.terminal = terminal;
        this.rev++;
        if (visible) command("tab.rename", { id: run.id, name: language() === "ru" ? "Telegram: загрузка" : "Telegram: download" });
      }
      if (live) {
        run.started = true;
        continue;
      }
      if (!t && (run.launching || (!run.failed && !run.started && Date.now() - run.at < STARTING_MS))) continue;
      if (this.busy.list || this.busy.page) continue;
      runs.delete(this.root + "\n" + name);
      if (!t && run.failed && !run.started) {
        this.notice = { key: "notStarted", name };
        this.rev++;
        continue;
      }
      const key = t ? FETCH_RESULTS[t.exit_code] ?? "stopped" : "unknown";
      this.load(cx, { key, name });
    }
  }

  // A delayed click must still refer to the same list entry.
  startable(row) {
    return this.look() && !this.busy.list && this.row() === row && !this.running(row.name) && !this.dialog(row.name);
  }

  import(cx, row) {
    if (readable(row) && this.row() === row && this.reading() && !this.legacy) this.ui(cx, row, "import");
  }

  reply(cx, page, m) {
    const row = this.holds(page, m);
    if (row?.access && m.reply && !this.doubt(row.name)) this.ui(cx, row, "reply", m.id);
  }

  // The program asks everything in its own windows. Nothing is sent or added from here.
  ui(cx, row, kind, id = null) {
    if (!this.startable(row)) return;
    this.confirm = this.notice = null;
    const { gen, root } = this, key = root + "\n" + row.name, dialog = { name: row.name, kind, done: false, code: null };
    dialogs.set(key, dialog);
    cx.notify();
    cx.spawn(async () => {
      if (!this.look() || gen !== this.gen) {
        dialogs.delete(key);
        this.rev++;
        return;
      }
      try {
        dialog.code = (await exec(tool(), [DIALOGS[kind].command, row.name, row.tag, ...(id === null ? [] : [String(id)])], { cwd: root, timeout: DIALOG_MS })).code;
      } catch {}
      dialog.done = true;
    }, { owner: null });
  }

  fetch(cx, row) {
    if (!this.startable(row)) return;
    if (row.mode === "tail") return this.start(cx, row);
    if (row.mode !== "history" || this.confirm) return;
    this.confirm = { row };
    cx.notify();
  }

  confirmed(cx, asked) {
    if (this.confirm === asked && asked.row.mode === "history" && this.startable(asked.row)) this.start(cx, asked.row);
  }

  start(cx, row) {
    this.confirm = this.notice = this.copied = null;
    const { gen, root, key: placeKey } = this, key = root + "\n" + row.name;
    const tail = row.mode === "tail";
    const id = "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
    const run = { id, launching: true, failed: false, at: 0, started: false, visible: false, terminal: null };
    runs.set(key, run);
    cx.notify();
    // Closing a progress tab hangs up its terminal. A tail runs once, with progress in a peek.
    cx.spawn(async () => {
      const sameProject = this.closed && tail ? place(this.space).key === placeKey : this.look() && gen === this.gen;
      if (!sameProject) {
        runs.delete(key);
        this.rev++;
        return;
      }
      let code = null;
      try {
        const labels = tail ? ["--label", DOWNLOAD + "=" + id]
          : ["--label", "herdr.space=" + this.space, "--label", "herdr.tab=" + id];
        code = (await hc(["run", "--bg", "--json", "--no-parent", "--cwd", root, ...labels,
          "--label", LABEL + "=" + row.name, "--", tool(), "fetch", row.name, row.tag])).code;
      } catch {}
      // A missing reply does not rule out a successful launch.
      Object.assign(run, { launching: false, failed: code !== null && code !== 0, at: Date.now() });
    }, { owner: null });
  }
}
