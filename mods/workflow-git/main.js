// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, window, props, checking, nextCommand, shared, setShared, run, home } from "herdr";
import * as alias from "./alias.js";
import { SCOPES, refsSignature, readLog, readCommit, readSync, refLabel, ago, stamp } from "./history.js";
import { READ } from "./diff.js";
import { drawGraph, ROW } from "./graph.js";
import Viewer from "./viewer.js";
import GitTab from "./gittab.js";
import { CodeNav, Places } from "./codenav.js";
import { placeOf, selectTab, showGit, diffRequest, historyRequest, showDiff, shownDiff } from "./tabs.js";
import { commitViewNext } from "./gitlog.js";
import { sidebarTitle } from "./conflicts.js";
import { popupMenu } from "./menu.js";
import { repoState, unsavedIn, unsavedPlace, hasLazygit } from "./git.js";
import { launch, openedPane, guardCheck, checkLazygit } from "./launch.js";
import { nested, picked, nestedRepos } from "./repos.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// Follows the focused pane; a tab this mod opened (viewer, lazygit, micro) stands for the place it was opened from.
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const place = f?.tab ? placeOf(f.tab) : null;
  if (place) return { cwd: place.cwd, on: place.on ?? null };
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());
const PAGE = 300;

// Hidden names (workflow-privacy): the remote's name stays, its branch is made up.
function shownUpstream(up) {
  const i = up.indexOf("/");
  return i > 0 ? up.slice(0, i + 1) + alias.branch(up.slice(i + 1)) : alias.branch(up);
}
const shownRepo = (rel, hidden) => hidden ? rel.split("/").map(alias.project).join("/") : rel;

