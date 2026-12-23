// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The Log view of the Git tab: branches | log | commit, the diff of a commit's file above them. It only reads git.
// The parsing is plain functions (the scenarios call them); logView's methods go onto GitTab and use its state.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, h_resizable, v_resizable, resizable_panel, Input, InputState } from "gpui-base";
import { exec, shared, setShared, settings } from "herdr";
import { SCOPES, readLog, readCommit, refLabel, stamp } from "./history.js";
import { diffState, readCommitDiff, readTreeDiff, READ } from "./diff.js";
import { drawGraph, ROW } from "./graph.js";
import { diffRequest, showDiff } from "./tabs.js";
import * as ops from "./gitops.js";
import * as branchops from "./branchops.js";
import * as edit from "./branchedit.js";
import { unsavedIn } from "./git.js";
import { popupMenu } from "./menu.js";
import * as stash from "./stash.js";

const SEP = "\x1f", PAGE = 300, LINE = 24, UP = "\u2191", DOWN = "\u2193";
const SIZE = { branches: 240, log: 320, commit: 380, diff: 320 };
const MIN = { branches: 140, log: 280, commit: 220 };

// The side columns keep their width and the log takes the rest; on a narrow tab the sides give way first, down to
// their minimums. [branches, log, commit] for a body this wide.
export function logCols(width, cols = []) {
  let b = cols[0] ?? SIZE.branches, c = cols[2] ?? SIZE.commit;
  const give = (x, min) => Math.max(0, x - min), over = b + c + MIN.log - width, room = give(b, MIN.branches) + give(c, MIN.commit);
  if (over > 0 && room > 0) {
    const k = Math.min(1, over / room);
    b -= give(b, MIN.branches) * k; c -= give(c, MIN.commit) * k;
  }
  b = Math.round(b); c = Math.round(c);
  return [b, Math.max(0, Math.round(width) - b - c), c];
}
const STATUS = { A: ["A", "ansi2", "Added"], M: ["M", "blocked", "Modified"], D: ["D", "ansi1", "Deleted"], U: ["U", "ansi1", "Unmerged"] };
const git = (root, args) => exec("git", [...READ, ...args], { cwd: root });
const short = (sha) => sha ? sha.slice(0, 8) : "";
const EMPTY = diffState([]);

// ---- Reading and parsing

