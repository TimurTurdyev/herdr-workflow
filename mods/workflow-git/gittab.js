// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The Git tab: the repositories of a place in a row, the changes of the picked one with ticks, the diff of one,
// the message and Commit, one sync button named by the branch's state, and Update all. The writes are gitops.js
// tasks that outlive the tab; this view shows them and asks before the ones that need it.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { exec, shared, setShared, theme, settings, run, spaces, window } from "herdr";
import { diffState, rowHeight, charWidth, readWorktreeDiff } from "./diff.js";
import { remember, placeOf, openedFrom, gitTab, gitOpening, moveLast, selectTab, branchesAsked, branchesTaken } from "./tabs.js";
import { nestedRepos, picked } from "./repos.js";
import { launch, openedPane, guardCheck, checkLazygit } from "./launch.js";
import { repoState, stopWhy, UNMERGED_WHY, hasLazygit } from "./git.js";
import * as ops from "./gitops.js";
import * as reset from "./reset.js";
import { logView, readRefs } from "./gitlog.js";
import * as stash from "./stash.js";
import { stashView } from "./stashview.js";
import { discardView } from "./discardview.js";
import { commitView } from "./commitview.js";
import * as edit from "./branchedit.js";
import * as branchops from "./branchops.js";
import * as cf from "./conflicts.js";
import * as backup from "./backup.js";
import { conflictView } from "./conflictview.js";
import { readPickDiff, blocksOf, rangeKey } from "./partial.js";

const KINDS = { new: ["A", "ansi2", "New"], modified: ["M", "blocked", "Modified"], deleted: ["D", "ansi1", "Deleted"], renamed: ["R", "ansi4", "Renamed"], conflict: ["U", "ansi1", "Unmerged"],
  repo: ["G", "muted", "Repository inside this one"] };