class Panel {
  init(_props, cx) {
    this.files = []; this.handle = cx.focus_handle();
    this.mode = localStorage.getItem("mode") === "history" ? "history" : "changes";
    this.scope = SCOPES.some(s => s.id === localStorage.getItem("scope")) ? localStorage.getItem("scope") : "local";
    this.history = null; this.detail = null; this.historyRef = null;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    // keys.json: "alt-h": "workflow-git.history"
    if (!checking()) cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "history" || command === "changes") this.setMode(command, cx);
      }
    });
  }

  refreshIfDue(cx) {
    checkLazygit(cx);
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    // A hidden panel isn't drawn, so only this timer sees the focus move; the top bar's Git button waits for it.
    if (key() !== context.key) { this.refresh(cx); return; }
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.files = []; this.repo = null; this.menu = null;
      this.error = null; this.note = null; this.actionNote = null; this.limited = false;
      this.loading = false; this.repos = null; this.history = null; this.detail = null; this.historyRef = null;
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      this.useRoot(null, on);
      return;
    }
    if (this.loading) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        let root = top.code === 0 ? top.stdout.trim() : null;
        if (root === null) {
          const { repos, counts } = await nestedRepos(cwd, on);
          if (!this.current(context)) return;
          this.repos = repos.length ? { home: cwd, list: repos, counts } : null;
          const want = picked.get(JSON.stringify([on, cwd]));
          root = repos.includes(want) ? want : repos.find((repo) => counts[repo] > 0) ?? repos[0] ?? null;
        } else this.repos = null;
        if (root === null) { this.useRoot(null, on); this.root = null; this.repo = null; this.files = []; this.error = "Not a git repository"; return; }
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const repo = await repoState(root, on).catch(() => null);
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        const opTitle = on ? null : await sidebarTitle(root, on, repo, files.filter((f) => f.status === "U").map((f) => f.path)).catch(() => null);
        if (!this.current(context)) return;
        this.useRoot(root, on);
        this.root = root; this.on = on; this.repo = repo; this.opTitle = opTitle; this.hasHead = hasHead; this.files = files; this.limited = entries.length > 1000; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        if (this.mode === "history" && this.current(context)) this.loadHistory(cx);
        if (this.current(context)) this.loadSync(cx);
        cx.notify();
      }
    });
  }

  // Another repo of the same project home: a fresh visit, so a load still running for the old one is dropped.
  choose(repo, cx) {
    const { on } = location();
    picked.set(JSON.stringify([on, this.repos.home]), repo);
    nested.delete(JSON.stringify([on, this.repos.home]));
    this.context?.watch?.pending?.cancel();
    this.context = { key: key(), on, dirtyAt: 0 }; this.root = repo; this.files = [];
    this.error = null; this.note = null; this.limited = false; this.loading = false;
    this.history = null; this.detail = null; this.historyRef = null;
    this.refresh(cx, true);
    cx.notify();
  }

  useRoot(root) {
    if (!root) this.publishSync(null);
  }

  // For the top bar's Git button: the focused repo's branch and distance, or nothing outside a repo.
  // "where" is the location it was read for: the button shows it only while the focus is still there.
  publishSync(sync) {
    if (JSON.stringify(shared("workflowGit.sync") ?? null) !== JSON.stringify(sync)) setShared("workflowGit.sync", sync);
  }

  loadSync(cx) {
    const root = this.root, on = this.on;
    if (!root) { this.sync = null; return; }
    if (this.syncing) { this.syncAgain = true; return; }
    this.syncing = true;
    cx.spawn(async (cx) => {
      try {
        const where = this.context?.key, sync = { ...await readSync(root, on), where };
        if (this.root !== root || this.on !== on) return;
        this.sync = sync; this.syncRoot = root;
        this.publishSync(sync);
      } catch { if (this.root === root) this.sync = null; }
      finally {
        this.syncing = false;
        if (this.syncAgain) { this.syncAgain = false; this.loadSync(cx); }
        cx.notify();
      }
    });
  }

  // Git writes happen in lazygit, in a tab of its own; a second click from any tab of the space goes back to it.
  // The tab and place are taken at the click: the check before a new lazygit can outlast a focus change.
  openLazygit(cx, args = []) {
    const root = this.root, f = focused();
    if (!root || this.on || this.opening || !f?.space) return;
    const open = openedPane(f.space, "lazygit", root);
    if (open) { selectTab(open.tab, f.space, f.tab); return; }
    this.opening = true; this.actionNote = null;
    const place = location();
    cx.spawn(async (cx) => {
      try {
        const why = await guardCheck(root);
        const result = why ?? await launch("lazygit", { space: f.space, from: f.tab, place, dir: root, target: root, args, name: "lazygit", sleep: (ms) => cx.sleep(ms) });
        if (result !== "focused" && result !== "opened" && result !== "starting") this.actionNote = { text: result };
      } catch (e) { this.actionNote = { text: String(e?.message ?? e) }; }
      finally { this.opening = false; cx.notify(); }
    });
    cx.notify();
  }

  // The branch menu of the repository shown here, in the Git tab of the space; the root and place as of the click.
  openBranches(root) {
    const f = focused();
    if (!root || root !== this.root || this.on || !f?.space) return;
    showGit(f.space, f.tab, location(), root);
  }

  // The diff opens in the Diff tab of the space, one per space that later picks reuse.
  openDiff(spec) {
    const f = focused();
    if (!f?.space || !this.root) return;
    const { cwd, on } = location();
    showDiff(f.space, f.tab, { cwd, on }, spec.kind === "history" ? historyRequest(this.root, this.on ?? null, spec.path)
      : diffRequest({ ...spec, root: this.root, on: this.on ?? null }));
  }

  // The file the Diff tab of this space shows, if it comes from here.
  viewing(kind, sha) {
    const shown = shownDiff(focused()?.space, this.root, this.on ?? null);
    return shown && shown.kind === kind && (kind !== "commit" || shown.sha === sha) ? shown.path : null;
  }

  pick(path) {
    this.openDiff({ kind: "work", path, files: this.files.map((f) => f.path) });
  }

  // A right press on a file row says which; the same press reaches the panel after the row and says where the menu opens.
  menuAt(ev, cx) {
    const press = this.press;
    this.press = null;
    if (!press || !ev.local_position) return;
    const z = settings().zoom || 1;
    this.menu = { ...press, at: { x: ev.local_position.x / z, y: ev.local_position.y / z } };
    cx.notify();
  }

  menuItems() {
    const m = this.menu;
    return [
      { id: "diff", label: "Show diff", run: () => m.diff() },
      { id: "history", label: "History", why: m.fresh ? "A new file: Git has no commits of it yet" : null, run: () => this.openDiff({ kind: "history", path: m.path }) },
    ];
  }

  unmerged() { return this.files.filter((f) => f.status === "U"); }

  fileRow(id, f, open, t, onPick, fresh = false) {
    const parts = f.path.split("/"), name = parts.pop();
    return h_flex().id(`${id}-${f.path}`).h(28).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer().when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click(onPick)
      .on_mouse_down("right", () => { this.press = { path: f.path, fresh, diff: onPick }; })
      .child(div().w(14).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
      .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)))
      .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
  }

  setMode(mode, cx) {
    if (this.mode === mode) this.detail = null;
    else {
      this.mode = mode;
      localStorage.setItem("mode", mode);
      if (mode === "history") this.loadHistory(cx);
      else this.refresh(cx, true);
    }
    cx.notify();
  }

  setScope(scope, cx) {
    this.scope = scope; this.historyRef = null; this.detail = null;
    localStorage.setItem("scope", scope);
    this.loadHistory(cx, { force: true });
    cx.notify();
  }

  filterRef(ref, cx) {
    this.historyRef = ref; this.detail = null;
    this.loadHistory(cx, { force: true });
    cx.notify();
  }

  // Reloads only when a ref moved; a call made while a load runs is replayed after it.
  loadHistory(cx, { force = false, more = false } = {}) {
    const root = this.root, on = this.on, context = this.context;
    if (!root) return;
    if (this.history?.root !== root) this.history = { root, rows: [], commits: 0, limit: PAGE, sig: null, want: null };
    const h = this.history;
    if (more) h.limit += PAGE;
    if (h.busy) { h.again = force || more || h.again === "force" ? "force" : "check"; return; }
    h.busy = true;
    cx.spawn(async (cx) => {
      try {
        const sig = await refsSignature(root, on);
        let want = JSON.stringify([this.historyRef ?? this.scope, h.limit]);
        if (!force && h.sig === sig && h.want === want) return;
        // A branch filtered by that is gone (deleted, renamed, pruned): back to the scope, not an error of git.
        if (this.historyRef && this.historyRef !== "HEAD" && (await exec("git", [...READ, "rev-parse", "--verify", "-q", this.historyRef], { cwd: root, on }).catch(() => null))?.code === 1) {
          this.historyRef = null;
          want = JSON.stringify([this.scope, h.limit]);
        }
        const log = await readLog(root, on, { scope: this.scope, ref: this.historyRef, limit: h.limit });
        if (this.history !== h || this.context !== context) return;
        Object.assign(h, log, { sig, want, error: null });
      } catch (e) {
        if (this.history === h) { h.error = String(e?.message ?? e); h.sig ??= ""; }
      } finally {
        h.busy = false;
        const again = h.again;
        h.again = null;
        if (again && this.history === h) this.loadHistory(cx, { force: again === "force" });
        cx.notify();
      }
    });
  }

  openCommit(row, cx) {
    const c = this.detail = {
      root: this.root, on: this.on, sha: row.sha, subject: row.subject, body: "", refs: row.refs, author: row.author,
      time: row.time, parents: row.parents, files: [], loading: true,
    };
    cx.spawn(async (cx) => {
      try {
        Object.assign(c, await readCommit(c.root, c.on, row.sha), { loading: false });
      } catch (e) {
        c.loading = false; c.error = String(e?.message ?? e);
      }
      cx.notify();
    });
    cx.notify();
  }

  pickCommitFile(path) {
    const c = this.detail;
    this.openDiff({ kind: "commit", sha: c.sha, parents: c.parents ?? [], subject: c.subject, path, files: c.files.map((f) => f.path) });
  }

  header(t, bare) {
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0), h = this.history;
    const tab = (id, label, extra) => h_flex().id(`mode-${id}`).h(24).px(7).gap(6).items_center().rounded(6).cursor_pointer()
      .text_color(this.mode === id ? t.foreground : t.muted).when(this.mode === id, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.setMode(id, cx))
      .child((bare ? div().font_medium() : div().font_semibold()).child(label))
      .when(Boolean(extra), (e) => e.child(extra));
    return h_flex().min_h(bare ? 32 : 38).flex_none().px(8).gap(2).items_center().flex_wrap()
      .when(bare, el => el.text_size(12.5))
      .when(!bare, el => el.border_b(1).border_color(t.border))
      .child(tab("changes", "Changes", div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(String(this.files.length))))
      .child(tab("history", "History"))
      .child(div().flex_1())
      .when(Boolean(this.sync), (el) => el.child(this.branchChip(t)))
      .when(this.mode === "changes", (el) => el.child(h_flex().gap(8).pr(6)
        .child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`))))
      .when(this.mode === "history" && Boolean(h?.commits), (el) => el.child(div().pr(6).text_size(11).text_color(t.dim).child(h.more ? `${h.commits}+ commits` : `${h.commits} commits`)));
  }

  branchChip(t) {
    // Clickable once it shows the branch of the repository picked here, not the one before.
    const s = this.sync, local = !this.on && this.syncRoot === this.root, hidden = shared("names.hidden") === true;
    const branch = hidden ? alias.branch(s.branch) : s.branch, upstream = hidden && s.upstream ? shownUpstream(s.upstream) : s.upstream;
    const tip = (upstream ? `${branch} -> ${upstream}: ${s.behind} to pull, ${s.ahead} to push (as of last fetch)` : `${branch}: no upstream branch`)
      + (local ? ". Click: its branches in the Git tab" : "");
    return h_flex().id("branch").flex_shrink(1).min_w(0).h(24).px(8).gap(6).items_center().rounded(6).text_size(11.5).text_color(t.muted).tooltip(tip)
      .when(local, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.openBranches(this.syncRoot)))
      .child(svg("mods/workspace-chrome/git-branch.svg").size(13).flex_none())
      .child(div().min_w(0).max_w(180).truncate().text_color(s.detached ? t.blocked : t.foreground).child(branch))
      .when(s.behind > 0, (e) => e.child(div().flex_none().text_color(t.ansi4).child(`\u2193${s.behind}`)))
      .when(s.ahead > 0, (e) => e.child(div().flex_none().text_color(t.ansi2).child(`\u2191${s.ahead}`)))
      .when(!s.upstream, (e) => e.child(div().flex_none().text_color(t.dim).child("local")));
  }

  toolbar(t) {
    const unsaved = unsavedIn(this.root);
    const where = shared("names.hidden") === true ? alias.path(this.root, home(), spaces().find((s) => s.active)?.name) : this.root;
    return h_flex().flex_none().px(8).py(5).gap(8).items_center().flex_wrap().border_b(1).border_color(t.border)
      .child(h_flex().id("git-tab").h(24).px(9).gap(5).flex_none().items_center().rounded(6).text_size(11.5).font_medium().bg(t.solid).text_color(t.solid_foreground)
        .tooltip("Opens the Git tab: commit, push, branches, log").cursor_pointer()
        .on_click(() => { const f = focused(); if (f?.space) showGit(f.space, f.tab, location()); })
        .child(svg("mods/workflow-git/check.svg").size(12)).child("Open Git"))
      .when(hasLazygit(), (e) => e.child(h_flex().id("lazygit").h(24).px(9).flex_none().items_center().rounded(6).text_size(11.5).bg(t.raised)
        .text_color(this.opening ? t.dim : t.foreground).tooltip(`Commit, branches, pull, push in lazygit, beside the terminal (${where}). Force push there: !`)
        .when(!this.opening, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openLazygit(cx)))
        .child(this.opening ? "lazygit..." : "lazygit")))
      .when(unsaved.length > 0, (e) => e.child(div().id("unsaved").flex_1().min_w(0).truncate().text_size(11).text_color(t.blocked)
        .tooltip("A checkout or pull can change these files under the editor: save first")
        .child(`Unsaved in the ${unsavedPlace(unsaved)}: ${unsaved.map((u) => u.file).join(", ")}`)));
  }

  noteBanner(t) {
    const note = this.actionNote;
    if (!note) return null;
    return h_flex().flex_none().px(10).py(6).gap(6).items_start().border_b(1).border_color(t.border).text_size(11.5)
      .child(div().flex_1().min_w(0).text_color(t.blocked).child(note.text))
      .child(div().id("note-close").flex_none().px(5).rounded(4).cursor_pointer().text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.actionNote = null; cx.notify(); }).child("x"));
  }

  // An operation under way: merge, cherry-pick, revert and unmerged files are finished in the Git tab.
  stopBanner(t) {
    const stop = this.repo?.stop, unmerged = this.unmerged();
    if (!stop && !unmerged.length) return null;
    const screen = Boolean(this.opTitle) && !this.on;
    const title = screen ? `${this.opTitle}${unmerged.length ? `: ${unmerged.length} unmerged` : ""}`
      : (stop ? `${stop[0].toUpperCase()}${stop.slice(1)} in progress` : "Unmerged files") + (unmerged.length ? `, ${unmerged.length} unmerged` : "");
    const open = () => { const f = focused(); if (!f?.space) return; commitViewNext(f.space); showGit(f.space, f.tab, location()); };
    return v_flex().id("stop-banner").flex_none().px(10).py(6).gap(3).border_b(1).border_color(t.border).bg(t.blocked + "1a").text_size(11.5)
      .when(screen, (e) => e.cursor_pointer().hover((s) => s.bg(t.blocked + "2a")).tooltip("Open it in the Git tab, Commit view").on_click(() => open()))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).font_medium().text_color(t.blocked).child(title)))
      .children(unmerged.slice(0, 6).map((f) => div().truncate().text_color(t.muted).child(f.path)))
      .when(unmerged.length > 6, (e) => e.child(div().text_color(t.dim).child(`and ${unmerged.length - 6} more`)))
      .child(div().text_color(t.dim).child(stop === "bisect" ? `Finish it with git bisect reset in a terminal${hasLazygit() ? " or lazygit" : ""}.`
        : this.on ? "Resolve it in a terminal or with an agent." : screen ? "Click to resolve and finish it in the Git tab (Commit view)."
        : hasLazygit() ? "Resolve or abort it in lazygit (m: rebase/merge options)." : "Resolve or abort it in a terminal (git status says how)."));
  }

  repoBar(t) {
    const hidden = shared("names.hidden") === true;
    return h_flex().flex_none().flex_wrap().px(10).py(6).gap(6).border_b(1).border_color(t.border)
      .children(this.repos.list.map((repo) => {
        const count = this.repos.counts[repo] ?? 0;
        return h_flex().id(`repo-${repo}`).px(8).py(2).gap(5).items_center().rounded(6).text_size(11.5).cursor_pointer()
          .when(repo === this.root, (e) => e.bg(t.selected).font_medium()).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(repo, cx))
          .child(shownRepo(repo.slice(this.repos.home.length + 1), hidden))
          .when(count > 0, (e) => e.child(div().text_size(10).text_color(t.blocked).child(String(count))));
      }));
  }

  changesBody(el, t) {
    // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
    const open = this.viewing("work");
    return el.child(div().flex_1().min_h(44).relative()
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6)
          .children(this.files.map((f) => this.fileRow("change", f, open === f.path, t, () => this.pick(f.path), f.fresh || f.status === "A")))
          .when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)));
  }

  refBadge(ref, t, clickable) {
    const color = ref.kind === "tag" ? t.ansi3 : ref.kind === "remote" ? t.muted : ref.head || ref.kind === "head" ? t.accent : t.ansi2;
    const name = ref.pushed ? `${ref.name} = ${ref.pushed}` : ref.name;
    return div().id(`ref-${ref.name}`).flex_none().max_w(120).truncate().px(5).rounded(4).border_1().border_color(color).text_color(color).text_size(10.5)
      .when(Boolean(ref.head), (e) => e.font_medium())
      .when(clickable, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`${name}. Click: history of this branch only`)
        .on_click((_e, cx) => this.filterRef(ref.ref, cx)))
      .when(!clickable, (e) => e.tooltip(name))
      .child(ref.name);
  }

  historyRow(rows, i, t) {
    const row = rows[i];
    const shown = row.refs.slice(0, 2), hidden = row.refs.length - shown.length;
    return h_flex().id(`commit-${row.sha}`).h(ROW).w_full().pl(10).pr(10).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(`${row.sha.slice(0, 8)}  ${row.author}  ${stamp(row.time)}`)
      .child(drawGraph(rows, i, t))
      .children(shown.map((ref) => this.refBadge(ref, t, false)))
      .when(hidden > 0, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`+${hidden}`)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).child(row.subject))
      .when(row.unpushed, (e) => e.child(div().id(`up-${row.sha}`).flex_none().text_size(11).text_color(t.blocked).tooltip("Not pushed yet").child("\u2191")))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(row.time)));
  }

  historyBody(el, t) {
    const h = this.history, rows = h?.rows ?? [], count = rows.length + (h?.more ? 1 : 0);
    const chip = (id, on, action) => h_flex().id(id).h(22).px(8).gap(5).items_center().rounded(6).text_size(11.5).cursor_pointer()
      .text_color(on ? t.foreground : t.muted).when(on, (e) => e.bg(t.selected).font_medium()).hover((s) => s.bg(t.hover)).on_click(action);
    const empty = rows.length ? null : this.error || h?.error
      || (!h || h.sig === null ? "Loading history..." : this.historyRef ? "Nothing to show for this branch" : "No commits yet");
    return el
      .child(h_flex().flex_none().px(8).py(5).gap(2).items_center().border_b(1).border_color(t.border)
        .children(SCOPES.map((s) => chip(`scope-${s.id}`, !this.historyRef && this.scope === s.id, (_e, cx) => this.setScope(s.id, cx)).child(s.label)))
        .when(Boolean(this.historyRef), (e) => e.child(chip("scope-ref", true, (_e, cx) => this.filterRef(null, cx)).ml(4).border_1().border_color(t.accent)
          .tooltip("Back to all branches").child(div().max_w(150).truncate().child(refLabel(this.historyRef))).child(div().text_color(t.dim).child("x")))))
      .when(Boolean(rows.length && h.error), (e) => e.child(div().px(12).py(4).text_size(11).text_color(t.ansi1).child(h.error)))
      .child(div().flex_1().min_h(0).relative()
        // Rows can't hold handlers: one click handler for the list, by row key.
        .child(v_virtual_list("history-list", count, ROW, (i) => i < rows.length ? rows[i].sha : "more", (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(i < rows.length ? this.historyRow(rows, i, t) : this.moreRow(t));
          return out;
        }).size_full().on_item_click((key, cx) => {
          if (key === "more") return this.loadHistory(cx, { more: true });
          const row = rows.find((r) => r.sha === key);
          if (row) this.openCommit(row, cx);
        }))
        .child(Scrollbar.vertical("history-list").absolute().inset_0())
        .when(Boolean(empty), (e) => e.child(div().absolute().top(0).p(14).text_color(t.dim).child(empty))));
  }

  moreRow(t) {
    return h_flex().id("history-more").h(ROW).w_full().px(12).items_center().cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.bg(t.hover))
      .child(this.history.busy ? "Loading..." : `Show ${PAGE} more`);
  }

  commitBody(el, t) {
    const c = this.detail, files = c.files, mono = settings().font_family ?? "JetBrains Mono", open = this.viewing("commit", c.sha);
    return el
      .child(h_flex().flex_none().h(30).px(6).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().id("commit-back").h(24).pl(2).pr(8).gap(2).items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Back to history (Esc)")
          .on_click((_e, cx) => { this.detail = null; cx.notify(); })
          .child(svg("mods/workflow-git/back.svg").size(14)).child("History"))
        .child(div().flex_1())
        .when(c.parents.length > 1, (e) => e.child(div().text_size(11).text_color(t.dim).child("merge, vs first parent")))
        .child(div().id("commit-sha").h(22).px(6).flex().items_center().rounded(5).cursor_pointer().font_family(mono).text_size(11).text_color(t.muted)
          .hover((s) => s.bg(t.hover)).tooltip("Copy full hash")
          .on_click((_e, cx) => { cx.write_to_clipboard(c.sha); c.copied = true; cx.notify(); })
          .child(c.copied ? "copied" : c.sha.slice(0, 8))))
      .child(v_flex().flex_none().px(12).py(8).gap(5).border_b(1).border_color(t.border)
        .child(div().font_medium().text_size(12.5).child(c.subject))
        .when(Boolean(c.body), (e) => e.child(div().id("commit-body").max_h(110).overflow_y_scroll().text_size(11.5).text_color(t.muted).child(c.body)))
        .child(h_flex().gap(8).text_size(11).text_color(t.dim)
          .child(div().min_w(0).truncate().child(c.author))
          .child(div().flex_none().child(stamp(c.time))))
        .when(c.refs.length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).children(c.refs.map((ref) => this.refBadge(ref, t, true))))))
      .child(div().flex_1().min_h(44).relative()
        .child(v_flex().id("commit-files").absolute().inset_0().overflow_y_scroll().p(6)
          .children(files.map((f) => this.fileRow("commit-file", f, open === f.path, t, () => this.pickCommitFile(f.path))))
          .when(!files.length, (e) => e.child(div().p(8).text_color(c.error ? t.ansi1 : t.dim).child(c.error || (c.loading ? "Loading commit..." : "No file changes")))))
        .child(Scrollbar.vertical("commit-files").absolute().inset_0()))
      .when(Boolean(c.limited), (e) => e.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 files")));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size;
    const bare = props()?.bare === true, history = this.mode === "history";
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_size_change((s) => { const z = settings().zoom || 1; this.size = { width: s.width / z, height: s.height / z }; })
      .on_mouse_down("right", (ev, cx) => this.menuAt(ev, cx))
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.menu) { this.menu = null; cx.stop_propagation(); cx.notify(); return; }
        if (e.key === "escape" && history && this.detail) { this.detail = null; cx.stop_propagation(); cx.notify(); }
      })
      .child(this.header(t, bare))
      .when(Boolean(this.repos), el => el.child(this.repoBar(t)))
      .when(Boolean(this.root) && !this.on && !this.error, el => el.child(this.toolbar(t)))
      .when(Boolean(this.root), el => el.children([this.noteBanner(t), this.stopBanner(t)].filter(Boolean)))
      .when(!history, el => this.changesBody(el, t))
      .when(history && !this.detail, el => this.historyBody(el, t))
      .when(history && Boolean(this.detail), el => this.commitBody(el, t))
      .when(Boolean(this.menu?.at), el => el.child(popupMenu(t, { id: "changes-menu", at: this.menu.at, size: this.size, title: this.menu.path.split("/").pop(),
        items: this.menuItems(), width: 200, close: () => { this.menu = null; } })));
  }
}

// One mod, several views: the Git panel, the diff and File viewer it opens in a tab of the space (props.viewer),
// the Git tab (props.git), and the editor's code tools (codenav.js): the copy that answers (props.code) and
// the list of places (props.places).
export default class Changes extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.git ? new GitTab() : p.viewer ? new Viewer() : p.code ? new CodeNav() : p.places ? new Places() : new Panel();
    this.view.init(p, cx);
  }

  render(cx) { return this.view.render(cx); }

  async close(cx) { this.view.close?.(cx); }
}