// Every branch here and on the servers, one process: its text is the signature, any change in it reads the view again.
export async function readRefs(root) {
  const r = await git(root, ["for-each-ref", `--format=%(refname)${SEP}%(objectname)${SEP}%(upstream)${SEP}%(symref)${SEP}%(worktreepath)`, "refs/heads", "refs/remotes"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git for-each-ref failed");
  return r.stdout;
}

// The configured remote a name under refs/remotes/ belongs to: the longest that fits ("a/b" before "a").
export function remoteOf(name, remotes) {
  let best = null;
  for (const r of remotes) if (name.startsWith(r + "/") && (!best || r.length > best.length)) best = r;
  return best;
}

// The tree as git lists it. base: where "merged" is measured, the default branch of the sync target's remote (origin
// otherwise), or null when that remote or its HEAD isn't here.
export function branchTree(text, { remotes = [], branch = null, head = null, target = null } = {}) {
  const local = [], groups = new Map(), defaults = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [ref, sha, upstream, symref, worktree] = line.split(SEP);
    if (ref.startsWith("refs/heads/")) {
      const name = ref.slice(11);
      // HEAD may name it in other letter case (feature/x for Feature/x): it is current all the same.
      const current = branch !== null && branchops.fold(name) === branchops.fold(branch);
      local.push({ ref, name, sha, upstream: upstream || null, current, worktree: !current && worktree ? worktree : null });
      continue;
    }
    const full = ref.slice("refs/remotes/".length), remote = remoteOf(full, remotes) ?? full.split("/")[0], name = full.slice(remote.length + 1);
    if (!name) continue;
    if (name === "HEAD") { if (symref?.startsWith(`refs/remotes/${remote}/`)) defaults.set(remote, symref.slice(`refs/remotes/${remote}/`.length)); continue; }
    if (!groups.has(remote)) groups.set(remote, []);
    groups.get(remote).push({ ref, name, sha });
  }
  const r = target?.remote ?? "origin", def = remotes.includes(r) ? defaults.get(r) : null;
  const found = def ? groups.get(r)?.find((b) => b.name === def) : null;
  const base = found ? { remote: r, def, ref: found.ref, sha: found.sha } : null;
  for (const b of local) b.star = Boolean(base) && b.name === base.def;
  const first = (star) => (a, b) => Number(b.name === star) - Number(a.name === star);
  return {
    head: { branch, sha: head },
    local: local.sort(first(base?.def)),
    remotes: [...groups].map(([name, list]) => ({ name, configured: remotes.includes(name),
      branches: list.map((b) => ({ ...b, star: b.name === defaults.get(name) })).sort(first(defaults.get(name))) })),
    base,
  };
}

export const parseTrack = (t = "") => ({ gone: /gone/.test(t), ahead: Number(/ahead (\d+)/.exec(t)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(t)?.[1] ?? 0) });

// Counters against each upstream and "merged" against the base, read only when the signature changes: both walk history.
export async function readBranchInfo(root, tree) {
  const out = new Map(), upstreams = tree.local.some((b) => b.upstream);
  if (!tree.local.length || (!tree.base && !upstreams)) return out;
  const read = (base) => git(root, ["for-each-ref", `--format=${["%(refname)", "%(upstream:track)", ...(base ? [`%(ahead-behind:${base.ref})`] : [])].join(SEP)}`, "refs/heads"]);
  let r = await read(tree.base);
  // git before 2.41, or a base name the atom can't take (with a ")"): the counters still, without "merged".
  if (r.code !== 0 && tree.base && upstreams) r = await read(null);
  if (r.code !== 0) return out;
  for (const line of r.stdout.split("\n")) {
    if (!line) continue;
    const [ref, track, ab] = line.split(SEP);
    out.set(ref, { ...parseTrack(track), merged: ab !== undefined && ab.split(" ")[0] === "0" });
  }
  return out;
}

// The tree as rows of one list: HEAD, Local, Remote with a group per remote, Stash with what was dropped here. A search
// shows every group open.
export function branchRows(tree, info = new Map(), { collapsed = new Set(), query = "", stashes = [], dropped = [] } = {}) {
  if (!tree) return [];
  const q = query.trim().toLowerCase(), fits = (name) => !q || name.toLowerCase().includes(q), open = (key) => Boolean(q) || !collapsed.has(key);
  const rows = [{ key: "head", kind: "head", depth: 0, label: tree.head.branch ?? `detached at ${short(tree.head.sha)}`, detached: !tree.head.branch }];
  const local = tree.local.filter((b) => fits(b.name));
  if (local.length || !q) {
    rows.push({ key: "g:local", kind: "group", depth: 0, label: "Local", count: local.length, open: open("g:local") });
    if (open("g:local")) for (const b of local) {
      const i = info.get(b.ref) ?? {};
      rows.push({ key: `b:${b.ref}`, kind: "branch", depth: 1, ref: b.ref, name: b.name, current: b.current, star: b.star, upstream: b.upstream, worktree: b.worktree,
        ahead: i.ahead ?? 0, behind: i.behind ?? 0, gone: Boolean(i.gone),
        merged: Boolean(i.merged) && Boolean(tree.base) && b.sha !== tree.base.sha && b.name !== tree.base.def, base: tree.base });
    }
  }
  const groups = tree.remotes.map((g) => ({ ...g, list: g.branches.filter((b) => fits(`${g.name}/${b.name}`)) })).filter((g) => g.list.length);
  if (groups.length) {
    rows.push({ key: "g:remote", kind: "group", depth: 0, label: "Remote", count: groups.reduce((n, g) => n + g.list.length, 0), open: open("g:remote") });
    if (open("g:remote")) for (const g of groups) {
      const key = `g:remote:${g.name}`;
      rows.push({ key, kind: "group", depth: 1, label: g.name, count: g.list.length, open: open(key), folder: true, configured: g.configured });
      if (open(key)) for (const b of g.list) rows.push({ key: `b:${b.ref}`, kind: "branch", depth: 2, ref: b.ref, name: b.name, star: b.star, remote: g.name });
    }
  }
  const st = stashes.filter((e) => fits(e.name) || fits(e.branch ?? "")), dr = dropped.filter((e) => fits(e.name));
  if (st.length || dr.length) {
    rows.push({ key: "g:stash", kind: "group", depth: 0, label: "Stash", count: st.length, open: open("g:stash") });
    if (open("g:stash")) {
      for (const e of st) rows.push({ key: `s:${e.key}`, kind: "stash", depth: 1, entry: e });
      if (dr.length) {
        rows.push({ key: "g:dropped", kind: "group", depth: 1, label: "Dropped here", count: dr.length, open: open("g:dropped") });
        if (open("g:dropped")) for (const e of dr) rows.push({ key: `d:${e.sha}:${e.at}`, kind: "dropped", depth: 2, entry: e });
      }
    }
  }
  return rows;
}

// A commit's files as a tree of folders; a chain of folders with one folder each is one row ("backend/controller").
export function fileTree(files) {
  const top = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = top;
    for (const p of parts.slice(0, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push({ ...f, name: parts[parts.length - 1] });
  }
  const count = (n) => n.files.length + [...n.dirs.values()].reduce((s, d) => s + count(d), 0);
  const out = [];
  const walk = (node, prefix, depth) => {
    for (const [name, d] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let label = name, path = prefix + name, n = d;
      while (!n.files.length && n.dirs.size === 1) { const [[k, child]] = n.dirs; label += `/${k}`; path += `/${k}`; n = child; }
      out.push({ kind: "dir", key: `d:${path}`, path, name: label, depth, count: count(n) });
      walk(n, `${path}/`, depth + 1);
    }
    for (const f of node.files.sort((a, b) => a.name.localeCompare(b.name))) out.push({ ...f, kind: "file", key: `f:${f.key ?? f.path}`, depth });
  };
  walk(top, "", 0);
  return out;
}

export const hashLike = (q) => /^[0-9a-f]{4,40}$/i.test(q ?? "");

// Whether a commit is in what the log shows: the branch filter, or the scope.
async function inScope(root, sha, { scope, ref }) {
  const has = async (tip) => (await git(root, ["merge-base", "--is-ancestor", sha, tip])).code === 0;
  if (ref) return has(ref);
  if (await has("HEAD")) return true;
  if (scope === "head") return false;
  const where = scope === "all" ? ["refs/heads", "refs/remotes", "refs/tags"] : ["refs/heads"];
  return Boolean((await git(root, ["for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)", ...where])).stdout.trim());
}

// The log of the scope or the branch; with a query, the commits whose message has it, and the commit whose hash starts
// with it first.
export async function readLogRows(root, { scope, ref = null, limit = PAGE, query = "", remotes }) {
  const log = await readLog(root, null, { scope, ref, limit, grep: query || null, remotes });
  if (!hashLike(query)) return log;
  const r = await git(root, ["rev-parse", "--verify", "-q", `${query}^{commit}`]);
  const sha = r.code === 0 ? r.stdout.trim() : null;
  // A branch or tag of that name answers too: only a commit whose hash starts with the text counts.
  if (!sha?.startsWith(query.toLowerCase()) || !await inScope(root, sha, { scope, ref })) return log;
  const one = await readLog(root, null, { ref: sha, limit: 1, flat: true, remotes });
  return { ...log, rows: [...one.rows.slice(0, 1), ...log.rows.filter((x) => x.sha !== sha)] };
}

// The branches that have the commit, HEAD first when it has it.
export async function readContains(root, sha, { branch }) {
  const r = await git(root, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads", "refs/remotes"]);
  const refs = r.stdout.split("\n").filter((x) => x && !x.endsWith("/HEAD"));
  const head = branch ? refs.includes(`refs/heads/${branch}`) : (await git(root, ["merge-base", "--is-ancestor", sha, "HEAD"])).code === 0;
  return [...(head ? ["HEAD"] : []), ...refs.map(refLabel)];
}

// A local branch and its server twin on one commit: one label, "origin & dev-03".
export const refText = (ref) => ref.pushed ? `${ref.pushed.slice(0, ref.pushed.length - ref.name.length - 1)} & ${ref.name}` : ref.name;

// Short, for a narrow column: the time today, the day this year, the day with the year before. The tip has the rest.
export function when(time, now = Date.now()) {
  const d = new Date(time), n = new Date(now), p = (x) => String(x).padStart(2, "0");
  if (d.toDateString() === n.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}${d.getFullYear() === n.getFullYear() ? "" : `.${String(d.getFullYear()).slice(2)}`}`;
}

function branchTip(r) {
  const lines = [refLabel(r.ref)];
  if (r.current) lines.push("The current branch");
  if (r.upstream && !r.gone) lines.push(`${r.ahead} to push, ${r.behind} to pull against ${refLabel(r.upstream)}, as of the last fetch`);
  if (r.gone) lines.push(`${refLabel(r.upstream)} is gone on the server`);
  if (r.worktree) lines.push(`Checked out in ${r.worktree}`);
  if (r.merged) lines.push(`Everything in it is already in ${r.base.remote}/${r.base.def}, as of the last fetch. A squash merge doesn't show here: Reset checks that.`);
  lines.push("Click: the log of this branch only");
  return lines.join("\n");
}

const tag = (t, text, color) => div().flex_none().px(5).rounded(4).border_1().border_color(color).text_size(11).text_color(color).child(text);
const refTag = (t, ref) => {
  const color = ref.head || ref.kind === "head" ? t.accent : ref.kind === "tag" ? t.ansi3 : t.muted;
  return div().flex_none().max_w(180).truncate().px(5).rounded(4).border_1().border_color(color).text_size(11).text_color(color)
    .when(Boolean(ref.head), (e) => e.font_medium()).child(refText(ref));
};

// ---- The view: methods of GitTab

const prefsKey = (space) => `workflowGit.gitView.${space}`;
// The Git tab of a space opens in the Commit view next time it draws (the sidebar's banner of a conflict).
export function commitViewNext(space) {
  const was = shared(prefsKey(space)) || {};
  if (was.view === "log") setShared(prefsKey(space), { ...was, view: "commit" });
}

export const logView = {
  logInit() {
    this.logs = new Map(); this.searchFocus = null; this.logWidth = null; this.bodyWidth = null; this.bodyHeight = null;
    this.logSearch = InputState.new({ placeholder: "Search" });
    this.branchSearch = InputState.new({ placeholder: "Branch" });
    this.logSearch.on("change", (_e, cx) => this.logTyped(cx));
    this.branchSearch.on("change", (_e, cx) => { const L = this.logState(); if (L) L.branchQuery = this.branchSearch.value(); cx.notify(); });
    for (const [name, input] of [["log", this.logSearch], ["branch", this.branchSearch]]) {
      input.on("focus", () => { this.searchFocus = name; });
      input.on("blur", () => { if (this.searchFocus === name) this.searchFocus = null; });
    }
  },

  // Per space and kept by Herdr: the view, the scope, the sizes. Written only when a value changes: a write redraws every mod.
  prefs() { return (this.space && shared(prefsKey(this.space))) || {}; },
  setPrefs(patch) {
    const was = this.prefs();
    if (Object.entries(patch).every(([k, v]) => JSON.stringify(was[k]) === JSON.stringify(v))) return;
    setShared(prefsKey(this.space), { ...was, ...patch });
  },
  view() { return !this.on && this.prefs().view === "log" ? "log" : "commit"; },
  scope() { const s = this.prefs().scope; return SCOPES.some((x) => x.id === s) ? s : "all"; },

  setView(view, cx) {
    this.menu = null; this.menuWant = null;
    if (this.view() !== view) { this.setPrefs({ view }); this.load(cx, { force: true }); }
    this.handle.focus();
    cx.notify();
  },

  // What the Log view knows about one repository, kept while the tab lives.
  logState(root = this.root) {
    if (!root) return null;
    let L = this.logs.get(root);
    if (!L) this.logs.set(root, L = { root, sig: null, tree: null, info: new Map(), rows: [], more: false, limit: PAGE, want: null, error: null,
      busy: false, again: null, filter: null, query: "", typed: "", branchQuery: "", collapsed: new Set(["g:dropped"]),
      selected: null, commit: null, contains: null, file: null, diff: null, seq: 0, copied: null,
      // The stash list and the picked entry; pick: what the bar under the tree acts on, right: what the right column shows.
      stashes: { sig: null, list: [], bases: new Map(), error: null }, stashSel: null, stashView: null, pick: null, right: null,
      dropped: [], droppedSel: null });
    return L;
  },

  // Another repository: its own search texts in the fields.
  logChose() {
    const L = this.logState();
    this.logSearch.set_value(L?.typed ?? "");
    this.branchSearch.set_value(L?.branchQuery ?? "");
  },

  logWant(L) { return JSON.stringify([L.filter ?? this.scope(), L.query, L.limit]); },
  headRef() { return this.snap?.branch ? `refs/heads/${this.snap.branch}` : "HEAD"; },

  // One for-each-ref per call; the tree and the log are read again only when it or what is asked changed, a failed
  // read too. A call made while one runs is replayed after it, and an answer to an older question is dropped.
  logRefresh(cx, force = false) {
    const L = this.logState(), snap = this.snap;
    if (!L || !snap || snap.root !== L.root) return;
    if (L.busy) { L.again = force || L.again === "force" ? "force" : "check"; return; }
    L.busy = true;
    cx.spawn(async (cx) => {
      let want = null;
      try {
        const text = await readRefs(L.root);
        await this.serverLook(L.root, snap, text).catch(() => {});
        const sig = `${snap.branch ?? ""} ${snap.head ?? ""}\n${text}`, moved = sig !== L.sig;
        if (moved) {
          const tree = branchTree(text, { remotes: snap.sync.remotes, branch: snap.branch, head: snap.head, target: snap.sync.target });
          Object.assign(L, { tree, sig, info: await readBranchInfo(L.root, tree).catch(() => new Map()) });
        }
        // The stash list is its own signature: a drop below the top doesn't move refs/stash.
        try {
          const listAt = Date.now(), st = await stash.readStashes(L.root);
          if (st.sig !== L.stashes.sig) this.stashListed(L, st, await stash.readBases(L.root, st.list).catch(() => new Map()));
          L.dropped = await stash.droppedNow(L.root, snap.common, st.list, listAt).catch(() => L.dropped);
        } catch (e) { L.stashes.error = String(e?.message ?? e); }
        // The filtered branch is gone (deleted, pruned) or HEAD has no commit yet: back to the scope, not an error. A
        // rename here takes the filter along.
        if (L.filter && !(L.filter === "HEAD" ? snap.head : `\n${text}`.includes(`\n${L.filter}${SEP}`))) {
          const to = shared(snap.key)?.renamed?.from === L.filter ? shared(snap.key).renamed.to : null;
          L.filter = to && `\n${text}`.includes(`\n${to}${SEP}`) ? to : null;
        }
        want = this.logWant(L);
        if (!force && !moved && want === L.want) return;
        const log = await readLogRows(L.root, { scope: this.scope(), ref: L.filter, limit: L.limit, query: L.query, remotes: snap.sync.remotes });
        if (this.logWant(L) !== want) return;
        const keep = Boolean(L.selected) && log.rows.some((r) => r.sha === L.selected);
        Object.assign(L, { rows: log.rows, more: log.more, want, error: null });
        if (!keep) this.logDrop(L);
      } catch (e) {
        // Kept with its question: the same one isn't asked again until the refs or the question change.
        if (!want || this.logWant(L) === want) { L.error = String(e?.message ?? e); if (want) L.want = want; }
      }
      finally {
        L.busy = false;
        const again = L.again;
        L.again = null;
        if (again && this.root === L.root) this.logRefresh(cx, again === "force");
        cx.notify();
      }
    });
  },

  logDrop(L) {
    Object.assign(L, { selected: null, commit: null, contains: null });
    if (L.right !== "stash") Object.assign(L, { file: null, diff: null });
  },

  // ---- What is done with the picked branch: the bar under the tree and the menu ask the same reasons

  branchSel(L = this.logState()) { return branchops.selection(L?.tree, L?.filter); },
  branchCtx(L = this.logState()) {
    const snap = this.snap && this.snap.root === L?.root ? this.snap : null, rec = ops.updateRecord(this.space);
    return { snap, busy: snap ? ops.busy(snap.key) : false, updating: rec?.state === "running" && !ops.updateInterrupted(this.space),
      unsaved: snap ? unsavedIn(snap.root) : [], on: this.on };
  },

  checkoutClick(cx) {
    const L = this.logState(), sel = this.branchSel(L), ctx = this.branchCtx(L), snap = ctx.snap;
    this.menu = null;
    const why = branchops.branchWhy("checkout", sel, ctx);
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = "checkout"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await branchops.prepare(snap, sel);
        if (!r.ok) { this.note = `Checkout isn't available: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const c = { ...branchops.describe(r.plan, this.repoName(snap.root)), warnings: r.warnings };
        c.run = () => this.start(cx, { ...r.plan, anyway: r.warnings.length > 0 }, "checkout", `Checkout ${r.plan.name}`, branchops.run);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  // The Update all path for one branch: its table, its lock per repository.
  updateClick(cx) {
    const L = this.logState(), sel = this.branchSel(L), ctx = this.branchCtx(L);
    this.menu = null;
    const why = branchops.branchWhy("update", sel, ctx);
    if (why) this.note = why;
    else if (!ops.startUpdateAll(cx, this.space, [{ root: ctx.snap.root, key: ctx.snap.key }], { branch: sel.name })) this.note = "Update all is already running";
    cx.notify();
  },

  fetchClick(cx) {
    const ctx = this.branchCtx();
    this.menu = null;
    const why = branchops.branchWhy("fetch", null, ctx);
    if (why) { this.note = why; return cx.notify(); }
    this.start(cx, { root: ctx.snap.root, key: ctx.snap.key }, "fetch", "Fetch every remote", ops.fetchAll);
  },

  // A right press on a branch row picks it; the same press reaches the tab after the row and says where the menu opens.
  branchMenuOpen(key, cx) {
    this.menuWant = null;
    const L = this.logState();
    if (!L || this.confirm || key.startsWith("g:")) return;
    if (key.startsWith("d:")) { L.pick = "dropped"; L.droppedSel = key; return cx.notify(); }
    if (key.startsWith("s:")) {
      this.stashSelect(key.slice(2), cx);
      this.handle.focus();
      this.menu = { root: L.root, stash: true, at: null };
      return cx.notify();
    }
    L.pick = "branch";
    const ref = key === "head" ? "HEAD" : key.slice(2);
    if (L.filter !== ref) this.logFilter(ref, cx);
    this.handle.focus();
    this.menu = { root: L.root, ref, at: null };
    cx.notify();
  },
  // The menu of the branch HEAD is on, asked for from outside (a click on the branch in Changes): at the branch column.
  headMenu(cx) {
    const L = this.logState();
    if (!L || this.confirm || this.view() !== "log") return;
    const ref = this.headRef();
    L.pick = "branch";
    if (L.filter !== ref) { L.filter = ref; this.logRefresh(cx); }
    this.menu = { root: L.root, ref, at: { x: 24, y: 96 } };
  },
  menuAt(ev, cx) {
    if (!this.menu || this.menu.at || !ev.local_position) return;
    const z = settings().zoom || 1;
    this.menu.at = { x: ev.local_position.x / z, y: ev.local_position.y / z };
    cx.notify();
  },

  // Checkout and Update for any branch; for the current one also what its branch line offers; then a new branch from it,
  // and for a local branch its rename and delete. A detached HEAD has only the new branch.
  menuItems() {
    const L = this.logState(), sel = this.branchSel(L), ctx = this.branchCtx(L), why = (a) => branchops.branchWhy(a, sel, ctx);
    const wait = this.asking ? "Wait for the question running now" : null;
    const create = { id: "new", label: "New branch from here...", why: why("create") ?? wait, run: (cx) => this.branchEditClick("create", cx) };
    if (sel?.kind === "head") return { sel, items: [create] };
    const items = [
      { id: "checkout", label: "Checkout", why: why("checkout") ?? (this.asking ? "Wait for the question running now" : null), run: (cx) => this.checkoutClick(cx) },
      { id: "update", label: "Update", why: why("update"), run: (cx) => this.updateClick(cx) },
    ];
    if (sel?.kind === "local" && sel.current && branchops.fold(ctx.snap?.branch ?? "") === branchops.fold(sel.name)) {
      const a = this.syncAction();
      if (a && !a.fetch) items.push({ id: "sync", label: a.label, why: a.enabled ? null : a.tip, danger: a.danger, run: (cx) => this.syncClick(cx) });
      const offer = this.resetOffer();
      if (offer) items.push({ id: "reset", label: offer.label, why: this.asking || ctx.busy ? "Another git write or question is running: wait for it" : null, run: (cx) => this.resetClick(cx) });
    }
    items.push({ sep: true }, create);
    if (sel?.kind === "local" && !sel.head) items.push(
      { id: "rename", label: "Rename...", why: why("rename") ?? wait, run: (cx) => this.branchEditClick("rename", cx) },
      { id: "delete", label: "Delete...", why: why("delete") ?? wait, danger: true, run: (cx) => this.branchEditClick("delete", cx) });
    return { sel, items };
  },

  // New branch, Rename and Delete: the checks that cost a process run here, on the click, then the confirmation.
  // pick: what a new branch starts from when it isn't the tree's pick (a commit of the log).
  branchEditClick(action, cx, pick = null) {
    const L = this.logState(), sel = pick ?? this.branchSel(L), ctx = this.branchCtx(L), snap = ctx.snap;
    this.menu = null;
    const why = branchops.branchWhy(action, sel, ctx);
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    const verb = { create: "New branch", rename: "Rename", delete: "Delete" }[action];
    this.asking = action; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await (action === "create" ? edit.prepareCreate : action === "rename" ? edit.prepareRename : edit.prepareDelete)(snap, sel);
        if (!r.ok) { this.note = `${verb} isn't available: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const p = r.plan, repo = this.repoName(snap.root), anyway = r.warnings.length > 0;
        if (action === "delete") {
          const c = { ...edit.describeDelete(p, repo), warnings: r.warnings };
          c.run = () => this.start(cx, { ...p, anyway }, "deleteBranch", `Delete ${p.name}`, edit.remove);
          this.confirm = c;
          return;
        }
        const c = action === "create" ? { ...edit.describeCreate(p, repo), warnings: r.warnings } : { ...edit.describeRename(p, repo), warnings: r.warnings };
        c.input = this.branchName;
        c.named = { root: p.root, names: p.names, how: action === "rename" ? { old: p.old, upstream: p.upstream } : {}, text: null, why: null, warn: null, busy: true, seq: 0 };
        // The lines say the name typed; a rename into the upstream's own name keeps following it, with no tick.
        c.retell = (name, v) => {
          if (action === "create") { const d = edit.describeCreate(p, repo, name); c.lines = d.lines; c.tick.with = { ...d.tick.with }; return; }
          const d = edit.describeRename(p, repo, name, Boolean(v?.own));
          c.lines = d.lines; c.kept ??= c.tick; c.tick = v?.own ? null : c.kept;
        };
        c.run = () => {
          const n = c.named, name = this.branchName.value().normalize("NFC");
          if (n.busy || n.why || n.text !== name) return;
          if (action === "create") this.start(cx, { ...p, name, switch: Boolean(c.tick?.on), anyway }, c.tick?.on ? "newBranchSwitch" : "newBranch", `New branch ${name}`, edit.create);
          else this.start(cx, { ...p, name, stop: Boolean(c.tick?.on), anyway }, "rename", `Rename ${p.old} -> ${name}`, edit.rename);
        };
        this.branchName.set_value(action === "rename" ? p.old : "");
        if (action === "rename") this.branchName.set_selected_range({ start: 0, end: p.old.length });
        this.confirm = c;
        this.branchName.focus();
        this.branchNameTyped(cx);
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  // The name field of New branch and Rename: checked as it is typed; an answer for an older text is dropped.
  branchNameTyped(cx) {
    const c = this.confirm, n = c?.named;
    if (!n) return;
    const name = this.branchName.value().normalize("NFC"), seq = n.seq + 1;
    c.named = { ...n, seq, busy: true };
    cx.spawn(async (cx) => {
      const v = await edit.checkName(n.root, name, n.names, n.how).catch((e) => ({ why: String(e?.message ?? e) }));
      if (this.confirm !== c || c.named.seq !== seq) return;
      c.named = { ...c.named, text: name, why: v.why, warn: v.warn ?? null, busy: false };
      c.retell(name, v);
      cx.notify();
    });
    cx.notify();
  },

  logTyped(cx) {
    const L = this.logState();
    if (!L) return;
    const typed = L.typed = this.logSearch.value();
    cx.spawn(async (cx) => {
      await cx.sleep(400);
      if (L.typed === typed && L.query !== typed.trim()) this.logQuery(typed, cx);
    });
  },
  logQuery(text, cx) {
    const L = this.logState();
    if (!L) return;
    L.typed = text; L.query = text.trim();
    this.logRefresh(cx);
    cx.notify();
  },
  logFilter(ref, cx) {
    const L = this.logState();
    if (!L) return;
    L.filter = ref;
    this.logRefresh(cx);
    cx.notify();
  },
  setScope(scope, cx) {
    const L = this.logState();
    this.setPrefs({ scope });
    if (L) L.filter = null;
    this.logRefresh(cx);
    cx.notify();
  },

  // Clicks in the lists: rows can't hold handlers, and nothing under an open confirmation acts.
  branchClick(key, cx) {
    const L = this.logState();
    if (!L || this.confirm) return;
    this.handle.focus();
    if (key.startsWith("g:")) { if (L.collapsed.has(key)) L.collapsed.delete(key); else L.collapsed.add(key); return cx.notify(); }
    if (key.startsWith("s:")) return this.stashSelect(key.slice(2), cx);
    if (key.startsWith("d:")) { L.pick = "dropped"; L.droppedSel = key; return cx.notify(); }
    const ref = key === "head" ? "HEAD" : key.slice(2);
    L.pick = "branch";
    this.logFilter(L.filter === ref ? null : ref, cx);
  },
  logClick(key, cx) {
    const L = this.logState();
    if (!L || this.confirm) return;
    this.handle.focus();
    if (key === "wip") return this.setView("commit", cx);
    if (key === "more") { L.limit += PAGE; this.logRefresh(cx); return cx.notify(); }
    if (L.rows.some((r) => r.sha === key)) this.logSelect(key, cx);
  },
  fileClick(key, cx) {
    if (this.confirm || !key.startsWith("f:")) return;
    this.handle.focus();
    this.logOpenFile(key.slice(2), cx);
  },

  // The commit's files and message first, then the branches that have it; an answer for a commit no longer picked is dropped.
  logSelect(sha, cx) {
    const L = this.logState();
    if (!L) return;
    if (L.selected === sha && L.commit) {
      if (L.right !== "stash") return;
      L.right = "commit";
      if (!L.commit.loading) this.logKeepFile(L, cx);
      return cx.notify();
    }
    const root = L.root, branch = this.snap?.root === root ? this.snap.branch : null;
    Object.assign(L, { selected: sha, commit: { sha, loading: true, files: [], refs: [] }, contains: null, diff: null, right: "commit" });
    cx.spawn(async (cx) => {
      try {
        const c = await readCommit(root, null, sha);
        if (L.selected !== sha) return;
        L.commit = { ...c, tree: fileTree(c.files) };
        if (L.right === "commit") this.logKeepFile(L, cx);
        cx.notify();
        const names = await readContains(root, sha, { branch });
        if (L.selected === sha) L.contains = names;
      } catch (e) {
        if (L.selected === sha) Object.assign(L, { commit: { sha, error: String(e?.message ?? e), files: [], refs: [] }, ...(L.right === "commit" ? { file: null, diff: null } : {}) });
      } finally { cx.notify(); }
    });
    cx.notify();
  },

  // What the right column shows, once read: a commit's files or a stash entry's. A file there is named by its id: its
  // path, and for a stash's untracked file a key of its own (the same path can be among its tracked changes).
  rightSource(L) {
    if (L.right === "stash") {
      const e = this.stashPicked(L), v = L.stashView;
      return e && v?.key === e.key && !v.loading && !v.error ? { kind: "stash", entry: e, files: v.files, tree: v.tree } : null;
    }
    const c = L.commit;
    return c?.tree ? { kind: "commit", sha: c.sha, subject: c.subject, parents: c.parents ?? [], files: c.files, tree: c.tree } : null;
  },
  // The diff area open: the same file in what the column shows now, else its first file.
  logKeepFile(L, cx) {
    const src = this.rightSource(L);
    if (!L.file || !src) return;
    const id = (f) => f.key ?? f.path;
    this.logOpenFile(src.files.some((f) => id(f) === L.file) ? L.file : src.tree.find((r) => r.kind === "file")?.key.slice(2) ?? null, cx);
  },

  // The diff area: a new file starts from the top, under a list id of its own.
  logOpenFile(id, cx) {
    const L = this.logState(), src = L ? this.rightSource(L) : null;
    if (!L || !src) return;
    const f = id ? src.files.find((x) => (x.key ?? x.path) === id) : null;
    if (!f) { L.file = null; L.diff = null; return cx.notify(); }
    const seq = L.seq + 1;
    Object.assign(L, { file: id, diff: null, seq });
    cx.spawn(async (cx) => {
      let lines;
      try {
        const e = src.entry;
        lines = src.kind === "commit" ? await readCommitDiff(L.root, null, src.sha, f.path)
          : await readTreeDiff(L.root, null, f.untracked ? null : e.base, f.untracked ? e.untracked : e.sha, f.path);
      } catch (e) { lines = [`No diff: ${e?.message ?? e}`]; }
      if (L.seq === seq) { L.diff = diffState(lines); cx.notify(); }
    });
    cx.notify();
  },

  // The file of the diff area in the Diff tab, the commit's or the entry's other files after it in the tree's order.
  logDiffTab() {
    const L = this.logState(), src = L ? this.rightSource(L) : null, f = src?.files.find((x) => (x.key ?? x.path) === L.file);
    if (!f) return;
    const files = src.tree.filter((r) => r.kind === "file").map((r) => r.path);
    const at = { root: L.root, on: null, path: f.path, files };
    const request = src.kind === "commit" ? diffRequest({ ...at, kind: "commit", sha: src.sha, parents: src.parents, subject: src.subject })
      : diffRequest({ ...at, kind: "stash", sha: src.entry.sha, name: src.entry.name, untracked: Boolean(f.untracked) });
    showDiff(this.space, this.tab(), { cwd: this.home, on: null }, request);
  },

  copySha(sha, cx) {
    const L = this.logState();
    cx.write_to_clipboard(sha);
    L.copied = sha;
    cx.spawn(async (cx) => { await cx.sleep(1500); if (L.copied === sha) { L.copied = null; cx.notify(); } });
    cx.notify();
  },

  // Esc: the search field in focus is cleared, then the diff area closes.
  logEscape(cx) {
    const L = this.logState();
    if (this.searchFocus === "log" && this.logSearch.value()) { this.logSearch.set_value(""); this.logQuery("", cx); return true; }
    if (this.searchFocus === "branch" && this.branchSearch.value()) { this.branchSearch.set_value(""); if (L) L.branchQuery = ""; cx.notify(); return true; }
    if (L?.file) { L.file = null; L.diff = null; cx.notify(); return true; }
    return false;
  },

  // ---- Drawing

  viewSwitch(t) {
    const v = this.view();
    const chip = (id, label) => h_flex().id(`git-view-${id}`).h(24).px(10).items_center().rounded(4).text_size(12.5).cursor_pointer()
      .text_color(v === id ? t.foreground : t.muted).when(v === id, (e) => e.bg(t.selected).font_medium()).hover((s) => s.bg(t.hover))
      .on_click(this.act((_e, cx) => this.setView(id, cx))).child(label);
    return h_flex().flex_none().gap(2).p(2).rounded(7).border_1().border_color(t.border).child(chip("commit", "Commit")).child(chip("log", "Log"));
  },

  logBody(t, size) {
    const L = this.logState(), p = this.prefs(), id = this.space;
    const width = Math.round(this.bodyWidth ?? this.tabSize?.width ?? 1000), [b, l, c] = logCols(width, p.cols), height = this.bodyHeight ?? 0;
    // The window keeps a group's sizes by its id and spreads a new width over all of them: a group per width starts
    // from these sizes again, so the sides stay and the log takes the change. The same per height for the diff area.
    const columns = h_resizable(`git-log-columns-${id}-${width}`).size_full()
      .on_resize((sizes) => this.setPrefs({ cols: sizes.map((n) => Math.round(n)) }))
      .child(resizable_panel().size(b).size_range(MIN.branches).child(this.branchColumn(t, L)))
      .child(resizable_panel().size(l).size_range(MIN.log).child(this.logColumn(t, L)))
      .child(resizable_panel().size(c).size_range(MIN.commit).child(this.commitColumn(t, L)));
    return div().flex_1().min_h(0).relative()
      .on_size_change((s, cx) => {
        const z = settings().zoom || 1, w = Math.round(s.width / z), h = Math.round(s.height / z);
        if (w !== this.bodyWidth || h !== this.bodyHeight) { this.bodyWidth = w; this.bodyHeight = h; cx.notify(); }
      })
      .child(v_resizable(`git-log-rows-${id}-${height}`).absolute().inset_0()
        .on_resize((sizes) => { if (L.file && sizes[0] > 0) this.setPrefs({ diff: Math.round(sizes[0]) }); })
        .child(resizable_panel().size(p.diff ?? SIZE.diff).size_range(120).visible(Boolean(L.file)).child(this.logDiff(t, size, L)))
        .child(resizable_panel().size_range(200).child(columns)));
  },

  searchField(t, state) {
    return h_flex().w_full().h(24).px(6).gap(6).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
      .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
      .child(Input.new(state).flex_1().h(20).text_size(12));
  },

  branchColumn(t, L) {
    const rows = branchRows(L.tree, L.info, { collapsed: L.collapsed, query: L.branchQuery, stashes: L.stashes.list, dropped: L.dropped });
    const entry = L.pick === "stash" ? this.stashPicked(L) : null, gone = this.droppedPicked(L);
    const empty = L.tree ? null : L.error ?? "Loading...";
    const sel = this.branchSel(L), ctx = this.branchCtx(L), why = (a) => branchops.branchWhy(a, sel, ctx);
    const fetchWhy = why("fetch"), checkoutWhy = why("checkout") ?? (this.asking ? "Wait for the question running now" : null), updateWhy = why("update");
    return v_flex().size_full().min_w(0).border_r(1).border_color(t.border)
      .child(h_flex().flex_none().h(36).px(6).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).child(this.searchField(t, this.branchSearch)))
        .child(this.button(t, "git-log-fetch", "Fetch all", { tip: fetchWhy ?? "Ask every remote of this repository what is new. Local branches stay as they are.", action: (_e, cx) => this.fetchClick(cx), enabled: !fetchWhy })))
      .child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list("git-log-branches", rows.length, LINE, (i) => rows[i].key, (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(this.branchRow(t, rows[i], L));
          return out;
        }).size_full().on_item_click((key, cx) => this.branchClick(key, cx)).on_item_secondary_click((key, _ev, cx) => this.branchMenuOpen(key, cx)))
        .child(Scrollbar.vertical("git-log-branches").absolute().inset_0())
        .when(Boolean(empty), (e) => e.child(div().absolute().top(0).p(12).text_size(12.5).text_color(L.error ? t.ansi1 : t.dim).child(empty))))
      .child(entry ? this.stashBar(t, L, entry) : gone ? this.droppedBar(t, L, gone) : v_flex().flex_none().px(8).py(6).gap(6).border_t(1).border_color(t.border)
        .child(div().text_size(12).when(Boolean(sel), (e) => e.truncate()).text_color(sel ? t.foreground : t.dim).child(sel ? sel.label : "Right click a branch for its menu"))
        .child(h_flex().gap(6)
          .child(this.button(t, "git-log-checkout", this.asking === "checkout" ? "Reading..." : "Checkout",
            { tip: checkoutWhy ?? "Switch to this branch, after a look at what goes along", action: (_e, cx) => this.checkoutClick(cx), enabled: !checkoutWhy }))
          .child(this.button(t, "git-log-update", "Update",
            { tip: updateWhy ?? "Fetch its server and fast-forward this branch only, if it only fell behind", action: (_e, cx) => this.updateClick(cx), enabled: !updateWhy }))));
  },

  branchMenu(t) {
    const m = this.menu;
    if (!m?.at || m.root !== this.root) return null;
    if (m.file) return this.fileMenu(t);
    if (m.commit) return this.commitMenu(t);
    if (m.stash) {
      const e = this.stashPicked();
      return e ? popupMenu(t, { id: "git-stash-menu", at: m.at, size: this.tabSize, title: e.name, items: this.stashMenuItems(),
        close: () => { this.menu = null; }, wrap: (fn) => this.act(fn) }) : null;
    }
    const { sel, items } = this.menuItems();
    if (!sel) return null;
    return popupMenu(t, { id: "git-branch-menu", at: m.at, size: this.tabSize, title: sel.label, items,
      close: () => { this.menu = null; }, wrap: (fn) => this.act(fn) });
  },

  branchRow(t, r, L) {
    const on = r.kind === "head" ? L.filter === "HEAD" : Boolean(r.ref) && r.ref === L.filter;
    const row = h_flex().id(`git-log-${r.key}`).h(LINE).w_full().pl(6 + r.depth * 14).pr(8).gap(6).items_center().cursor_pointer().text_size(12.5)
      .hover((s) => s.bg(t.hover)).when(on, (e) => e.bg(t.selected));
    if (r.kind === "group") return row.text_color(t.muted)
      .child(svg(`mods/workspace-chrome/chevron-${r.open ? "down" : "right"}.svg`).size(12).flex_none())
      .when(Boolean(r.folder), (e) => e.child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none()))
      .child(div().flex_1().min_w(0).truncate().child(r.label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(r.count)));
    if (r.kind === "stash") return this.stashRow(t, r, L, row);
    if (r.kind === "dropped") return this.droppedRow(t, r, L, row);
    if (r.kind === "head") return row.tooltip("Click: the log of the current branch only")
      .child(div().flex_none().font_medium().child("HEAD"))
      .child(div().min_w(0).truncate().text_color(r.detached ? t.blocked : t.muted).child(r.label));
    return row.tooltip(branchTip(r))
      .child(r.star ? svg("mods/workflow-git/star.svg").size(12).flex_none().text_color(t.ansi3) : svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(t.dim))
      .child(div().min_w(0).truncate().when(Boolean(r.current), (e) => e.font_semibold().text_color(t.accent)).child(r.name))
      .when(Boolean(r.merged), (e) => e.child(tag(t, "merged", t.ansi2)))
      .when(r.gone, (e) => e.child(tag(t, "gone", t.blocked)))
      .child(div().flex_1())
      .when(r.ahead > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`${UP}${r.ahead}`)))
      .when(r.behind > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi4).child(`${DOWN}${r.behind}`)));
  },

  logColumn(t, L) {
    const snap = this.snap?.root === L.root ? this.snap : null, scope = this.scope(), rows = L.rows;
    const wip = Boolean(snap?.rows.length) && !L.query && (!L.filter || L.filter === "HEAD" || L.filter === this.headRef());
    const start = wip ? 1 : 0, count = start + rows.length + (L.more ? 1 : 0), width = this.logWidth ?? 1000;
    const key = (i) => i < start ? "wip" : i - start < rows.length ? rows[i - start].sha : "more";
    const chip = (id, on, action) => h_flex().id(id).h(24).px(8).gap(5).items_center().rounded(6).text_size(12).cursor_pointer()
      .text_color(on ? t.foreground : t.muted).when(on, (e) => e.bg(t.selected).font_medium()).hover((s) => s.bg(t.hover)).on_click(this.act(action));
    const empty = rows.length || wip ? null : L.error ?? (L.want === null ? "Loading..." : L.query ? "No commit has this text" : L.filter ? "Nothing to show for this branch" : "No commits yet");
    // The subject gives way first, then the author; the date stays longest.
    const band = (w) => w >= 360 ? 2 : w >= 220 ? 1 : 0;
    return v_flex().size_full().min_w(0).border_r(1).border_color(t.border)
      .child(h_flex().flex_none().h(32).px(6).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().id("git-log-search").flex_1().min_w(90).max_w(220).tooltip("Text of a commit message, or the start of a hash").child(this.searchField(t, this.logSearch)))
        .when(Boolean(L.filter), (e) => e.child(chip("git-log-filter", true, (_e, cx) => this.logFilter(null, cx)).flex_shrink(1).min_w(0).border_1().border_color(t.accent).tooltip("Back to the scope")
          .child(div().flex_none().text_color(t.dim).child("Branch:")).child(div().min_w(0).truncate().child(L.filter === "HEAD" ? `HEAD${L.tree?.head.branch ? ` (${L.tree.head.branch})` : ""}` : refLabel(L.filter))).child(div().flex_none().text_color(t.dim).child("x"))))
        .child(div().flex_1())
        .children(SCOPES.map((s) => chip(`git-log-scope-${s.id}`, !L.filter && scope === s.id, (_e, cx) => this.setScope(s.id, cx))
          .tooltip(L.filter ? "Back to the scope, without the branch filter" : `${s.label}: ${s.id === "head" ? "the current branch" : s.id === "local" ? "local branches" : "local and server branches, tags"}`).child(s.label))))
      .when(Boolean(rows.length && L.error), (e) => e.child(div().px(10).py(4).text_size(11).text_color(t.ansi1).child(L.error)))
      .child(div().id("git-log-area").flex_1().min_h(0).relative()
        .on_size_change((s, cx) => { const w = s.width / (settings().zoom || 1), was = this.logWidth; this.logWidth = w; if (was === null || band(w) !== band(was)) cx.notify(); })
        .child(v_virtual_list("git-log-list", count, ROW, key, (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(i < start ? this.wipRow(t, snap) : i - start < rows.length ? this.logRow(t, L, i - start, band(width)) : this.moreRow(t, L));
          return out;
        }).size_full().on_item_click((k, cx) => this.logClick(k, cx)).on_item_secondary_click((k, _ev, cx) => this.commitMenuOpen(k, cx)))
        .child(Scrollbar.vertical("git-log-list").absolute().inset_0())
        .when(Boolean(empty), (e) => e.child(div().absolute().top(0).p(12).text_size(12.5).text_color(L.error ? t.ansi1 : t.dim).child(empty))));
  },

  logRow(t, L, i, band) {
    const row = L.rows[i];
    const merge = row.parents.length > 1, shown = row.refs.slice(0, 3), hidden = row.refs.length - shown.length;
    return h_flex().id(`git-log-${row.sha}`).h(ROW).w_full().pl(8).pr(10).gap(8).items_center().cursor_pointer().text_size(12.5)
      .hover((s) => s.bg(t.hover)).when(row.sha === L.selected, (e) => e.bg(t.selected))
      .tooltip(`${short(row.sha)}  ${row.author}  ${stamp(row.time)}${row.unpushed ? "\nOn no server yet" : ""}\nRight click: copy, new branch${row.sha === this.snap?.head && this.snap?.branch ? ", undo, amend" : ""}`)
      .child(drawGraph(L.rows, i, t))
      .child(h_flex().flex_1().min_w(0).gap(6).items_center()
        .child(div().min_w(0).truncate().text_color(merge ? t.dim : t.foreground).child(row.subject))
        // Labels give way with the subject and are cut inside their own box, never over the author.
        .when(shown.length > 0, (e) => e.child(h_flex().flex_shrink(1).min_w(0).gap(6).overflow_hidden()
          .children(shown.map((ref) => refTag(t, ref).flex_shrink(1).min_w(24)))))
        .when(hidden > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`+${hidden}`))))
      .when(band >= 2, (e) => e.child(div().w(100).flex_none().truncate().text_size(12).text_color(merge ? t.dim : t.muted).child(row.author)))
      .when(band >= 1, (e) => e.child(div().w(52).flex_none().text_right().text_size(12).text_color(t.dim).child(when(row.time))));
  },

  wipRow(t, snap) {
    const n = snap.rows.length;
    return h_flex().id("git-log-wip").h(ROW).w_full().px(10).gap(8).items_center().cursor_pointer().text_size(12.5).text_color(t.blocked)
      .hover((s) => s.bg(t.hover)).tooltip("Click: the Commit view").child(`Uncommitted changes (${n} file${n === 1 ? "" : "s"})`);
  },

  moreRow(t, L) {
    return h_flex().id("git-log-more").h(ROW).w_full().px(12).items_center().cursor_pointer().text_size(12).text_color(t.accent).hover((s) => s.bg(t.hover))
      .child(L.busy ? "Loading..." : `Show ${PAGE} more`);
  },

  commitColumn(t, L) {
    if (L.right === "stash") return this.stashColumn(t, L);
    const c = L.commit;
    if (!c) return v_flex().size_full().p(14).text_size(12.5).text_color(t.dim).child(L.rows.length ? "Pick a commit to see its files and message" : "");
    const tree = c.tree ?? [], files = tree.filter((r) => r.kind === "file").length, high = tree.length ? tree.length * LINE : 60;
    // The tree is as tall as its rows and gives way when the column is short: the message stays right under it.
    return v_flex().size_full().min_w(0)
      .child(h_flex().flex_none().h(32).px(10).gap(8).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(c.loading ? "Loading..." : c.error ? "" : `${files} file${files === 1 ? "" : "s"}${c.limited ? ", the first 1,000 shown" : ""}`))
        .when((c.parents?.length ?? 0) > 1, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child("merge, vs first parent"))))
      .child(div().h(high).flex_shrink(1).min_h(Math.min(60, high)).relative()
        .child(v_virtual_list("git-log-files", tree.length, LINE, (i) => tree[i].key, (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(this.fileTreeRow(t, tree[i], L));
          return out;
        }).size_full().on_item_click((key, cx) => this.fileClick(key, cx)))
        .child(Scrollbar.vertical("git-log-files").absolute().inset_0())
        .when(Boolean(c.error), (e) => e.child(div().absolute().top(0).p(12).text_size(12.5).text_color(t.ansi1).child(c.error))))
      .when(!c.loading && !c.error, (e) => e.child(this.commitDetails(t, L, c)));
  },

  fileTreeRow(t, r, L) {
    const row = h_flex().id(`git-log-${r.key}`).h(LINE).w_full().pl(8 + r.depth * 14).pr(8).gap(6).items_center().text_size(12.5);
    if (r.kind === "dir") return row.text_color(t.muted)
      .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none())
      .child(div().min_w(0).truncate().child(r.name))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${r.count} file${r.count === 1 ? "" : "s"}`));
    const [letter, color, word] = STATUS[r.status] ?? STATUS.M;
    return row.cursor_pointer().hover((s) => s.bg(t.hover)).when(r.key === `f:${L.file}`, (e) => e.bg(t.selected)).tooltip(`${r.untracked ? "Untracked, kept by the stash" : word}: ${r.path}`)
      .child(div().w(12).flex_none().text_size(11).font_medium().text_color(t[color] ?? t.muted).child(letter))
      .child(div().flex_1().min_w(0).truncate().child(r.name))
      .when(Boolean(r.untracked), (e) => e.child(tag(t, "untracked", t.dim)))
      .when(Boolean(r.binary), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child("binary")))
      .when(!r.binary && r.add > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${r.add}`)))
      .when(!r.binary && r.del > 0, (e) => e.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`-${r.del}`)));
  },

  commitDetails(t, L, c) {
    const names = L.contains, more = names ? names.length - 5 : 0, mono = settings().font_family ?? "JetBrains Mono";
    const dates = stamp(c.ctime) !== stamp(c.time) ? `${stamp(c.time)}, committed ${stamp(c.ctime)}${c.committer !== c.author ? ` by ${c.committer}` : ""}` : stamp(c.time);
    return v_flex().id("git-log-details").flex_none().max_h(300).overflow_y_scroll().px(12).py(10).gap(6).border_t(1).border_color(t.border).text_size(12.5)
      .child(div().font_medium().child(c.subject))
      .when(Boolean(c.body), (e) => e.child(div().text_size(12).text_color(t.muted).child(c.body)))
      .child(h_flex().flex_wrap().gap(6).items_center().text_size(12).text_color(t.muted)
        .child(div().id("git-log-sha").px(5).rounded(4).cursor_pointer().font_family(mono).text_size(11).hover((s) => s.bg(t.hover)).tooltip("Copy the full hash")
          .on_click(this.act((_e, cx) => this.copySha(c.sha, cx))).child(L.copied === c.sha ? "copied" : short(c.sha)))
        .child(div().child(c.author))
        .child(div().text_color(t.dim).child(`<${c.email}>`)))
      .child(div().text_size(12).text_color(t.dim).child(dates))
      .when(c.refs.length > 0, (e) => e.child(h_flex().flex_wrap().gap(4).children(c.refs.map((ref) => refTag(t, ref)))))
      .child(div().text_size(12).text_color(t.muted).child(!names ? "In ... branches" : names.length
        ? `In ${names.length} branch${names.length === 1 ? "" : "es"}: ${names.slice(0, 5).join(", ")}${more > 0 ? ` +${more}` : ""}` : "In no branch"));
  },

  logDiff(t, size, L) {
    if (!L.file) return div();
    const src = this.rightSource(L), rows = (src?.tree ?? []).filter((r) => r.kind === "file"), files = rows.map((r) => r.key.slice(2)), i = files.indexOf(L.file);
    const step = (d) => (_e, cx) => { const id = files[i + d]; if (id) this.logOpenFile(id, cx); };
    const where = src?.kind === "stash" ? `stash ${short(src.entry.sha)}` : short(src?.sha ?? L.selected);
    const header = h_flex().flex_none().h(32).px(10).gap(6).items_center().border_b(1).border_color(t.border).text_size(12.5)
      .child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_size(11).text_color(t.dim).child(where))
      .child(div().flex_1().min_w(0).truncate().child(`${rows[i]?.path ?? L.file}${rows[i]?.untracked ? "  (untracked)" : ""}`))
      .when(i > 0, (e) => e.child(this.icon(t, "git-log-diff-prev", "nav-back.svg", "Previous file of this commit", step(-1))))
      .when(i >= 0 && i < files.length - 1, (e) => e.child(this.icon(t, "git-log-diff-next", "nav-forward.svg", "Next file of this commit", step(1))))
      .child(this.button(t, "git-log-viewer", "Open in Diff tab", { tip: `This diff in the Diff tab, with the ${src?.kind === "stash" ? "entry's" : "commit's"} other files`, action: () => this.logDiffTab() }))
      .child(this.icon(t, "git-log-diff-close", "close.svg", "Close the diff (Esc)", (_e, cx) => { L.file = null; L.diff = null; cx.notify(); }));
    return v_flex().size_full().border_b(1).border_color(t.border)
      .child(this.diffPane(t, size, { diff: L.diff ?? EMPTY, id: `git-log-diff-${L.seq}`, header, empty: L.diff ? null : "Loading..." }));
  },
};