// Rows a tick can't take: unmerged files (the conflicts screen resolves them) and repositories inside this one.
const tickable = (row) => row.kind !== "conflict" && row.kind !== "repo";
// Rows whose blocks can be ticked one by one; the rest go whole.
const pickable = (row) => row.kind === "modified" && !row.orig && !row.untracked && !row.sub;
// How many blocks of a file are ticked: {k, total}.
const countOf = (rec) => rec.keys ? { k: rec.keys.length - rec.off.size, total: rec.keys.length } : { k: rec.picked.size, total: rec.total };
const LIST = 1000;
// How long a branch click in Changes waits for the Git tab to show its menu.
const ASK_FOR = 10000;
const UP = "↑", DOWN = "↓";
const minutes = (at) => { const m = Math.floor((Date.now() - at) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`; };
const base = (path) => path.split("/").pop();
// Writes the mark of an apply outlives: they leave the files alone, or resolve its conflicts on the screen.
const KEEPS_MARK = new Set(["apply", "pop", "abort", "drop", "restore", "fetch", "push", "publish", "force", "newBranch", "rename", "deleteBranch", "restoreBranch",
  "resolve", "unresolve", "markAgain", "side", "startOver", "fixIndex"]);
const unmergedIn = (snap) => Boolean(snap?.rows.some((r) => r.kind === "conflict"));

export default class GitTab {
  init(p, cx) {
    this.handle = cx.focus_handle();
    this.space = p.space ?? null; this.tabId = null;
    this.repos = []; this.info = new Map(); this.root = null; this.snap = null; this.error = null;
    this.unchecked = new Map(); this.drafts = new Map(); this.focus = null; this.diff = diffState([]); this.diffKey = null;
    this.picks = new Map(); this.pickView = null; this.pickWhy = null; this.pickSeq = 0; this.swept = new Set();
    this.subjects = []; this.undo = null; this.forceWhy = null; this.confirm = null; this.note = null; this.waiting = null; this.finished = 0;
    this.summary = InputState.new({ placeholder: "Summary: type(scope): what changed" });
    this.body = TextareaState.new({ placeholder: "Description (optional)", rows: 3 });
    this.stashName = InputState.new({ placeholder: "Name (optional): empty, and git names it \"WIP on <branch>: ...\"" });
    this.branchName = InputState.new({ placeholder: "Branch name" });
    this.amends = new Map(); this.returned = new Map(); this.tipServer = null; this.screen = null; this.armed = null;
    this.amendText = TextareaState.new({ placeholder: "The commit's message", rows: 6 });
    this.branchName.on("change", (_e, cx) => this.branchNameTyped(cx));
    this.branchName.on("submit", (_e, cx) => { if (this.confirm?.named) { this.confirm.run(); cx.notify(); } });
    this.logInit();
    this.askSeen = null; this.ask = null; this.menuWant = null;
    if (!this.space) return;
    cx.timer.every(2000, (cx) => this.tick(cx));
    this.tick(cx);
  }

  // A note carries when it was said: the newest result is the one bar shown.
  get note() { return this.noteText ?? null; }
  set note(text) { this.noteText = text ?? null; this.noteAt = text ? Date.now() : 0; }

  // Its own tab once listed: it says in the list that it is the Git tab and goes last in the row when new.
  tab() {
    if (this.tabId) return this.tabId;
    const id = gitTab(this.space);
    if (!id) return null;
    this.tabId = id;
    const asked = gitOpening(this.space), fresh = Boolean(asked) && Date.now() - asked.at < 10000;
    remember(id, { space: this.space, from: fresh ? asked.from : undefined, place: fresh ? asked.place : undefined, kind: "git" });
    if (fresh) moveLast(id, this.space);
    return id;
  }

  // The place it was opened from (the panels show the same while it is active); the space's folder otherwise.
  place() {
    const tab = this.tab(), s = spaces().find((x) => x.id === this.space);
    return (tab && placeOf(tab)) ?? (s?.folder ? { cwd: s.folder, on: s.machine ?? null } : null);
  }

  shownNow() {
    const s = spaces().find((x) => x.id === this.space), t = s?.tabs.find((x) => x.id === this.tabId);
    return Boolean(s?.active && t?.active) && window()?.active !== false;
  }

  tick(cx) {
    this.tab();
    checkLazygit(cx);
    this.follow(cx);
    // Temporary files of partial commits cut off before: once per worktree, when its lock is free.
    const s = this.snap;
    if (s?.gitDir && !this.swept.has(s.gitDir) && ops.sweepParts(cx, s.key, s.gitDir)) this.swept.add(s.gitDir);
    if (this.shownNow()) this.load(cx);
  }

  load(cx, { force = false } = {}) {
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const place = this.place(), ask = this.ask;
        this.ask = null;
        if (ask) branchesTaken(this.space, ask);
        this.on = place?.on ?? null;
        if (!place?.cwd || this.on) { this.error = null; return; }
        const key = JSON.stringify(place);
        if (force || ask || this.placeKey !== key || Date.now() - (this.reposAt ?? 0) > 10000) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: place.cwd }).catch(() => null);
          const list = top?.code === 0 ? [top.stdout.trim()] : (await nestedRepos(place.cwd, null)).repos;
          this.home = top?.code === 0 ? list[0].replace(/\/[^/]*$/, "") : place.cwd;
          this.repos = list; this.reposAt = Date.now();
          if (this.placeKey !== key) this.placeKey = key;
          const want = picked.get(JSON.stringify([null, place.cwd]));
          if (!list.includes(this.root)) this.choose(list.includes(want) ? want : list[0] ?? null, cx, false);
          if (ask) this.takeAsk(ask, place, list, cx);
          for (const root of list) if (root !== this.root) this.info.set(root, await this.readInfo(root));
        }
        if (!this.root) { this.snap = null; this.error = this.repos.length ? null : `No git repository in ${place.cwd}`; return; }
        await this.readSelected();
        if (this.view() === "log") this.logRefresh(cx);
        this.menuDue(cx);
        this.error = null;
      } catch (e) { this.error = String(e?.message ?? e); }
      finally {
        this.loading = false; this.loaded = true;
        cx.notify();
        if (this.again) { this.again = false; this.load(cx); }
      }
    });
  }

  async readInfo(root) {
    try {
      const { head, rows } = await ops.readStatus(root, null);
      return { branch: head.branch, ahead: head.ahead, behind: head.behind, upstream: head.upstream, count: rows.length };
    } catch (e) { return { error: String(e?.message ?? e) }; }
  }

  async readSelected() {
    const root = this.root, snap = await ops.snapshot(root, null);
    if (root !== this.root) return;
    snap.key = ops.opKey(null, snap.common);
    const t = snap.sync.target;
    // A reset that reached the server some other way (lazygit, a terminal) no longer holds Pull back. Not while a write
    // runs here: a rename moves its branch's mark.
    if (!ops.busy(snap.key)) await ops.pruneResetMarks(root, snap.key, snap).catch(() => {});
    // The mark of an apply from here goes once HEAD moved or nothing of it is left in the files.
    await stash.pruneMark(snap, ops.busy(snap.key)).catch(() => {});
    // One process a tick for both: the tip of the server's default branch, then its name.
    const head = t ? `refs/remotes/${t.remote}/HEAD` : null;
    const r = head ? await exec("git", ["rev-parse", head, "--abbrev-ref", head], { cwd: root }).catch(() => null) : null;
    const [tip, def = ""] = r?.code === 0 ? r.stdout.trim().split("\n") : [];
    const name = def.startsWith(`${t?.remote}/`) ? def.slice(t.remote.length + 1) : null;
    snap.defaultBranch = name && name !== "HEAD" ? name : null;
    snap.defaultTip = snap.defaultBranch ? tip : null;
    this.subjects = await ops.recentSubjects(root, null);
    // Whether the tip may be on a server is read again only when the refs or the pushes from here change.
    const mine = ops.lastCommit(snap.key, snap.branch);
    if (this.amendMode(root) || (mine?.sha && mine.sha === snap.head)) await this.serverLook(root, snap, await readRefs(root).catch(() => null)).catch(() => {});
    const known = this.serverNow(root, snap.branch, snap.head);
    this.undo = await ops.undoable(root, snap.key, snap, known ? known.why : undefined);
    this.forceWhy = snap.sync.state === "force" ? await ops.forceOffered(root, snap) : null;
    // Restore in the Commit view knows the list only from here; the Log view reads it anyway.
    const rec = shared(snap.key);
    this.restoreList = rec?.restore && !rec.dismissed && this.view() !== "log" ? (await stash.readStashes(root).catch(() => null))?.list ?? null : null;
    // Restore of a deleted branch is offered while no branch has its name.
    const heads = rec?.branchBack && !rec.dismissed ? await ops.read(root, null, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]).catch(() => null) : null;
    this.headNames = heads?.code === 0 ? ops.lines(heads.stdout) : null;
    // A merge, cherry-pick or revert, or unmerged files with no operation: the Commit view is the conflicts screen.
    const mark = ops.readMark(snap.gitDir), apply = mark?.kind === "apply" && mark.data?.after && mark.head === snap.head ? mark : null;
    let screen = null;
    try { screen = cf.opKind(snap) ? await cf.readScreen(snap, { apply }) : null; }
    catch (e) { const why = `The conflicts can't be read: ${e?.message ?? e}`; if (this.note !== why) this.note = why; }
    if (root !== this.root) return;
    this.screen = screen ? { ...screen, root } : null;
    if (screen || !cf.opKind(snap)) backup.pruneList(snap, screen?.id ?? null);
    if (this.armed && this.armed.sig !== screen?.sig) this.armed = null;
    // Unticked stays unticked while listed; a file that shows up (again) comes ticked. In Amend only what is ticked there.
    const keys = new Set(snap.rows.map((r) => r.key)), off = this.offSet(root), mode = this.amendMode(root);
    for (const k of off) if (!keys.has(k)) off.delete(k);
    if (mode) for (const k of mode.ticked) if (!keys.has(k)) mode.ticked.delete(k);
    const picks = this.pickSet(root), seq = ++this.pickSeq;
    for (const [path, rec] of picks) {
      const row = snap.rows.find((r) => r.key === path);
      if (!row) picks.delete(path);
      else if (!pickable(row) && rec.keys?.length !== 0) this.reconcile(root, path, { why: "not a modified file" }, seq, snap.key);
    }
    this.snap = snap;
    this.info.set(root, { branch: snap.branch, ahead: snap.sync.ahead, behind: snap.sync.behind, upstream: t ? `${t.remote}/${t.name}` : null, count: snap.rows.length, stop: snap.stop });
    if (!this.focus || !keys.has(this.focus)) this.focus = snap.rows[0]?.key ?? null;
    // The Log view draws no working-copy diff: it isn't read there.
    if (this.view() === "commit") { await this.readDiff(); await this.checkPicks(root); }
  }

  async readDiff() {
    const row = this.snap?.rows.find((r) => r.key === this.focus), root = this.root, focus = this.focus;
    if (!row) { this.diff = diffState([]); this.diffKey = null; this.diffText = null; this.pickView = null; this.pickWhy = null; return; }
    let lines, view = null, why = null;
    if (row.kind === "repo") lines = [`${row.path} has a .git of its own (a clone or a worktree): it isn't committed from here.`, "Commit in it as a repository of its own, or add it to .gitignore."];
    else try {
      if (pickable(row) && !this.amendMode(root) && !this.screenNow()) {
        const seq = ++this.pickSeq, p = await this.readPick(root, row.path).catch((e) => { this.pickFailed(root, row.path, e); throw e; });
        if (root !== this.root) return;
        this.reconcile(root, row.path, p, seq, this.snap?.key);
        if (p.keys) view = { root, path: row.path, ...p }; else why = { root, path: row.path, why: p.why };
        lines = p.lines ?? await readWorktreeDiff(root, null, row.path, row.orig);
      } else lines = await readWorktreeDiff(root, null, row.path, row.orig);
    } catch (e) { lines = [`No diff: ${e?.message ?? e}`]; }
    if (root !== this.root || focus !== this.focus) return;
    // The whole text: an edit of the same length is drawn again too.
    const id = JSON.stringify([root, row.key]), text = lines.join("\n");
    if (this.diffKey !== id || this.diffText !== text) { this.diff = diffState(lines); this.diffKey = id; this.diffText = text; }
    this.pickView = view; this.pickWhy = why;
  }

  offSet(root) { if (!this.unchecked.has(root)) this.unchecked.set(root, new Set()); return this.unchecked.get(root); }

  // ---- Blocks of a file

  // The picks of a repository's files by path: {from, to, keys, off, changed, seq}. from and to are the blobs the blocks
  // were read against; keys - the blocks (rangeKey), off - the unticked ones; keys null - picked (a Set) waits for the
  // next read (after an Undo). changed: the file changed under a partial pick, Commit waits for a new one.
  pickSet(root) { if (!this.picks.has(root)) this.picks.set(root, new Map()); return this.picks.get(root); }

  async readPick(root, path) {
    const p = await readPickDiff(root, null, path);
    if (!p.from) return { lines: p.lines, why: p.why };
    const blocks = blocksOf(p.lines);
    if (!blocks.length) return { lines: p.lines, why: "no changed lines" };
    const keys = blocks.map((b) => rangeKey(b.range)), owner = new Array(p.lines.length).fill(null), first = new Map(), hunks = new Map();
    let hunk = -1;
    p.lines.forEach((l, i) => { if (l.startsWith("@@")) { hunk = i; hunks.set(i, []); } });
    for (const [n, b] of blocks.entries()) {
      for (let i = b.at; i <= b.end; i++) owner[i] = keys[n];
      first.set(b.at, keys[n]);
      for (let i = b.at; i >= 0; i--) if (hunks.has(i)) { hunks.get(i).push(keys[n]); break; }
    }
    return { lines: p.lines, from: p.from, to: p.to, keys, owner, first, hunks };
  }

  // A failed read of picks waiting after an Undo: Commit says so instead of waiting for it.
  pickFailed(root, path, e) {
    const rec = this.pickSet(root).get(path);
    if (rec && !rec.keys) rec.error = String(e?.message ?? e);
  }

  // A read of a file against its picks. The same blobs keep them; other blobs keep "all" and "none", and a partial
  // pick goes to none with the mark: committing what wasn't seen is worse than asking again. Not while a write here
  // runs or its end isn't followed yet: a commit moves HEAD under the picks, follow() sets them after it.
  reconcile(root, path, p, seq, key) {
    const set = this.pickSet(root), rec = set.get(path), off = this.offSet(root), keys = p.keys ?? null;
    if (rec && rec.seq > seq) return;
    if (!rec) { if (keys) set.set(path, { from: p.from, to: p.to, keys, off: new Set(), changed: false, seq }); return; }
    if (keys && rec.from === p.from && rec.to === p.to) {
      if (rec.keys) return;
      const lost = [...rec.picked].some((k) => !keys.includes(k));
      set.set(path, { from: p.from, to: p.to, keys, off: new Set(lost ? keys : keys.filter((k) => !rec.picked.has(k))), changed: lost, seq });
      return;
    }
    if (key && (ops.busy(key) || (shared(key)?.finished ?? 0) > this.finished)) return;
    const { k, total } = countOf(rec), out = off.has(path);
    const partial = !out && (rec.changed || !rec.keys || (k > 0 && k < total)), none = !out && !partial && k === 0 && total > 0;
    if (!keys) {
      if (partial) set.set(path, { from: null, to: null, keys: [], off: new Set(), changed: true, seq });
      else { if (none) off.add(path); set.delete(path); }
      return;
    }
    set.set(path, { from: p.from, to: p.to, keys, off: new Set(partial || none ? keys : []), changed: partial, seq });
  }

  // Files not on screen whose picks hang on their state: partial, or waiting after an Undo.
  async checkPicks(root) {
    const set = this.pickSet(root);
    for (const [path, rec] of [...set]) {
      if (root !== this.root || path === this.focus || rec.changed || this.amendMode(root)) continue;
      const { k, total } = countOf(rec);
      if (rec.keys && (k === total || this.offSet(root).has(path))) continue;
      const seq = ++this.pickSeq, p = await this.readPick(root, path).catch((e) => { this.pickFailed(root, path, e); return null; });
      if (p && root === this.root && set.get(path) === rec) this.reconcile(root, path, p, seq, this.snap?.key);
    }
  }

  // The tick of a file: true, "some" or false.
  fileState(row) {
    if (this.amendMode()) return this.isTicked(row.key);
    if (this.offSet(this.root).has(row.key)) return false;
    const rec = this.pickSet(this.root).get(row.key);
    if (!rec) return true;
    if (rec.changed) return false;
    const { k, total } = countOf(rec);
    return k === total ? true : k ? "some" : false;
  }

  // The partly ticked files among rows: [{path, left}], left - how many of its blocks are unticked.
  partialOf(rows) {
    return rows.filter((r) => this.fileState(r) === "some").map((r) => {
      const { k, total } = countOf(this.pickSet(this.root).get(r.key));
      return { path: r.path, left: total - k };
    });
  }

  // The blocks of the file on screen as they can be clicked now, or null.
  pickNow(row) {
    const pv = this.pickView, rec = row ? this.pickSet(this.root).get(row.key) : null;
    if (!pv || !rec?.keys || this.amendMode() || this.screenNow() || pv.root !== this.root || pv.path !== row.key || rec.from !== pv.from || rec.to !== pv.to) return null;
    const out = this.offSet(this.root).has(row.key);
    return { pv, rec, on: (k) => !out && !rec.changed && !rec.off.has(k) };
  }

  // A click on a line of the diff: a hunk header ticks or unticks all its blocks, a line of a block that block.
  // tag: the blobs of the diff the click was drawn on; another diff since ignores it.
  blockClick(i, cx, tag = null) {
    if (this.confirm) return;
    const row = this.snap?.rows.find((r) => r.key === this.focus), now = this.pickNow(row);
    if (tag !== null && (!now || tag !== `${now.pv.from}.${now.pv.to}`)) return;
    const list = now ? now.pv.hunks.get(i) ?? (now.pv.owner[i] ? [now.pv.owner[i]] : []) : [];
    if (!list.length) return;
    const { rec } = now, off = this.offSet(this.root);
    if (off.has(row.key) || rec.changed) { off.delete(row.key); rec.off = new Set(rec.keys); rec.changed = false; }
    const all = list.every((k) => !rec.off.has(k));
    for (const k of list) if (all) rec.off.add(k); else rec.off.delete(k);
    rec.seq = ++this.pickSeq;
    cx.notify();
  }

  // The ticked files with only some blocks picked, as the commit takes them: {path: {from, to, picked, total}}.
  partsNow(rows) {
    const parts = {};
    for (const r of rows) {
      const rec = this.pickSet(this.root).get(r.key);
      if (this.fileState(r) !== "some" || !rec?.keys) continue;
      const picked = rec.keys.filter((k) => !rec.off.has(k));
      parts[r.path] = { from: rec.from, to: rec.to, picked: picked.map((k) => k.split(",").map(Number)), total: rec.keys.length };
    }
    return parts;
  }

  // A click on a branch in Changes: that repository in the Log view, its branch menu once its state is read. Not another
  // repository instead when the place has moved on or the repository is gone.
  takeAsk(ask, place, list, cx) {
    this.menuWant = null;
    if (ask.cwd !== place.cwd || Date.now() - ask.at > ASK_FOR) return;
    const name = this.repoName(ask.root);
    if (!list.includes(ask.root)) { this.note = `${name} is not among the repositories here now: its branches are not shown`; return; }
    // An open question or one being read stays as it is: the switch would drop it.
    if (this.confirm || this.asking) { this.note = `Finish or cancel the open question first, then click the branch again for the branches of ${name}`; return; }
    this.choose(ask.root, cx, false);
    this.setPrefs({ view: "log" });
    this.menuWant = { root: ask.root, at: ask.at };
  }

  // A click on a branch in Changes reaches this tab as a redraw (shared state changed): taken once, then read.
  askNow(cx) {
    const ask = branchesAsked(this.space), id = ask ? `${ask.at} ${ask.root}` : null;
    if (id && id !== this.askSeen) {
      this.askSeen = id;
      if (Date.now() - ask.at < ASK_FOR) { this.ask = ask; this.load(cx, { force: true }); }
    }
    if (this.menuWant) this.menuDue(cx);
  }

  // The asked menu opens once that repository is read, in this tab while it is shown, unless something newer came first.
  menuDue(cx) {
    const w = this.menuWant;
    if (!w) return;
    const tab = this.tab();
    if (this.ask || w.root !== this.root || Date.now() - w.at > ASK_FOR || this.confirm || (tab && !this.shownNow())) this.menuWant = null;
    else if (tab && this.snap?.root === w.root) { this.menuWant = null; this.headMenu(cx); }
  }

  // Another repository of the row: its own ticks and draft message.
  choose(root, cx, reload = true) {
    if (this.menuWant && this.menuWant.root !== root) this.menuWant = null;
    if (this.root === root) return;
    if (this.root) this.drafts.set(this.root, { summary: this.summary.value(), body: this.body.value() });
    if (this.amendMode()) this.amendMode().text = this.amendText.value();
    const d = this.drafts.get(root) ?? { summary: "", body: "" };
    this.amendText.set_value(this.amendMode(root)?.text ?? "");
    this.root = root; this.snap = null; this.focus = null; this.diff = diffState([]); this.diffKey = null; this.undo = null; this.forceWhy = null; this.note = null; this.confirm = null; this.menu = null; this.resultAt = 0;
    this.screen = null; this.armed = null; this.pickView = null; this.pickWhy = null;
    this.summary.set_value(d.summary); this.body.set_value(d.body);
    this.logChose();
    if (reload) this.load(cx, { force: true });
  }

  // The rows that go into the commit, a file with some blocks ticked too.
  ticked() {
    return (this.snap?.rows ?? []).filter((r) => tickable(r) && this.fileState(r) !== false);
  }
  isTicked(key) {
    const m = this.amendMode();
    return m ? m.ticked.has(key) : !this.offSet(this.root).has(key);
  }

  // All blocks of a file ticked; one whose blocks aren't read yet goes back to whole.
  pickAll(root, key) {
    const set = this.pickSet(root), rec = set.get(key);
    if (!rec) return;
    if (!rec.keys?.length) set.delete(key);
    else { rec.off = new Set(); rec.changed = false; rec.seq = ++this.pickSeq; }
  }

  // A file's tick: ticked goes unticked, unticked or partial goes whole.
  toggle(key, cx) {
    const m = this.amendMode(), row = this.snap?.rows.find((r) => r.key === key);
    if (m) { if (m.ticked.has(key)) m.ticked.delete(key); else m.ticked.add(key); return cx.notify(); }
    const off = this.offSet(this.root);
    if (row && this.fileState(row) === true) off.add(key);
    else { off.delete(key); this.pickAll(this.root, key); }
    cx.notify();
  }

  toggleAll(cx) {
    const m = this.amendMode(), rows = (this.snap?.rows ?? []).filter(tickable);
    if (m) {
      if (rows.length && rows.every((r) => m.ticked.has(r.key))) m.ticked.clear(); else for (const r of rows) m.ticked.add(r.key);
      return cx.notify();
    }
    const off = this.offSet(this.root);
    if (rows.length && rows.every((r) => this.fileState(r) === true)) for (const r of rows) off.add(r.key);
    else { off.clear(); for (const r of rows) this.pickAll(this.root, r.key); }
    cx.notify();
  }

  message() {
    const summary = this.summary.value().trim(), body = this.body.value().trim();
    return summary ? (body ? `${summary}\n\n${body}` : summary) : "";
  }

  // The repository's name as its chip shows it.
  repoName(root) {
    return this.repos.length > 1 && this.home && root.startsWith(this.home + "/") ? root.slice(this.home.length + 1) : base(root);
  }

  // A confirmation built after a wait opens only if the same repository and branch are still on screen.
  stillOn(snap) {
    if (this.root === snap.root && this.snap?.root === snap.root && this.snap.branch === snap.branch) return true;
    this.note = `Not asked: you moved to ${this.root === snap.root ? `branch ${this.snap?.branch ?? "(detached)"}` : this.repoName(this.root ?? "")} meanwhile. Click again here if you still want it.`;
    return false;
  }

  // Restore of the branch the last write here deleted: while its name has a place, as Restore checks it.
  branchBackOffer(rec) {
    const b = rec?.branchBack;
    if (!b || rec.root !== this.root) return null;
    const L = this.view() === "log" ? this.logState() : null, names = L?.tree ? L.tree.local.map((x) => x.name) : this.headNames;
    return names && edit.placeWhy(names, b.name, true) ? null : b;
  }
  branchRestoreClick(cx) {
    const snap = this.snap, b = this.branchBackOffer(snap ? shared(snap.key) : null);
    if (!b) return;
    const why = branchops.branchWhy("restore", null, this.branchCtx());
    if (why) { this.note = why; return cx.notify(); }
    this.start(cx, { root: snap.root, key: snap.key, back: b }, "restoreBranch", `Restore ${b.name}`, edit.restore);
  }

  // While a confirmation is open nothing under it acts: a click on its backdrop may reach what is drawn beneath.
  act(fn, always = false) { return (e, cx) => { this.menuWant = null; if (!always && this.confirm) return; fn(e, cx); }; }

  // ---- Writes

  start(cx, req, op, label, work) {
    const key = req.key;
    if (!ops.startOp(cx, { key, op, label, root: req.root }, (lock) => work(req, lock))) {
      this.note = "Another git write is running in this repository: wait for it to finish.";
      cx.notify();
      return;
    }
    // Another write in this worktree: an apply's Abort no longer knows what is its own.
    if (!KEEPS_MARK.has(op) && this.snap?.root === req.root && this.snap.gitDir) ops.writeMark(this.snap.gitDir, null);
    this.waiting = { key, root: req.root, started: shared(key)?.started };
    this.confirm = null; this.note = null;
    cx.notify();
  }

  // An operation this view started has ended: the message goes after a commit; after an undo it comes back into an
  // empty field (a draft stays) and goes again after the Redo if nobody edited it; a done Amend ends its mode.
  follow(cx) {
    const w = this.waiting, done = w ? shared(w.key) : null;
    if (done?.state === "running" && ops.interrupted(w.key)) this.waiting = null;
    else if (done && done.state !== "running" && done.started === w.started) {
      this.waiting = null;
      // A checkout from the tree: the log goes on to the branch it is on now.
      if (done.switched && this.logs.get(w.root)) this.logs.get(w.root).filter = "HEAD";
      // A renamed branch: the log filtered by it goes on to its new name.
      if (done.renamed && this.logs.get(w.root)?.filter === done.renamed.from) this.logs.get(w.root).filter = done.renamed.to;
      const here = w.root === this.root;
      const field = () => here ? { summary: this.summary.value(), body: this.body.value() } : this.drafts.get(w.root) ?? { summary: "", body: "" };
      const put = (summary, body) => {
        if (here) { this.summary.set_value(summary); this.body.set_value(body); }
        if (summary || body || !here) this.drafts.set(w.root, { summary, body }); else this.drafts.delete(w.root);
      };
      if (done.committed) put("", "");
      if (done.undone) {
        const f = field(), m = done.undone.message ?? "", nl = m.indexOf("\n");
        if (!f.summary.trim() && !f.body.trim()) {
          const summary = nl < 0 ? m : m.slice(0, nl), body = nl < 0 ? "" : m.slice(nl + 1).replace(/^\n+/, "");
          put(summary, body);
          this.returned.set(w.root, { sha: done.undone.sha, summary, body });
        }
      }
      if (done.redone) {
        const back = this.returned.get(w.root), f = field();
        if (back?.sha === done.redone.sha && f.summary === back.summary && f.body === back.body) put("", "");
        this.returned.delete(w.root);
      }
      if (done.amended && this.amendMode(w.root)?.target.sha === done.amended.old) {
        this.amends.delete(w.root);
        if (here) this.amendText.set_value("");
      }
      // A refusal for conflict markers: the next press of the same button does it as it is.
      const m = done.markers;
      if (m && here) this.armed = { kind: m.continue ? "continue" : m.again ? "again" : "mark", path: m.path ?? null, sig: m.sig, at: Date.now() };
      if (done.undone) {
        const off = this.offSet(w.root);
        for (const k of [...off]) if (done.undone.paths.some((p) => k === p || k.split("\0").includes(p))) off.delete(k);
      }
      this.followPicks(w, done);
    }
    const key = this.snap?.key, rec = key ? shared(key) : null;
    if (rec && rec.state !== "running" && (rec.finished ?? 0) > this.finished) { this.finished = rec.finished; this.load(cx, { force: true }); }
  }

  // The picks after a write of this view: a commit or Redo leaves the rest of its partial files unticked, an Undo
  // brings its picks back for the next read to check, a refusal for a changed file asks to pick again.
  followPicks(w, done) {
    const set = this.pickSet(w.root), off = this.offSet(w.root);
    const sha = done.committed ?? done.redone?.sha, mine = sha ? ops.lastCommits(w.key).find((c) => c.sha === sha) : null;
    if (mine?.parts) {
      for (const path of Object.keys(mine.parts)) {
        const rec = set.get(path);
        if (rec?.keys?.length) { rec.off = new Set(rec.keys); rec.changed = false; rec.seq = ++this.pickSeq; }
        else { set.delete(path); off.add(path); }
      }
    }
    for (const [path, p] of Object.entries(done.undone?.commit?.parts ?? {})) {
      off.delete(path);
      set.set(path, { from: p.from, to: p.to, keys: null, picked: new Set(p.picked.map(rangeKey)), total: p.total, off: new Set(), changed: false, seq: ++this.pickSeq });
    }
    const rec = done.changed ? set.get(done.changed) : null;
    if (rec) { if (rec.keys) rec.off = new Set(rec.keys); rec.changed = true; rec.seq = ++this.pickSeq; }
  }

  commitClick(cx, push = false) {
    const snap = this.snap;
    if (!snap || !this.ticked().length || !this.message() || this.commitWhy(push) || this.amendMode()) return;
    cx.spawn(async (cx) => {
      const warnings = await ops.warnings(snap.root), out = push ? await ops.outgoing(snap.root, snap) : null;
      // Ticks and blocks can change while git answers: the request is taken after it.
      if (!this.stillOn(snap) || this.amendMode()) return cx.notify();
      const why = this.commitWhy(push);
      if (why) { this.note = `Not asked: ${why}.`; return cx.notify(); }
      const rows = this.ticked(), message = this.message(), parts = this.partsNow(rows), names = Object.keys(parts);
      if (!rows.length || !message) return cx.notify();
      const req = { ...snap, message, rows, parts };
      // A partial commit always asks: the confirmation is where the picked blocks are named.
      const some = names.length ? [`Only the ticked blocks of ${names.map((n) => `${n} (${parts[n].picked.length} of ${parts[n].total})`).join(", ")}: the other blocks stay uncommitted.`] : [];
      const subject = message.split("\n")[0], where = this.repoName(snap.root);
      if (push) {
        const t = snap.sync.target;
        this.confirm = { title: `${where}: commit and push to ${t.remote}/${t.name}`, ok: "Commit and Push", warnings,
          lines: [`Commits ${rows.length} file(s) to ${snap.branch}, then sends it to ${t.remote}/${t.name} at ${snap.url?.url}: one branch, no tags, no submodules.`,
            ...some, ...(snap.sync.note ? [snap.sync.note] : [])],
          listTitle: "Commits that go:", list: [{ text: `new       ${subject}` }, ...out.rows.map((c) => ({ text: `${c.sha}  ${c.subject}` }))], more: out.more,
          run: () => this.start(cx, req, "commitPush", `Commit and push to ${snap.branch}`, ops.commitAndPush) };
      } else if (warnings.length || names.length) {
        this.confirm = { title: `${where}: commit to ${snap.branch}`, ok: "Commit", warnings, lines: [`${rows.length} file(s): ${subject}`, ...some],
          run: () => this.start(cx, req, "commit", `Commit to ${snap.branch}`, ops.commit) };
      } else this.start(cx, req, "commit", `Commit to ${snap.branch}`, ops.commit);
      cx.notify();
    });
  }

  // Why Commit (and Push) can't be clicked now, or null.
  commitWhy(push) {
    const s = this.snap;
    if (!s) return "Loading...";
    if (s.stop) return stopWhy(s.stop);
    if (unmergedIn(s)) return UNMERGED_WHY;
    const picks = this.pickSet(this.root), off = this.offSet(this.root);
    for (const r of this.amendMode() ? [] : s.rows) {
      const rec = picks.get(r.key);
      if (!rec || off.has(r.key)) continue;
      if (rec.changed) return `${r.path} changed while you picked its blocks: pick them again, or tick the file to take it whole`;
      if (!rec.keys) return rec.error ? `The blocks of ${r.path} can't be read (${rec.error}): tick the file to take it whole` : `Reading the blocks of ${r.path}...`;
    }
    if (!this.ticked().length) return s.rows.some(tickable) ? "Tick at least one file" : "Nothing to commit";
    const clash = ops.renameClash(this.ticked(), s.rows);
    if (clash) return clash;
    if (!this.summary.value().trim()) return "Write a summary first";
    if (!push) return null;
    const state = s.sync.state;
    if (state === "pull" && this.afterReset()) return "The reset isn't on the server yet: Reset again first";
    if (state === "pull" || state === "force") return `${s.sync.target.remote}/${s.sync.target.name} has commits this branch doesn't: Pull or Force push first`;
    if (state !== "push" && state !== "publish" && state !== "fetch") return s.sync.why ?? "No place to push to";
    if (s.url?.error) return s.url.error;
    return null;
  }

  syncClick(cx) {
    const snap = this.snap, s = snap?.sync, t = s?.target;
    if (!snap || !t || this.asking) return;
    if (unmergedIn(snap) && s.state !== "fetch") { this.note = `Not done: ${UNMERGED_WHY}.`; return cx.notify(); }
    if (s.state === "fetch") return this.start(cx, snap, "fetch", `Fetch ${t.remote}`, ops.fetch);
    if (s.state === "pull") {
      cx.spawn(async (cx) => {
        const warnings = await ops.warnings(snap.root), label = `Pull ${DOWN}${s.behind} into ${snap.branch}`;
        if (warnings.length && !this.stillOn(snap)) return cx.notify();
        if (warnings.length) this.confirm = { title: `${this.repoName(snap.root)}: ${label}`, ok: "Pull", warnings, lines: [`Fast-forward ${snap.branch} to ${t.remote}/${t.name} as of the last fetch (${ops.short(t.sha)}). No merge commit, nothing stashed.`],
          run: () => this.start(cx, snap, "pull", label, ops.pull) };
        else this.start(cx, snap, "pull", label, ops.pull);
        cx.notify();
      });
      return;
    }
    if (s.state === "push" || s.state === "publish") {
      if (snap.url?.error) { this.note = snap.url.error; cx.notify(); return; }
      cx.spawn(async (cx) => {
        const out = await ops.outgoing(snap.root, snap), publish = s.state === "publish";
        if (!this.stillOn(snap)) return cx.notify();
        this.confirm = { title: `${this.repoName(snap.root)}: ${publish ? "publish" : "push"} ${snap.branch}`, ok: publish ? "Publish" : "Push", warnings: [],
          lines: [`To ${t.remote}/${t.name} at ${snap.url.url}: ${ops.short(snap.head)}, one branch, no tags, no submodules.`, ...(s.note ? [s.note] : [])],
          listTitle: "Commits that go:", list: out.rows.map((c) => ({ text: `${c.sha}  ${c.subject}` })), more: out.more,
          run: () => this.start(cx, snap, publish ? "publish" : "push", `${publish ? "Publish" : "Push"} ${snap.branch}`, ops.push) };
        cx.notify();
      });
      return;
    }
    if (s.state === "force" && !this.forceWhy) {
      this.asking = "force"; this.note = null;
      cx.spawn(async (cx) => {
        try {
          const plan = await ops.forcePlan(snap.root);
          if (!plan.ok) { this.note = `Force push isn't available: ${plan.why}`; this.forceLazygit = true; return; }
          const p = plan.plan, req = { root: snap.root, key: snap.key, branch: snap.branch, plan: p };
          if (!this.stillOn(snap)) return;
          this.confirm = { title: `${this.repoName(snap.root)}: force push ${p.branch} -> ${p.remote}/${p.name}`, ok: "Force push", danger: true, warnings: [],
            lines: [`${p.url}: ${p.name} becomes ${ops.short(p.head)}.`,
              "Refused if the server branch moved since your last fetch, or has commits that were never in this branch. Commits you saw and dropped are not protected: check the list."],
            listTitle: `${plan.total} commit(s) disappear from ${p.remote}/${p.name}${plan.others ? `, ${plan.others} not yours` : ""}${plan.me ? "" : " (no user.email: can't tell whose)"}:`,
            list: plan.lost.map((c) => ({ text: `${c.short}  ${c.author}  ${c.subject}`, other: c.other })), more: plan.total - plan.lost.length,
            run: () => this.start(cx, req, "force", `Force push ${p.branch}`, ops.force) };
        } catch (e) { this.note = String(e?.message ?? e); }
        finally { this.asking = false; cx.notify(); }
      });
      cx.notify();
    }
  }

  // What the one sync button does now, or null: the branch line and the tree's menu both show it.
  syncAction() {
    const snap = this.snap, s = snap?.sync;
    if (!snap || snap.stop || !snap.branch || !s) return null;
    const target = s.target ? `${s.target.remote}/${s.target.name}` : null, enabled = !this.asking && !ops.busy(snap.key);
    if (unmergedIn(snap) && s.state !== "fetch" && s.state !== "none" && s.state !== "split") return { label: s.state === "pull" ? `Pull ${DOWN}${s.behind}` : s.state === "force" ? "Force push" : s.state === "publish" ? "Publish branch" : `Push ${UP}${s.ahead}`, tip: UNMERGED_WHY, enabled: false };
    if (s.state === "publish") return { label: "Publish branch", tip: `Create ${target} on the server and make it the upstream`, primary: true, enabled };
    if (s.state === "push") return { label: `Push ${UP}${s.ahead}`, tip: `Send ${s.ahead} commit(s) to ${target}`, primary: true, enabled };
    if (s.state === "pull" && !this.afterReset()) return { label: `Pull ${DOWN}${s.behind}`, tip: `Fast-forward to ${target} as of the last fetch: no merge, no stash`, primary: true, enabled };
    if (s.state === "force") return { label: this.asking === "force" ? "Asking the server..." : `Force push ${UP}${s.ahead} ${DOWN}${s.behind}`, danger: true, enabled: enabled && !this.forceWhy,
      tip: this.forceWhy ?? `${target} has ${s.behind} commit(s) this branch doesn't: a force push replaces them, after a list of what disappears` };
    if (s.state === "fetch") return { label: "Fetch", tip: `Ask ${s.target.remote} what is new`, enabled, fetch: true };
    return null;
  }

  // A reset of this branch done here but not sent: the server branch still has what it replaced, and a pull would bring it back.
  afterReset() {
    const snap = this.snap;
    return snap?.branch ? ops.unsentReset(snap.key, snap.branch, snap.head) : null;
  }

  // The Reset button: not on a main or default branch (as known without the network), not where lazygit is the way, not
  // without one place to push to, not when the branch and its server branch already are the default branch.
  resetOffer() {
    const snap = this.snap, s = snap?.sync;
    if (!snap || this.on || snap.stop || !snap.branch || !s?.target || s.state === "none" || s.state === "split") return null;
    if (ops.PROTECTED.includes(snap.branch) || snap.branch === snap.defaultBranch || snap.rows.some((r) => r.kind === "conflict")) return null;
    if (snap.defaultTip && snap.head === snap.defaultTip && !s.ahead && !s.behind) return null;
    const def = snap.defaultBranch;
    return { label: `Reset to ${def ?? "default branch"}`,
      tip: `The branch was merged: ${snap.branch} becomes a fresh copy of ${s.target.remote}/${def ?? "<the server's default branch>"} here and on the server. First you see what would disappear.` };
  }

  // Asks the server and fetches under the repository's lock, then shows what the reset would do.
  resetClick(cx) {
    const snap = this.snap;
    if (!snap || this.asking) return;
    this.asking = "reset"; this.note = null;
    const started = ops.withLock(cx, snap.key, async (lock, cx) => {
      try {
        const r = await reset.prepare(snap, lock);
        if (!r.ok) { this.note = `Reset isn't available: ${r.why}${r.list?.length ? `: ${r.list.slice(0, 12).join(", ")}${r.list.length > 12 ? ` and ${r.list.length - 12} more` : ""}` : ""}.`; return; }
        const warnings = await ops.warnings(snap.root);
        if (!this.stillOn(snap)) return;
        const p = r.plan, c = { ...reset.describe(p, this.repoName(snap.root)), warnings };
        c.run = () => this.start(cx, { root: p.root, key: p.key, plan: p, anyway: warnings.some((w) => w.agents), resetLocal: Boolean(c.tick?.on) },
          "reset", `Reset ${p.branch} to ${p.remote}/${p.def}`, reset.run);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  }

  updateAll(cx, force = null) {
    const roots = force ? [force] : this.repos;
    cx.spawn(async (cx) => {
      const list = [];
      for (const root of roots) {
        const st = await repoState(root, null).catch(() => null);
        if (st) list.push({ root, key: ops.opKey(null, st.common) });
      }
      if (!ops.startUpdateAll(cx, this.space, list, { force })) this.note = "Update all is already running";
      cx.notify();
    });
  }

  openLazygit(cx) {
    const root = this.root, tab = this.tab();
    if (!root || this.on || this.opening || !tab) return;
    const open = openedPane(this.space, "lazygit", root);
    if (open) { selectTab(open.tab, this.space, tab); return; }
    this.opening = true;
    const place = this.place();
    cx.spawn(async (cx) => {
      try {
        const why = await guardCheck(root);
        const result = why ?? await launch("lazygit", { space: this.space, from: tab, place, dir: root, target: root, name: "lazygit", sleep: (ms) => cx.sleep(ms) });
        if (result !== "focused" && result !== "opened" && result !== "starting") this.note = result;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.opening = false; cx.notify(); }
    });
    cx.notify();
  }

  closeTab() {
    const tab = this.tab(), from = tab ? openedFrom(tab) : null;
    if (!tab) return;
    if (from && spaces().some((s) => s.tabs.some((t) => t.id === from))) run("tab.select", { id: from });
    run("tab.close", { id: tab });
  }

  // Esc closes the confirmation, then (Log) clears the search field in focus, then closes the diff area.
  key(ev, cx) {
    this.menuWant = null;
    if (ev.key === "escape") {
      if (this.menu) { this.menu = null; cx.notify(); return cx.stop_propagation(); }
      if (this.confirm) { this.confirm = null; cx.notify(); return cx.stop_propagation(); }
      if (this.view() === "log" && this.logEscape(cx)) return cx.stop_propagation();
      return;
    }
    if (ev.key === "enter" && ev.modifiers.platform && !this.confirm && this.view() === "commit" && !this.screenNow()) {
      if (!this.amendMode()) this.commitClick(cx, ev.modifiers.shift);
      else if (!ev.modifiers.shift) this.amendClick(cx);
      return cx.stop_propagation();
    }
  }

  // ---- Drawing

  button(t, id, label, { tip = null, action = null, primary = false, danger = false, warn = false, enabled = true, always = false } = {}) {
    const bg = !enabled ? t.raised : danger ? t.ansi1 : warn ? t.blocked : primary ? t.solid : t.raised;
    const fg = !enabled ? t.dim : danger || warn ? t.background : primary ? t.solid_foreground : t.foreground;
    return div().id(id).h(28).px(12).flex().flex_none().items_center().rounded(6).text_size(12.5).bg(bg).text_color(fg)
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .when(enabled && Boolean(action), (e) => e.cursor_pointer().on_click(this.act(action, always))).child(label);
  }

  icon(t, id, file, tip, action) {
    return h_flex().id(id).size(28).flex_none().items_center().justify_center().rounded(6).text_color(t.muted).tooltip(tip)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(this.act(action)).child(svg(`mods/workflow-git/${file}`).size(14));
  }

  // A tick drawn without a handler: rows of a virtual list can't have one.
  boxMark(t, state) {
    return div().size(14).flex_none().flex().items_center().justify_center().rounded(3).border_1()
      .border_color(state ? t.accent : t.muted).bg(state === true ? t.accent : t.background)
      .when(state === true, (e) => e.child(svg("mods/workflow-git/check.svg").size(10).text_color(t.accent_foreground)))
      .when(state === "some", (e) => e.child(div().w(7).h(2).rounded(1).bg(t.accent)));
  }

  tickBox(t, id, state, action, always = false) {
    return div().id(id).size(16).flex_none().flex().items_center().justify_center().rounded(4).border_1().cursor_pointer()
      .border_color(state ? t.accent : t.muted).bg(state === true ? t.accent : t.background).on_click(this.act(action, always))
      .when(state === true, (e) => e.child(svg("mods/workflow-git/check.svg").size(12).text_color(t.accent_foreground)))
      .when(state === "some", (e) => e.child(div().w(8).h(2).rounded(1).bg(t.accent)));
  }

  repoChip(t, root) {
    const i = this.info.get(root) ?? {}, on = root === this.root;
    const name = this.repoName(root);
    const tip = i.error ? i.error : `${root}\n${i.branch ?? "(detached)"}${i.upstream ? ` -> ${i.upstream}: ${i.ahead} to push, ${i.behind} to pull (as of the last fetch)` : ", no server branch"}${i.count ? `\n${i.count} uncommitted` : ""}`;
    return h_flex().id(`repo-${root}`).h(30).px(10).gap(6).items_center().rounded(7).border_1().cursor_pointer().text_size(12)
      .border_color(on ? t.accent : t.border).when(on, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click(this.act((_e, cx) => this.choose(root, cx)))
      .child(div().font_medium().child(name))
      .child(div().text_color(t.muted).max_w(160).truncate().child(i.branch ?? (i.error ? "error" : "...")))
      .when(i.ahead > 0, (e) => e.child(div().text_color(t.ansi2).child(`${UP}${i.ahead}`)))
      .when(i.behind > 0, (e) => e.child(div().text_color(t.ansi4).child(`${DOWN}${i.behind}`)))
      .when(i.count > 0, (e) => e.child(div().px(5).rounded(4).bg(t.blocked + "33").text_size(10.5).text_color(t.blocked).child(String(i.count))));
  }

  header(t) {
    const rec = ops.updateRecord(this.space), running = rec?.state === "running" && !ops.updateInterrupted(this.space);
    return h_flex().flex_none().min_h(46).px(10).py(8).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().font_semibold().text_size(14).pr(4).child("Git"))
      .when(!this.on, (e) => e.child(this.viewSwitch(t)))
      .child(h_flex().flex_1().min_w(0).flex_wrap().gap(6).children(this.repos.map((r) => this.repoChip(t, r))))
      .when(!this.on && this.repos.length > 0, (e) => e.child(this.button(t, "git-update-all", running ? "Updating..." : "Update all",
        { tip: "Fetch every repository here and fast-forward each local branch that only fell behind its server branch. Nothing is merged, rebased or stashed.", action: (_e, cx) => this.updateAll(cx), enabled: !running })))
      .when(!this.on && Boolean(this.root) && hasLazygit(), (e) => e.child(this.button(t, "git-lazygit", this.opening ? "lazygit..." : "lazygit",
        { tip: "Branches, rebase, stash, conflicts: lazygit in a tab of its own", action: (_e, cx) => this.openLazygit(cx), enabled: !this.opening })))
      .child(this.icon(t, "git-close", "close.svg", "Close and go back", () => this.closeTab()));
  }

  // The branch line: where it pushes and the one button that does what can be done now.
  syncBar(t) {
    const snap = this.snap, s = snap?.sync;
    if (!snap || snap.stop || !snap.branch) return null;
    const target = s.target ? `${s.target.remote}/${s.target.name}` : null, a = this.syncAction();
    const enabled = !this.asking && !ops.busy(snap.key);
    const button = a ? this.button(t, "git-sync", a.label, { tip: a.tip, action: (_e, cx) => this.syncClick(cx), primary: a.primary, danger: a.danger, enabled: a.enabled }) : null;
    let side = s.why ?? "";
    if (s.state === "pull" && this.afterReset()) side = `Reset here, not sent: ${target} still has what the reset replaces, and a pull would bring it back. Reset again to send it.`;
    else if (s.state === "force") side = this.forceWhy ?? `Diverged from ${target}: ${s.ahead} here, ${s.behind} there`;
    else if (s.state === "fetch") side = `Up to date with ${target}, checked ${s.fetchedAt ? minutes(s.fetchedAt) : "never"}`;
    if (s.note && s.state !== "force") side = `${side ? `${side}. ` : ""}${s.note}`;
    const protectedBranch = ops.PROTECTED.includes(snap.branch) || snap.branch === snap.defaultBranch;
    const offer = this.resetOffer();
    const resetButton = offer ? this.button(t, "git-reset", this.asking === "reset" ? "Asking the server..." : offer.label, { tip: offer.tip, action: (_e, cx) => this.resetClick(cx), enabled }) : null;
    return h_flex().flex_none().px(12).py(7).gap(10).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/workspace-chrome/git-branch.svg").size(14).flex_none().text_color(protectedBranch ? t.blocked : t.muted))
      .child(div().flex_none().font_medium().max_w(260).truncate().child(snap.branch))
      .when(Boolean(target), (e) => e.child(div().flex_none().text_color(t.dim).text_size(12).child(`-> ${target}`)))
      .when(Boolean(button), (e) => e.child(button))
      .when(Boolean(resetButton), (e) => e.child(resetButton))
      .child(div().flex_1().min_w(0).text_size(12).text_color(s.state === "split" || s.state === "none" || this.forceWhy ? t.blocked : t.dim).child(side))
      .when(!button && (s.state === "split" || s.state === "none") && s.remotes.length > 0 && hasLazygit(), (e) => e.child(this.button(t, "git-sync-lazygit", "Open lazygit", { action: (_e, cx) => this.openLazygit(cx) })))
      .when(s.state === "force" && Boolean(this.forceWhy) && hasLazygit(), (e) => e.child(this.button(t, "git-force-lazygit", "Open lazygit", { action: (_e, cx) => this.openLazygit(cx) })));
  }

  // The apply whose unmerged files the banner above the list is about, or null.
  appliedHere() {
    const snap = this.snap, m = snap ? ops.readMark(snap.gitDir) : null;
    return m?.kind === "apply" && m.data?.after && m.head === snap.head && snap.rows.some((r) => r.kind === "conflict") ? m : null;
  }

  // A rebase or merge in progress, a detached HEAD or unmerged files: no writes here, lazygit or a terminal is the way.
  stopBanner(t) {
    const snap = this.snap;
    if (!snap) return null;
    // The conflicts screen says it all in the Commit view; the Log view gets its title and the way there.
    if (this.screenNow()) return this.view() === "log" ? this.conflictBanner(t) : null;
    const unmerged = snap.rows.filter((r) => r.kind === "conflict"), applied = this.appliedHere()?.data.name ?? null, abort = applied ? this.abortOffer() : null;
    const lazygit = hasLazygit(), there = lazygit ? "lazygit" : "a terminal (git status says how)";
    const text = snap.stop === "bisect" ? `A bisect is in progress here. Finish it (git bisect reset) in a terminal${lazygit ? " or lazygit" : ""}; the writes here wait until then.`
      : snap.stop ? `A ${snap.stop} is in progress here (stopped on a conflict, or left unfinished). Finish or abort it in ${there}; commit and push wait until then.`
      : applied ? `${unmerged.length} unmerged file(s) from applying the stash "${applied}" here. ${abort ? `Abort puts the files it changed back as they were; or resolve them in ${there}.` : `Resolve them in ${there}.`}`
      : !snap.branch && snap.head ? "HEAD isn't on a branch (detached): a commit here would belong to no branch. Switch to a branch, or make one here: Log, right click HEAD, New branch from here."
      : unmerged.length ? `${unmerged.length} unmerged file(s): commit and push wait until they are resolved. Resolve them in ${there}.` : null;
    if (!text) return null;
    return h_flex().flex_none().px(12).py(8).gap(10).items_center().bg(t.blocked + "22").border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(12.5).child(text))
      .when(Boolean(abort), (e) => e.child(this.button(t, "git-stop-abort", this.asking === "abort" ? "Reading..." : "Abort", { tip: "Put the files this apply changed back as they were; the entry stays", action: (_e, cx) => this.abortClick(cx), enabled: !ops.busy(snap.key) })))
      .when(lazygit, (e) => e.child(this.button(t, "git-stop-lazygit", "Open lazygit", { action: (_e, cx) => this.openLazygit(cx), primary: true })));
  }

  // The last write in this repository, from any copy of the tab: running, or how it ended, until closed.
  opBanner(t) {
    const key = this.snap?.key, rec = key ? shared(key) : null;
    if (!rec || rec.dismissed) return null;
    const close = this.icon(t, "git-op-close", "close.svg", "Hide", (_e, cx) => this.closeResults(cx));
    if (rec.state === "running" && ops.interrupted(key)) {
      const left = rec.intent?.length ? ` If it stopped during the commit, ${rec.intent.join(", ")} may stay marked as new in the index (intent-to-add): "git rm --cached" takes that back.` : "";
      const part = rec.partial ? ` If the commit was made, the index of ${rec.partial.paths.join(", ")} may show its committed blocks as staged to undo: Fix index brings it in order.` : "";
      const steps = rec.steps?.length ? ` Done before it stopped: ${rec.steps.join(" ")}` : "";
      return v_flex().flex_none().px(12).py(8).gap(5).bg(t.blocked + "1a").border_b(1).border_color(t.border).text_size(12.5)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).font_medium().text_color(t.blocked).truncate().child(`Cut off: ${rec.label}`))
          .when(Boolean(rec.partial) && rec.root === this.root, (e) => e.child(this.fixIndexButton(t, rec, key)))
          .child(close))
        .child(div().child(`Herdr quit, restarted or reloaded the mod while this ran: how far it got is unknown. The list below is the repository as it is now; check the last commit and the server branch before doing it again.${left}${part}${steps}`));
    }
    if (rec.state === "running") {
      return h_flex().flex_none().px(12).py(8).gap(8).items_center().bg(t.accent + "22").border_b(1).border_color(t.border).text_size(12.5)
        .child(div().flex_1().child(`${rec.label}... (${Math.round((Date.now() - rec.started) / 1000)} s)`));
    }
    const good = rec.state === "ok", color = good ? t.ansi2 : rec.state === "failed" ? t.ansi1 : t.blocked;
    const title = rec.committed && good ? `Committed ${ops.short(rec.committed)}  ${rec.subject ?? ""}` : rec.title ? rec.title
      : good ? `Done: ${rec.label}` : rec.state === "unknown" ? `Outcome unknown: ${rec.label}` : rec.state === "warning" ? rec.label : `Not done: ${rec.label}`;
    // committed is git's short sha when the commit couldn't be read back.
    const output = (rec.output ?? "").trim(), undo = Boolean(this.undo && rec.committed) && this.undo.sha.startsWith(rec.committed);
    // The banner of unmerged files above already has Abort and lazygit for this apply.
    const banner = Boolean(rec.abort) && rec.root === this.root && this.appliedHere()?.what === rec.stash?.sha;
    const back = this.restoreOffer(rec), abort = rec.abort && rec.root === this.root && !banner ? this.abortOffer() : null, free = !ops.busy(key);
    const branchBack = this.branchBackOffer(rec), discarded = this.discardedOffer(rec), putBack = this.putBackOffer(rec);
    const redo = this.redoOffer(rec), amendBack = this.amendBackOffer(rec);
    const applyWhy = discarded ? this.stashWhyNow("apply", discarded, { root: this.root }) : null;
    // Undo, Redo and Undo amend move HEAD: not under an operation or unmerged files.
    const locked = this.snap?.stop ? stopWhy(this.snap.stop) : unmergedIn(this.snap) ? UNMERGED_WHY : null;
    const lazygit = ((rec.op === "force" && Boolean(rec.refused)) || (Boolean(rec.abort) && !banner)) && hasLazygit();
    return v_flex().flex_none().px(12).py(8).gap(5).bg(color + "1a").border_b(1).border_color(t.border).text_size(12.5)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).font_medium().text_color(good ? t.foreground : color).truncate().child(title))
        .when(undo, (e) => e.child(this.button(t, "git-undo", "Undo", { tip: locked ?? "Take the commit back: the branch goes to its parent, the files and the index stay as they are", action: (_e, cx) => this.undoClick(cx), enabled: free && !locked })))
        .when(Boolean(redo), (e) => e.child(this.button(t, "git-redo", "Redo", { tip: locked ?? `Put ${ops.short(redo.sha)} back on ${redo.branch ?? "the detached HEAD"}; the files and the index stay as they are`, action: (_e, cx) => this.redoClick(cx), enabled: free && !locked })))
        .when(Boolean(amendBack), (e) => e.child(this.button(t, "git-undo-amend", "Undo amend", { tip: locked ?? `${amendBack.branch} back on ${ops.short(amendBack.old)}; what the amend added stays staged`, action: (_e, cx) => this.undoAmendClick(cx), enabled: free && !locked })))
        .when(Boolean(back), (e) => e.child(this.button(t, "git-stash-restore", "Restore", { tip: `Put "${back.name}" back into the stash list; the files don't change`, action: (_e, cx) => this.restoreClick(cx), enabled: free })))
        .when(Boolean(branchBack), (e) => e.child(this.button(t, "git-branch-restore", "Restore", { tip: `Make ${branchBack.name} again at ${ops.short(branchBack.sha)}, with its settings; the files don't change`, action: (_e, cx) => this.branchRestoreClick(cx), enabled: free })))
        .when(Boolean(discarded), (e) => e.child(this.button(t, "git-discard-apply", "Apply", { tip: applyWhy ?? `Bring back what was discarded: apply "${discarded.name}", after its confirmation`, action: (_e, cx) => this.discardApplyClick(cx), enabled: free && !applyWhy })))
        .when(Boolean(putBack), (e) => e.child(this.button(t, "git-put-back", "Put back", { tip: `Write the discarded files back from "${putBack.name}": ${putBack.paths.length} file(s)`, action: (_e, cx) => this.putBackClick(cx), enabled: free })))
        .when(Boolean(abort), (e) => e.child(this.button(t, "git-op-abort", this.asking === "abort" ? "Reading..." : "Abort", { tip: "Put the files this apply changed back as they were; the entry stays", action: (_e, cx) => this.abortClick(cx), enabled: free })))
        .when(Boolean(rec.indexLeft?.length && rec.partial) && rec.root === this.root, (e) => e.child(this.fixIndexButton(t, rec, key)))
        .when(lazygit, (e) => e.child(this.button(t, "git-op-lazygit", "Open lazygit", { action: (_e, cx) => this.openLazygit(cx) })))
        .when(Boolean(rec.restore), (e) => e.child(this.button(t, "git-op-copy", this.copied === rec.restore ? "Copied" : "Copy command",
          { tip: rec.restore, action: (_e, cx) => this.copyCommand(rec.restore, cx), always: true })))
        .child(close))
      .when(Boolean(rec.indexNote), (e) => e.child(div().text_color(t.blocked).child(rec.indexNote)))
      .when(Boolean(rec.hint), (e) => e.child(div().text_color(t.foreground).child(rec.hint)))
      .when(Boolean(output) && !(good && rec.committed && !rec.output?.includes("\n")), (e) => e.child(div().id("git-op-output").max_h(180).overflow_y_scroll()
        .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5).text_color(good ? t.muted : t.foreground).child(output)));
  }

  // After a partial commit whose index wasn't brought in order: the same step again, under the lock.
  fixIndexButton(t, rec, key) {
    const locked = this.snap?.stop ? stopWhy(this.snap.stop) : null;
    return this.button(t, "git-fix-index", "Fix index", { tip: locked ?? "Give the index the commit's version of its files, where nothing staged them since",
      action: (_e, cx) => this.start(cx, { root: rec.root, key, partial: rec.partial }, "fixIndex", "Fix index", ops.fixIndex), enabled: !ops.busy(key) && !locked });
  }

  updateBanner(t) {
    const rec = ops.updateRecord(this.space);
    if (!rec) return null;
    const name = (root) => this.home && root.startsWith(this.home + "/") ? root.slice(this.home.length + 1) : base(root);
    const cut = ops.updateInterrupted(this.space), running = rec.state === "running" && !cut, title = rec.title ?? "Update all";
    const skipped = (r, i) => (s, j) => h_flex().gap(8).items_center()
      .child(div().min_w(0).text_color(t.blocked).child(`${s.name}: skipped, ${s.reason}`))
      .when(Boolean(s.agent) && !running, (e) => e.child(this.button(t, `git-update-anyway-${i}-${j}`, "Update anyway",
        { tip: "Fast-forward this branch and its files even though the agent works here", action: (_e, cx) => this.updateAll(cx, r.root) })));
    const repo = (r, i) => h_flex().gap(10).items_start()
      .child(div().w(160).flex_none().truncate().font_medium().child(name(r.root)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .when(Boolean(r.error), (e) => e.child(div().text_color(t.ansi1).child(r.error)))
        .when(!r.error && !r.updated.length && !r.skipped.length, (e) => e.child(div().text_color(t.dim).child("everything up to date")))
        .children(r.updated.map((u) => div().text_color(t.ansi2).child(`${u.name}: updated, ${u.count} commit(s)`)))
        .children(r.skipped.map(skipped(r, i))));
    return v_flex().flex_none().px(12).py(8).gap(4).border_b(1).border_color(t.border).bg(t.raised).text_size(12.5)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().font_medium().text_color(cut ? t.blocked : t.foreground).child(running ? `${title}: ${rec.repos.length} of ${rec.repos.length + rec.pending.length} done...`
          : cut ? `${title} was cut off (Herdr quit or reloaded): ${rec.repos.length} of ${rec.repos.length + rec.pending.length} done, the rest not updated. Run it again to finish.` : title))
        .when(!running, (e) => e.child(this.icon(t, "git-update-close", "close.svg", "Close the table", (_e, cx) => this.closeResults(cx)))))
      .child(div().id("git-update-table").max_h(220).overflow_y_scroll().child(v_flex().gap(3).children(rec.repos.map(repo))));
  }

  noteBanner(t) {
    if (!this.note) return null;
    return h_flex().flex_none().px(12).py(7).gap(8).items_center().bg(t.blocked + "22").border_b(1).border_color(t.border).text_size(12.5)
      .child(div().flex_1().min_w(0).child(this.note))
      .when(Boolean(this.forceLazygit) && hasLazygit(), (e) => e.child(this.button(t, "git-note-lazygit", "Open lazygit", { action: (_e, cx) => this.openLazygit(cx) })))
      .child(this.icon(t, "git-note-close", "close.svg", "Hide", (_e, cx) => this.closeResults(cx)));
  }

  // One result at a time: the newest of the last write here, the Update table and a refusal. One that was replaced
  // doesn't come back when the newer goes, unless it is still running.
  resultBar(t) {
    const key = this.snap?.key, op = key ? shared(key) : null, up = ops.updateRecord(this.space);
    const all = [
      op && !op.dismissed && { at: op.finished ?? op.started ?? 0, running: op.state === "running" && !ops.interrupted(key), draw: () => this.opBanner(t) },
      up && { at: up.finished ?? up.started ?? 0, running: up.state === "running" && !ops.updateInterrupted(this.space), draw: () => this.updateBanner(t) },
      this.note && { at: this.noteAt, running: false, draw: () => this.noteBanner(t) },
    ].filter(Boolean).filter((r) => r.running || r.at >= (this.resultAt ?? 0)).sort((a, b) => b.at - a.at);
    if (!all.length) return null;
    this.resultAt = Math.max(this.resultAt ?? 0, all[0].at);
    return all[0].draw();
  }

  closeResults(cx) {
    const key = this.snap?.key, op = key ? shared(key) : null, up = ops.updateRecord(this.space);
    if (op && !op.dismissed && (op.state !== "running" || ops.interrupted(key))) setShared(key, { ...op, dismissed: true });
    if (up && (up.state !== "running" || ops.updateInterrupted(this.space))) ops.closeUpdateAll(this.space);
    this.note = null; this.forceLazygit = false;
    cx.notify();
  }

  fileRow(t, row, { ticks = true } = {}) {
    const [letter, color, word] = KINDS[row.kind] ?? ["?", "muted", row.kind], open = row.key === this.focus;
    const parts = row.path.split("/"), name = parts.pop();
    const label = row.orig ? `${row.orig} -> ${row.path}` : null;
    const rec = ticks && !this.amendMode() && !this.offSet(this.root).has(row.key) ? this.pickSet(this.root).get(row.key) : null, count = rec ? countOf(rec) : null;
    const blocks = !rec ? null : rec.changed ? "changed - pick again" : count.k < count.total ? `${count.k} of ${count.total}` : null;
    return h_flex().id(`file-${row.key}`).h(28).flex_none().pl(8).pr(6).gap(8).items_center().rounded(6).when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_mouse_down("right", (_e, cx) => this.fileMenuOpen(row.key, cx))
      .child(!tickable(row) || !ticks ? div().size(16).flex_none() : this.tickBox(t, `tick-${row.key}`, this.fileState(row), (_e, cx) => this.toggle(row.key, cx)))
      .child(h_flex().id(`pick-${row.key}`).flex_1().min_w(0).h_full().gap(8).items_center().cursor_pointer().tooltip(`${word}: ${label ?? row.path}`)
        .on_click(this.act((_e, cx) => { this.focus = row.key; this.diffKey = null; cx.spawn(async (cx) => { await this.readDiff(); cx.notify(); }); cx.notify(); }))
        .child(div().w(12).flex_none().text_size(11).font_medium().text_color(t[color] ?? t.muted).child(letter))
        .child(label ? div().flex_1().min_w(0).truncate().child(label)
          : h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().flex_none().max_w(300).truncate().child(name)))
        .when(Boolean(blocks), (e) => e.child(div().flex_none().text_size(11).text_color(rec.changed ? t.blocked : t.dim).child(blocks))));
  }

  changesColumn(t) {
    const snap = this.snap, rows = snap?.rows ?? [], ticked = this.ticked().length, amend = this.amendMode();
    const states = rows.filter(tickable).map((r) => this.fileState(r));
    const all = !states.length ? false : states.every((x) => x === true) ? true : ticked ? "some" : false;
    const writable = Boolean(snap) && !snap.stop && Boolean(snap.branch) && !rows.some((r) => r.kind === "conflict");
    const why = this.commitWhy(false), whyPush = this.commitWhy(true);
    const protectedBranch = snap && (ops.PROTECTED.includes(snap.branch) || snap.branch === snap.defaultBranch);
    const busy = snap && ops.busy(snap.key);
    const whyStash = snap ? this.stashWhyNow("create", null) : "Loading...";
    const stashButton = () => this.button(t, "git-stash-create", this.asking === "stash" ? "Reading..." : "Stash", { tip: whyStash ?? "Put all uncommitted changes aside, ticked or not; Log, Stash brings them back",
      action: (_e, cx) => this.stashCreateClick(cx), enabled: !whyStash && !busy });
    const field = (child) => div().w_full().rounded(6).border_1().border_color(t.border).bg(t.background).px(8).py(5).child(child);
    return v_flex().w(440).flex_none().min_h(0).border_r(1).border_color(t.border)
      .child(h_flex().flex_none().h(36).px(12).gap(10).items_center().border_b(1).border_color(t.border)
        .when(rows.length > 0, (e) => e.child(this.tickBox(t, "tick-all", all, (_e, cx) => this.toggleAll(cx))))
        .child(div().flex_1().text_size(12.5).text_color(t.muted).child(!snap ? (this.error ? "" : "Loading...") : rows.length ? `${rows.length} changed file(s), ${ticked} ticked` : "No changes")))
      .child(div().flex_1().min_h(60).relative()
        .child(v_flex().id("git-files").absolute().inset_0().overflow_y_scroll().p(6)
          .children(rows.slice(0, LIST).map((r) => this.fileRow(t, r)))
          .when(Boolean(snap) && !rows.length, (e) => e.child(div().p(10).text_color(t.dim).child("Nothing to commit. Sync and Update all still work.")))
          .when(rows.length > LIST, (e) => e.child(div().p(8).text_size(11.5).text_color(t.dim).child(`Showing the first ${LIST}; Tick all covers all ${rows.length}`))))
        .child(Scrollbar.vertical("git-files").absolute().inset_0()))
      .when(Boolean(amend) && Boolean(snap), (e) => e.child(this.amendBlock(t, field, stashButton())))
      .when(writable && !amend, (e) => e.child(v_flex().flex_none().p(12).gap(8).border_t(1).border_color(t.border)
        .child(field(Input.new(this.summary).w_full().h(22).text_size(13)))
        .child(field(Textarea.new(this.body).w_full().text_size(12.5)))
        .child(v_flex().gap(2).text_size(11.5).text_color(t.dim)
          .child(div().child("Format: type(scope): description. Types: feat, fix, refactor, docs, test, chore"))
          .children(this.subjects.map((s) => div().truncate().text_color(t.muted).child(s))))
        .child(h_flex().gap(8).items_center()
          .child(this.button(t, "git-commit", `Commit to ${snap.branch}`, { tip: why ?? (protectedBranch ? `${snap.branch} is a main branch: commit here only on purpose (Cmd+Enter)` : "Commit the ticked files (Cmd+Enter)"),
            action: (_e, cx) => this.commitClick(cx), primary: !protectedBranch, warn: protectedBranch, enabled: !why && !busy }))
          .child(this.button(t, "git-commit-push", "Commit and Push", { tip: whyPush ?? "Commit, then push after one confirmation (Cmd+Shift+Enter)", action: (_e, cx) => this.commitClick(cx, true), enabled: !whyPush && !busy }))
          .child(div().flex_1())
          .child(stashButton()))
        .when(Boolean(why) || Boolean(protectedBranch), (e) => e.child(div().text_size(11.5).text_color(protectedBranch && !why ? t.blocked : t.dim)
          .child(why ?? `${snap.branch} is a main branch: the commit goes straight into it`)))));
  }

  diffColumn(t, size) {
    const row = this.snap?.rows.find((r) => r.key === this.focus), now = this.pickNow(row);
    const count = now ? now.pv.keys.filter(now.on).length : 0, changed = Boolean(now?.rec.changed);
    const w = this.pickWhy, whole = w && row && w.root === this.root && w.path === row.key && !this.amendMode() && !this.screenNow();
    const side = now ? (changed ? "changed - pick again" : `${count} of ${now.pv.keys.length} block(s) ticked`) : whole ? `whole only: ${w.why}` : null;
    const header = h_flex().flex_none().h(36).px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12.5)
      .child(div().min_w(0).truncate().child(row ? (row.orig ? `${row.orig} -> ${row.path}` : row.path) : ""))
      .child(div().flex_none().text_color(t.dim).child(row ? KINDS[row.kind]?.[2] ?? "" : ""))
      .when(Boolean(side), (e) => e.child(div().id("workflow-diff-blocks").flex_none().text_size(12).text_color(changed ? t.blocked : t.dim)
        .when(Boolean(now), (e) => e.tooltip("Click a block to tick or untick it, a hunk header for all its blocks")).child(side)));
    const pick = now ? {
      mark: (i) => {
        const list = now.pv.hunks.get(i) ?? (now.pv.first.has(i) ? [now.pv.first.get(i)] : null);
        if (!list?.length) return null;
        const on = list.filter(now.on).length;
        return on === list.length ? true : on ? "some" : false;
      },
      dim: (i) => Boolean(now.pv.owner[i]) && !now.on(now.pv.owner[i]),
      tag: `${now.pv.from}.${now.pv.to}`,
      click: (key, cx) => { const [tag, i] = key.split(":"); this.blockClick(Number(i), cx, tag); },
    } : null;
    return this.diffPane(t, size, { diff: this.diff, id: "workflow-diff", header, empty: row ? null : this.snap ? "Pick a file to see its changes" : null, pick });
  }

  // A diff's lines for both views: the diff and its header come in; the list's id keeps its scroll position.
  // pick: the ticks of the blocks (the Commit view) - mark(i) and dim(i) for line i, click(key, cx), tag in the keys.
  diffPane(t, size, { diff: d, id, header, empty, pick = null }) {
    const height = rowHeight(size), cw = charWidth(size), gutter = Math.ceil(d.gutterChars * cw) + 12, box = pick ? 24 : 0;
    const number = (n) => div().w(gutter).flex_none().pr(8).text_right().text_color(t.dim).child(n === undefined ? "" : String(n));
    const mark = (i) => { const s = pick.mark(i); return div().w(box).h_full().flex_none().flex().items_center().justify_center().when(s !== null, (e) => e.child(this.boxMark(t, s))); };
    const line = (r, i) => {
      if (r.kind === "hunk") return !pick ? div().w_full().h(height).px(12).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text)
        : h_flex().w_full().h(height).flex_none().bg(t.raised).text_color(t.dim).child(mark(i)).child(div().flex_1().min_w(0).pr(12).truncate().child(r.text));
      const off = pick ? pick.dim(i) : false, a = off ? "0a" : "18";
      return h_flex().w_full().h(height).flex_none().when(r.kind === "add", (e) => e.bg(t.ansi2 + a)).when(r.kind === "del", (e) => e.bg(t.ansi1 + a))
        .when(Boolean(pick), (e) => e.child(mark(i)))
        .child(number(r.old)).child(number(r.new))
        .child(div().w(16).flex_none().text_color(off ? t.dim : r.kind === "add" ? t.ansi2 : t.ansi1).child(r.sign ?? ""))
        .child(div().flex_1().min_w(0).truncate().when(off, (e) => e.text_color(t.dim)).child(r.text));
    };
    const list = v_virtual_list(id, d.rows.length, height, (i) => pick ? `${pick.tag}:${i}` : String(i), (range) => {
      const out = [];
      for (let i = range.start; i < range.end; i++) out.push(line(d.rows[i], i));
      return out;
    }).size_full();
    return v_flex().flex_1().min_w(0).min_h(0)
      .child(header)
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(div().id(`${id}-x`).size_full().overflow_x_scrollbar()
          .child(div().w_full().min_w(Math.max(300, d.longest * cw + 2 * gutter + 40 + box)).h_full()
            .child(pick ? list.on_item_click((key, cx) => pick.click(key, cx)) : list)))
        .child(Scrollbar.vertical(id).viewport_from_layout().absolute().inset_0())
        .when(Boolean(empty), (e) => e.child(div().absolute().top(0).p(14).text_color(t.dim).child(empty)))
        .when(d.limited, (e) => e.child(div().absolute().bottom(0).right(0).px(10).py(4).bg(t.raised).text_size(11).text_color(t.dim).child("Showing the first 5,000 lines"))));
  }

  confirmBox(t) {
    // A tick can change what the confirmation says (tick.with); the tick itself and run stay the confirmation's.
    const c = this.confirm.tick?.on && this.confirm.tick.with ? { ...this.confirm, ...this.confirm.tick.with } : this.confirm;
    const blocked = c.warnings.filter((w) => w.agents).length > 0;
    const okWhy = c.named ? (c.named.busy ? "Checking the name..." : c.named.why) : c.okWhy ?? null;
    return div().id("git-confirm-layer").absolute().inset_0().flex().items_center().justify_center().bg(t.background + "cc")
      .child(v_flex().id("git-confirm").w(680).max_h(620).p(16).gap(10).rounded(10).border_1().border_color(c.danger ? t.ansi1 : t.border).bg(t.raised).text_size(12.5)
        .child(div().font_semibold().text_size(14).text_color(c.danger ? t.ansi1 : t.foreground).child(c.title))
        .children(c.lines.map((l) => typeof l === "string" ? div().child(l)
          : div().text_color(l.bad ? t.ansi1 : l.warn ? t.blocked : l.good ? t.ansi2 : t.foreground).when(Boolean(l.warn || l.bad), (e) => e.font_medium()).child(l.text)))
        .children(c.warnings.map((w) => div().px(8).py(6).rounded(6).bg(t.blocked + "22").text_color(t.foreground).child(w.text)))
        .when(Boolean(c.input), (e) => e.child(div().w_full().rounded(6).border_1().border_color(c.named?.why && c.named.text ? t.ansi1 : t.border).bg(t.background).px(8).py(5).child(Input.new(c.input).w_full().h(22).text_size(13))))
        .when(Boolean(c.named?.why), (e) => e.child(div().text_size(12).text_color(c.named.text ? t.ansi1 : t.dim).child(c.named.why)))
        .when(Boolean(c.named?.warn) && !c.named?.why, (e) => e.child(div().text_size(12).text_color(t.blocked).child(c.named.warn)))
        .when(Boolean(c.listTitle), (e) => e.child(div().font_medium().child(c.listTitle)))
        .when(Boolean(c.list?.length), (e) => e.child(div().id("git-confirm-list").max_h(300).overflow_y_scroll().rounded(6).border_1().border_color(t.border).p(6)
          .font_family(settings().font_family ?? "JetBrains Mono").text_size(11.5)
          .children(c.list.map((item) => div().truncate().text_color(item.other ? t.ansi1 : t.foreground).when(Boolean(item.other), (e) => e.font_medium()).child(`${item.other ? "! " : "  "}${item.text}`)))))
        .when(Boolean(c.more), (e) => e.child(div().text_color(t.dim).child(`and ${c.more} more`)))
        .when(Boolean(c.tick), (e) => e.child(h_flex().gap(8).items_center()
          .child(this.tickBox(t, "git-confirm-tick", Boolean(c.tick.on), (_e, cx) => { c.tick.on = !c.tick.on; cx.notify(); }, true))
          .child(div().child(c.tick.label))))
        .when(Boolean(c.tick?.off) && !c.tick?.on, (e) => e.child(div().text_color(t.dim).child(c.tick.off)))
        .child(h_flex().gap(8).justify_end().pt(4)
          .child(this.button(t, "git-confirm-cancel", "Cancel", { action: (_e, cx) => { this.confirm = null; cx.notify(); }, always: true }))
          .child(this.button(t, "git-confirm-ok", blocked ? `${c.ok} anyway` : c.ok, { action: () => c.run(), primary: !c.danger, danger: c.danger, always: true, tip: okWhy, enabled: !okWhy }))));
  }

  render(cx) {
    const t = theme(), size = settings().font_size;
    if (!this.space) return div();
    this.askNow(cx);
    const body = this.on ? div().p(20).text_color(t.dim).child(`This place is on another machine. The Git tab writes only on this computer: commit and push there in a terminal${hasLazygit() ? " or lazygit" : ""}.`)
      : this.error && !this.snap ? div().p(20).text_color(t.ansi1).child(this.error)
      : !this.root ? div().p(20).text_color(t.dim).child(this.loading || !this.loaded ? "Loading..." : "No git repository here")
      : this.view() === "log" ? this.logBody(t, size)
      : h_flex().flex_1().min_h(0).items_stretch().child(this.screenNow() ? this.conflictsColumn(t) : this.changesColumn(t)).child(this.diffColumn(t, size));
    return div().id("git-tab").size_full().relative().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((ev, cx) => this.key(ev, cx))
      .on_size_change((s) => { const z = settings().zoom || 1; this.tabSize = { width: s.width / z, height: s.height / z }; })
      .on_mouse_down("right", (ev, cx) => this.menuAt(ev, cx))
      .child(v_flex().size_full().min_h(0)
        .child(this.header(t))
        .children([this.syncBar(t), this.stopBanner(t), this.resultBar(t)].filter(Boolean))
        .child(body))
      .when(Boolean(this.menu?.at) && !this.confirm, (e) => e.child(this.branchMenu(t) ?? div()))
      .when(Boolean(this.confirm), (e) => e.child(this.confirmBox(t)));
  }
}

Object.assign(GitTab.prototype, logView, stashView, discardView, commitView, conflictView);
