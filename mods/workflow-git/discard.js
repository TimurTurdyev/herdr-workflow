// Discard of files' changes from the Commit view. The tracked files are saved first as a stash entry of just their
// paths (a scratch index: HEAD, their index side, then their files, as git stash push builds one), then go back to HEAD;
// untracked files go to the Trash. Two looks under the lock: before the entry is saved, and before each row is taken
// back; the outcome is read from the paths after, never from the exit codes.
import { exec } from "herdr";
import * as ops from "./gitops.js";
import * as stash from "./stash.js";
import * as backup from "./backup.js";
import { hidden, somethingAt } from "./reset.js";
import { unsavedIn, unsavedPlace, stopWhy, UNMERGED_WHY } from "./git.js";
import { stamp } from "./history.js";
import { fold } from "./branchops.js";

const { read, text, short, joined, pathsOf } = ops;
const { pathStates, inTree, diskOf, notAsWritten, TRASH } = stash;
const LOCALE = ["LC_ALL=en_US.UTF-8"];
const SHOWN = 200, BATCH = 200;
const few = (list, n = 12) => list.length > n ? `${list.slice(0, n).join(", ")} and ${list.length - n} more` : list.join(", ");
const label = (r) => r.orig ? `${r.orig} -> ${r.path}` : r.path;
const rowKey = (r) => `${r.xy} ${r.key}`;
const staged = (r) => !r.untracked && r.xy[0] !== ".";
const chunks = (list) => { const out = []; for (let i = 0; i < list.length; i += BATCH) out.push(list.slice(i, i + BATCH)); return out; };
// The index entry at stage 0 of a path's state, "<mode> <blob>", or null.
const indexOf = (state) => state.split("|")[0].split(",").find((x) => x.endsWith(" 0"))?.slice(0, -2) ?? null;
const blobOf = (disk) => /^[FXL] /.test(disk) ? disk.split(" ").pop() : null;
const absent = (disk) => disk === "N" || disk === "D";

export const discardable = (row) => row.kind !== "conflict" && row.kind !== "repo";

// Why these rows can't be discarded now, by what costs nothing; null: offered. ctx: {snap, busy, updating, on}
export function discardWhy(rows, { snap = null, busy = false, updating = false, on = null } = {}) {
  if (on) return "This place is on another machine: the Git tab writes only on this computer";
  if (!snap) return "Loading...";
  if (busy) return "Another git write is running in this repository: wait for it to finish";
  if (updating) return "Update all is running in this space: wait for it to finish";
  if (snap.stop) return stopWhy(snap.stop);
  if (snap.rows.some((r) => r.kind === "conflict")) return UNMERGED_WHY;
  if (!rows.length) return "Nothing to discard";
  return null;
}

// The entry's name, one line: the first files, and how many more.
export function entryName(rows, at = Date.now()) {
  const names = rows.map((r) => r.path.replace(/[\r\n\t]+/g, " ")), shown = [];
  for (const n of names) { if (shown.length && [...shown, n].join(", ").length > 60) break; shown.push(n); }
  const more = names.length - shown.length;
  return `Herdr: discarded ${shown.join(", ")}${more ? ` and ${more} more` : ""} ${stamp(at)}`;
}

// What is at each of these paths that isn't a folder: the path itself, or the files and links under a folder.
async function filesAt(root, paths) {
  if (!paths.length) return new Map();
  const r = await exec("sh", ["-c", 'for d; do find "./$d" ! -type d -print0 2>/dev/null; printf "\\001\\0"; done', "under", ...paths], { cwd: root, timeout: 60000 });
  const out = new Map(), parts = r.stdout.split("\0");
  let i = 0;
  for (const d of paths) { const list = []; for (; i < parts.length && parts[i] !== "\x01"; i++) if (parts[i]) list.push(parts[i].slice(2)); i++; out.set(d, list); }
  return out;
}

// Which of these folders HEAD has: one cat-file for all.
async function headDirs(root, dirs) {
  const ok = dirs.filter((d) => !d.includes("\n"));
  if (!ok.length) return new Set(dirs);
  const r = await exec("sh", ["-c", `printf '%s\\n' "$@" | git cat-file --batch-check='%(objecttype)'`, "dirs", ...ok.map((d) => `HEAD:${d}`)], { cwd: root, timeout: 15000 });
  const types = r.stdout.split("\n");
  return new Set([...dirs.filter((d) => d.includes("\n")), ...ok.filter((d, i) => r.code === 0 ? types[i] === "tree" : true)]);
}

// What makes this discard lose or refuse something, before anything changes: {why, list} or null.
// rows: the rows, untracked ones included as they go; facts: {states, head} of their paths.
async function blocks(snap, rows, facts) {
  const root = snap.root, tracked = rows.filter((r) => !r.untracked), loose = rows.filter((r) => r.untracked), all = snap.rows;
  if (snap.stop) return { why: `a ${snap.stop} is in progress` };
  const unmerged = all.filter((r) => r.kind === "conflict").map((r) => r.path);
  if (unmerged.length) return { why: "there are unmerged files here: resolve them in the Commit view first", list: unmerged };
  const odd = rows.filter((r) => !discardable(r));
  if (odd.length) return { why: "unmerged files and repositories inside this one aren't discarded here", list: odd.map(label) };
  if ((await exec("sh", ["-c", '[ -x "$1" ]', "ready", TRASH]).catch(() => null))?.code !== 0) return { why: `there is no ${TRASH} on this Mac (it comes with macOS 15): new files go to the Trash, and Apply of the entry needs it too` };
  const paths = rows.flatMap(pathsOf), set = new Set(paths);
  const unsaved = unsavedIn(root).filter((u) => set.has(u.file));
  if (unsaved.length) return { why: `there are unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first`, list: unsaved.map((u) => u.file) };
  const tpaths = tracked.flatMap(pathsOf);
  const hide = await hidden(root, tpaths);
  if (hide.length) return { why: "git is told to ignore changes to these files (assume-unchanged or skip-worktree): it hides what would be discarded", list: hide };
  const links = tracked.filter((r) => r.sub || pathsOf(r).some((p) => facts.head[p]?.mode === "160000" || indexOf(facts.states[p])?.startsWith("160000 "))).map(label);
  if (links.length) return { why: "a submodule is among them: discard its changes inside it, in a terminal", list: links };
  const cased = tracked.filter((r) => r.orig && r.orig !== r.path && fold(r.orig) === fold(r.path)).map(label);
  if (cased.length) return { why: "a rename only in letter case: on this Mac it is one file on disk under two names in the index. Discard it in a terminal", list: cased };
  const going = new Set(loose.map((r) => r.path));
  for (const r of tracked.filter((x) => x.orig)) {
    if (!going.has(r.orig) && (await somethingAt(root, [r.orig])).length) return { why: `${label(r)} is picked, and something is on disk under the old name ${r.orig}, not picked: move it away first` };
  }
  // A path out of the index and still on disk (git rm --cached): either side taken back takes the other's file.
  const looseAll = new Set(all.filter((x) => x.untracked).map((x) => x.path)), trackedAll = new Set(all.filter((x) => !x.untracked).flatMap(pathsOf));
  const both = [...new Set([...[...going].filter((p) => trackedAll.has(p)),
    ...tpaths.filter((p) => looseAll.has(p) || (indexOf(facts.states[p]) === null && !absent(diskOf(facts.states[p]))))])];
  if (both.length) return { why: "removed from the index but kept on disk: commit that first", list: both };
  // Its own content only in the index: Apply (the files on disk only) would bring back nothing of it.
  const only = tracked.filter((r) => staged(r) && (() => {
    const p = r.path, disk = diskOf(facts.states[p]), h = facts.head[p], idx = indexOf(facts.states[p]);
    if (!idx || (h && idx === `${h.mode} ${h.oid}`)) return false;
    return absent(disk) || (r.xy[1] !== "." && h && blobOf(disk) === h.oid);
  })()).map(label);
  if (only.length) return { why: "only in the index: commit or unstage it first", list: only };
  // What goes back from HEAD where there is nothing now: whatever is there instead must go to the Trash with it.
  const back = tpaths.filter((p) => facts.head[p] && absent(diskOf(facts.states[p])));
  const hits = (await somethingAt(root, back)).filter((h) => !going.has(h)), at = await filesAt(root, hits);
  const inWay = hits.filter((h) => at.get(h).some((f) => !going.has(f)));
  if (inWay.length) return { why: "something that isn't picked is on disk where a file or folder goes back from HEAD: move them away first", list: inWay };
  if (tracked.length) {
    if (!snap.head) return { why: "the repository has no commits yet: there is no last commit to go back to" };
    for (const v of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
      const r = await read(root, null, ["var", v]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) return { why: `git can't name the author of the stash entry (${r.stderr.trim().split("\n").pop() || `git var ${v} failed`}): set user.name and user.email` };
    }
  }
  return null;
}

async function factsOf(root, rows) {
  const paths = rows.flatMap(pathsOf), tracked = rows.filter((r) => !r.untracked).flatMap(pathsOf);
  const st = await pathStates(root, paths), h = tracked.length && (await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])).code === 0 ? await inTree(root, "HEAD", tracked) : new Map();
  return { states: st.states, head: Object.fromEntries([...h].map(([p, x]) => [p, { mode: x.mode, oid: x.oid }])) };
}

// {ok, plan, warnings} | {ok: false, why, list}. snap: the tab's, with key; rows: as shown; many: the ticked rows,
// whose untracked files go only with the confirmation's tick.
export async function prepareDiscard(snap, rows, { many = false } = {}) {
  const now = await ops.snapshot(snap.root, null);
  const c = ops.changes(snap, now);
  if (c) return { ok: false, why: `the repository changed since you looked (${c}): look again` };
  const listed = new Map(now.rows.map((r) => [rowKey(r), r])), gone = rows.filter((r) => !listed.has(rowKey(r)));
  if (gone.length) return { ok: false, why: "the files changed since you looked: look again", list: gone.map(label) };
  const picked = rows.map((r) => listed.get(rowKey(r))), tracked = picked.filter((r) => !r.untracked), loose = picked.filter((r) => r.untracked);
  const facts = await factsOf(now.root, picked);
  // The untracked files of a ticked set go only with the tick: what stops one way or the other is said by the tick.
  const block = await blocks(now, many ? tracked : picked, facts);
  const looseBlock = many && loose.length ? await blocks(now, picked, facts) : null;
  if (block && (!many || !loose.length || looseBlock)) return { ok: false, ...(many && loose.length ? looseBlock : block) };
  if (!tracked.length && looseBlock) return { ok: false, ...looseBlock };
  const said = (b) => b ? `${b.why}${b.list?.length ? `: ${few(b.list)}` : ""}` : null;
  const keep = tracked.filter((r) => staged(r) && r.xy[1] !== "." && (() => {
    const idx = indexOf(facts.states[r.path]), disk = blobOf(diskOf(facts.states[r.path]));
    return idx && disk && idx.split(" ")[1] !== disk;
  })()).map(label);
  const set = new Set(picked.flatMap(pathsOf)), subject = now.head ? text(await read(now.root, null, ["log", "-1", "--no-show-signature", "--format=%s", "HEAD", "--"])) : "";
  return { ok: true, warnings: (await ops.warnings(snap.root)).filter((w) => w.agents), plan: {
    root: now.root, key: snap.key, common: now.common, gitDir: now.gitDir, branch: now.branch, head: now.head, stop: null, subject,
    tracked, loose, states: facts.states, inHead: facts.head, keep, name: entryName(tracked.length ? tracked : loose),
    trackedWhy: said(block), looseWhy: said(looseBlock),
    others: now.rows.filter((r) => !pathsOf(r).some((p) => set.has(p))).length,
  } };
}

export function describeDiscard(p, repoName, many) {
  const n = p.tracked.length, u = p.loose.length, single = !many ? [...p.tracked, ...p.loose][0] : null;
  const what = (loose) => [
    ...(n ? [`Tracked files go back to the last commit (${short(p.head)}); their changes go to the stash entry "${p.name}" first. Apply in the result brings them back, or Log, Stash, where the entry lists all its files.`] : []),
    ...(p.keep.length ? [{ warn: true, text: `The staged version is kept in the entry, but Apply brings back only the file on disk: ${few(p.keep)}.` }] : []),
    ...(loose ? [`${loose === 1 && single ? `${single.path} is untracked: it goes` : `${loose} untracked file(s) go`} to the Trash: Finder puts them back.`] : []),
    p.others ? `Other changes stay as they are: ${p.others} file(s).` : "No other changes.",
  ];
  const listOf = (rows) => ({ listTitle: "Files:", list: rows.slice(0, SHOWN).map((r) => ({ text: `${r.untracked ? "untracked" : r.xy.padEnd(9)}  ${label(r)}` })), more: Math.max(0, rows.length - SHOWN) });
  const base = { title: single ? `${repoName}: discard the changes of ${label(single)}` : `${repoName}: discard the changes of ${n + u} ticked file(s)`, ok: "Discard", danger: true };
  if (!many) return { ...base, lines: what(u), ...listOf([...p.tracked, ...p.loose]) };
  const tick = u ? { label: `Also move ${u} untracked file(s) to the Trash`, on: false, off: `${u} untracked file(s) stay.`,
    with: { lines: [...what(u), ...(p.looseWhy ? [{ bad: true, text: `Not with the untracked files: ${p.looseWhy}.` }] : [])], ...listOf([...p.tracked, ...p.loose]),
      okWhy: p.looseWhy ? `Not with the untracked files: ${p.looseWhy}` : null } } : null;
  const alone = p.trackedWhy ? `Not without the untracked files: ${p.trackedWhy}` : n ? null : "Nothing to discard without the untracked files";
  return { ...base, lines: [...what(0), ...(p.trackedWhy ? [{ bad: true, text: `${alone}.` }] : [])], ...listOf(p.tracked), tick, okWhy: alone };
}

// The stash entry of the tracked rows, made over a scratch index, every git through gitw:
// {sha, tree}, or throws. Its content is checked against the states looked at; a difference is {moved: [paths]}.
async function saveEntry(path, req, lock) {
  const root = req.root, tracked = req.tracked, paths = tracked.flatMap(pathsOf), onIndex = tracked.filter(staged).flatMap(pathsOf);
  const branch = req.branch ?? "(no branch)";
  const git = (env, args) => ops.gitw(path, root, ["--literal-pathspecs", ...args], lock, undefined, [...env, ...LOCALE]);
  return stash.scratch(root, null, async (g) => {
    const must = async (args) => { const r = await g(args); if (r.code !== 0) throw new Error(`git ${args[0]}: ${joined(r) || `exit ${r.code}`}`); return r; };
    await must(["read-tree", req.head]);
    const put = [], drop = [];
    for (const p of onIndex) { const e = indexOf(req.states[p]); if (e) put.push("--cacheinfo", `${e.replace(" ", ",")},${p}`); else drop.push(p); }
    for (let i = 0; i < put.length; i += 2 * BATCH) await must(["update-index", "--add", ...put.slice(i, i + 2 * BATCH)]);
    for (const b of chunks(drop)) await must(["update-index", "--remove", "--", ...b]);
    const itree = text(await must(["write-tree"]));
    const icommit = text(await must(["commit-tree", itree, "-p", req.head, "-m", `index on ${branch}: ${short(req.head)} ${req.subject}`]));
    for (const b of chunks(paths)) await must(["update-index", "--add", "--remove", "--", ...b]);
    const wtree = text(await must(["write-tree"]));
    const sha = text(await must(["commit-tree", wtree, "-p", req.head, "-p", icommit, "-m", `On ${branch}: ${req.name}`]));
    // Exactly what was looked at, and nothing else: an edit made while it was built shows here.
    const moved = new Set(), changed = async (a, b) => (await read(root, null, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", a, b])).stdout.split("\0").filter(Boolean);
    const ion = new Set(onIndex), all = new Set(paths);
    for (const p of await changed(req.head, itree)) if (!ion.has(p)) moved.add(p);
    for (const p of await changed(req.head, wtree)) if (!all.has(p)) moved.add(p);
    const [it, wt] = [await inTree(root, itree, onIndex), await inTree(root, wtree, paths)];
    const mode = text(await read(root, null, ["config", "--type=bool", "--get", "core.fileMode"])) !== "false";
    for (const p of onIndex) { const e = indexOf(req.states[p]), x = it.get(p); if ((e ?? null) !== (x ? `${x.mode} ${x.oid}` : null)) moved.add(p); }
    for (const p of paths) {
      const disk = diskOf(req.states[p]), x = wt.get(p), blob = blobOf(disk);
      const same = !blob ? !x : Boolean(x) && x.oid === blob && (disk[0] === "L" ? x.mode === "120000" : !mode || x.mode === (disk[0] === "X" ? "100755" : "100644"));
      if (!same) moved.add(p);
    }
    return { sha, tree: wtree, moved: [...moved].sort() };
  }, git);
}

// Paths of rows, the way the discard left them, as Put back checks them.
const putBackOf = (sha, paths, end, entryTree) => {
  const back = paths.filter((p) => entryTree.has(p));
  return back.length ? { sha, paths: back, states: Object.fromEntries(back.map((p) => [p, end[p]])) } : null;
};

// req: plan + {untracked (the untracked rows go too), anyway}
export async function discard(req, lock) {
  const path = await ops.loginPath(), root = req.root;
  const now = await ops.snapshot(root, null).catch((err) => ({ error: String(err?.message ?? err) }));
  if (now.error) return { ok: false, moved: true, output: `Nothing discarded: the repository can't be read (${now.error}).` };
  const c = ops.changes(req, now);
  if (c) return { ok: false, moved: true, output: `Nothing discarded: the repository changed since you looked (${c}).` };
  if (!req.anyway) {
    const agents = await ops.agentsIn(root);
    if (agents.length) return { ok: false, moved: true, output: `Nothing discarded: an agent started working here: ${agents.map((a) => a.tab).join(", ")}. Look again.` };
  }
  const rows = [...req.tracked, ...(req.untracked ? req.loose : [])];
  if (!rows.length) return { ok: false, output: "Nothing discarded: there was nothing to discard without the untracked files." };
  const listed = new Set(now.rows.map(rowKey)), gone = rows.filter((r) => !listed.has(rowKey(r)));
  if (gone.length) return { ok: false, moved: true, output: `Nothing discarded: changed since you looked: ${few(gone.map(label))}.` };
  const paths = rows.flatMap(pathsOf), facts = await factsOf(root, rows);
  const off = paths.filter((p) => facts.states[p] !== req.states[p]);
  if (off.length) return { ok: false, moved: true, output: `Nothing discarded: changed since you looked: ${few(off)}.` };
  const block = await blocks(now, rows, facts);
  if (block) return { ok: false, output: `Nothing discarded: ${block.why}${block.list?.length ? `: ${few(block.list)}` : ""}.` };

  // First the way back: no entry, nothing taken back.
  let entry = null;
  if (req.tracked.length) {
    const before = await stash.readStashes(root).catch(() => null);
    if (!before) return { ok: false, output: "Nothing discarded: the stash list can't be read now." };
    let made;
    try { made = await saveEntry(path, req, lock); }
    catch (err) { return { ok: false, state: "failed", title: "Nothing discarded", output: `The stash entry couldn't be made: ${String(err?.message ?? err)}` }; }
    if (made.moved.length) return { ok: false, moved: true, output: `Nothing discarded: changed while the entry was made: ${few(made.moved)}.` };
    const gs = `On ${req.branch ?? "(no branch)"}: ${req.name}`;
    let r = null, error = null;
    try { r = await ops.gitw(path, root, ["stash", "store", "-m", gs, made.sha], lock, undefined, LOCALE); }
    catch (err) { error = String(err?.message ?? err); }
    const after = await stash.readStashes(root).catch(() => null), hit = after?.list.find((e) => e.sha === made.sha);
    const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
    if (!after) return { ok: false, state: "unknown", title: "Nothing discarded; whether the entry was saved is unknown", hint: `The stash list can't be read now. The entry is ${made.sha}: ${stash.backCommand({ gs, sha: made.sha })}`, output };
    if (!hit || after.list.filter((e) => e.sha === made.sha).length <= before.list.filter((e) => e.sha === made.sha).length)
      return { ok: false, state: error ? "unknown" : "failed", title: "Nothing discarded: the stash entry wasn't saved",
        hint: `git made it as ${made.sha}, but it isn't in the stash list. To keep it anyway: ${stash.backCommand({ gs, sha: made.sha })}`, output: output || `git stash store ended with exit ${r?.code}` };
    entry = { sha: made.sha, gs: hit.gs, name: hit.name, key: hit.key, tree: made.tree };
  }
  const saved = entry ? ` The entry "${entry.name}" ${short(entry.sha)} was saved: Drop it in Log, Stash if you don't need it.` : "";
  try { return await discardFiles(path, req, lock, { now, rows, paths, entry, saved }); }
  catch (err) {
    return { ok: false, state: "unknown", title: "Careful: the discard stopped after its entry was saved",
      hint: `Look at the files before doing it again.${entry ? ` The entry "${entry.name}" ${short(entry.sha)} has their changes: ${stash.backCommand({ gs: entry.gs, sha: entry.sha })} if it isn't in Log, Stash.` : ""}`, output: String(err?.message ?? err) };
  }
}

// From the last look on: the files back to HEAD, the untracked ones to the Trash, the outcome read from the paths.
async function discardFiles(path, req, lock, { now, rows, paths, entry, saved }) {
  const root = req.root;
  // The last look before the files change: what changed since the entry was made stays as it is now.
  const head = text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null;
  if (head !== req.head) return { ok: false, state: "failed", title: `Nothing discarded: HEAD moved (${short(req.head)} -> ${short(head)})`, hint: saved.trim() || undefined };
  const look = await pathStates(root, paths).catch(() => null);
  if (!look) return { ok: false, state: "failed", title: "Nothing discarded: the files can't be read now", hint: saved.trim() || undefined };
  let go = rows.filter((r) => pathsOf(r).every((p) => look.states[p] === req.states[p]));
  const kept = rows.filter((r) => !go.includes(r));
  const keptOf = (list) => list.length ? `Changed meanwhile, kept: ${few(list.map(label))}${entry ? "; their earlier version is in the entry" : ""}.` : "";
  let keptNote = keptOf(kept);
  if (!go.length) return { ok: false, state: "failed", title: "Nothing discarded: the files changed meanwhile", hint: `${keptNote}${saved}` };

  const gp = go.flatMap(pathsOf), inHead = req.inHead, fresh = gp.filter((p) => !inHead[p]), back = gp.filter((p) => inHead[p]);
  const notes = [], trashed = [], late = [];
  let cut = null;
  try {
    // What HEAD doesn't have: to the Trash, then out of the index once its file is gone.
    const toTrash = fresh.filter((p) => !absent(diskOf(look.states[p])));
    for (const b of chunks(toTrash)) {
      // Cut off by its time limit, trash may still move them: that is an unknown, not a refusal.
      const t = await exec(TRASH, ["-s", ...b.map((p) => `${root}/${p}`)], { timeout: 600000 }).catch((err) => { throw new Error(`the Trash didn't finish (${err?.message ?? err}): whether it moved ${few(b)} is unknown`); });
      if (t.code !== 0) notes.push(`The Trash refused: ${(t.stderr || t.stdout || "").trim() || `exit ${t.code}`}`);
    }
    const left = toTrash.length ? new Set(await somethingAt(root, toTrash)) : new Set();
    trashed.push(...toTrash.filter((p) => !left.has(p)));
    const unindex = fresh.filter((p) => !left.has(p) && indexOf(look.states[p]) !== null);
    for (const b of chunks(unindex)) {
      const r = await ops.gitw(path, root, ["--literal-pathspecs", "update-index", "--remove", "--", ...b], lock);
      if (r.code !== 0) notes.push(`git update-index: ${joined(r)}`);
    }
    // Folders HEAD doesn't have that the Trash emptied, and a folder where HEAD has a file: only empty ones go.
    const dirs = new Set(back.filter((p) => diskOf(look.states[p]) === "D"));
    for (const p of trashed) for (let k = p.lastIndexOf("/"); k > 0; k = p.lastIndexOf("/", k - 1)) dirs.add(p.slice(0, k));
    const kept = dirs.size ? await headDirs(root, [...dirs]) : new Set();
    const empty = [...dirs].filter((d) => !kept.has(d)).sort((a, b) => b.split("/").length - a.split("/").length);
    if (empty.length) await exec("sh", ["-c", 'for d; do rmdir -- "$d" 2>/dev/null; done; exit 0', "rmdir", ...empty], { cwd: root });
    // The Trash can take seconds: right before git writes the files, an edit made meanwhile keeps its row as it is.
    // A folder emptied and removed above, where HEAD has a file, is this discard's own change.
    const last = back.length ? (await pathStates(root, back)).states : {};
    const ours = (p) => { const was = look.states[p], is = last[p]; return is === was || (diskOf(was) === "D" && diskOf(is) === "N" && is.split("|")[0] === was.split("|")[0]); };
    late.push(...go.filter((r) => !r.untracked && pathsOf(r).some((p) => inHead[p] && !ours(p))));
    const lateSet = new Set(late.flatMap(pathsOf));
    // The rest to HEAD, except where something is on disk that git would delete with it.
    const absentBack = back.filter((p) => !lateSet.has(p) && absent(diskOf(look.states[p]))), hits = await somethingAt(root, absentBack);
    const stuck = new Set(absentBack.filter((p) => hits.some((h) => p === h || p.startsWith(h + "/"))));
    for (const p of stuck) notes.push(`${p}: something is on disk there now: not put back`);
    for (const b of chunks(back.filter((p) => !stuck.has(p) && !lateSet.has(p)))) {
      const r = await ops.gitw(path, root, ["--literal-pathspecs", "checkout", "HEAD", "--", ...b], lock, undefined, LOCALE);
      if (r.code !== 0) notes.push(`git checkout: ${joined(r)}`);
    }
  } catch (err) { cut = String(err?.message ?? err); }
  if (late.length) { go = go.filter((r) => !late.includes(r)); keptNote = keptOf([...kept, ...late]); }

  // The outcome by the paths: back as in HEAD, or gone when HEAD hasn't them.
  const end = await pathStates(root, gp).catch(() => null);
  const asHead = end ? await notAsWritten(root, back.filter((p) => /^[FX] /.test(diskOf(end.states[p])) && inHead[p].mode !== "120000").map((p) => [p, `${inHead[p].mode} ${inHead[p].oid}`])).catch(() => null) : null;
  const done = (p) => {
    const s = end.states[p], h = inHead[p], disk = diskOf(s);
    if (!h) return indexOf(s) === null && disk === "N";
    if (indexOf(s) !== `${h.mode} ${h.oid}`) return false;
    return h.mode === "120000" ? disk === `L ${h.oid}` : /^[FX] /.test(disk) && !asHead.has(p);
  };
  const output = [cut ? `The command was cut off: ${cut}` : "", ...notes].filter(Boolean).join("\n");
  const inTrash = trashed.length ? ` In the Trash (Finder puts them back): ${few(trashed)}.` : "";
  if (cut || !end || !asHead) {
    const changed = end ? gp.filter((p) => end.states[p] !== look.states[p]) : null;
    return { ok: false, state: "unknown", title: cut ? "Careful: the discard was cut off" : "Careful: how the discard ended is unknown",
      hint: `${!changed ? "The files can't be read now." : changed.length ? `Changed by it so far: ${few(changed)}.` : "No file has changed yet."}${inTrash}${entry ? ` The entry "${entry.name}" ${short(entry.sha)} has their changes.` : ""}`, output };
  }
  const doneRows = go.filter((r) => pathsOf(r).every(done)), notDone = go.filter((r) => !doneRows.includes(r)), loose = trashed.filter((p) => go.some((r) => r.untracked && r.path === p));
  if (!notDone.length && !kept.length && !late.length) {
    // The other changes as they were: none of its commands touch them, so a difference is someone else's.
    const st = await ops.readStatus(root, null).catch(() => null), mine = new Set(gp), outside = (r) => !pathsOf(r).some((p) => mine.has(p));
    const was = new Set(now.rows.filter(outside).map(rowKey)), is = new Set((st?.rows ?? []).filter(outside).map(rowKey));
    const others = st ? [...now.rows.filter((r) => outside(r) && !is.has(rowKey(r))), ...st.rows.filter((r) => outside(r) && !was.has(rowKey(r)))].map(label) : [];
    const also = others.length ? `Changed meanwhile, not by the discard: ${few([...new Set(others)])}.` : "";
    const fine = { ok: true, state: also ? "warning" : "ok", output: [also, output].filter(Boolean).join("\n") };
    if (!entry) return { ...fine, title: `Moved ${trashed.length} file(s) to the Trash`, hint: "To go back: Finder, the Trash, Put Back." };
    return { ...fine, title: `Discarded ${doneRows.length} file(s), saved as "${entry.name}" ${short(entry.sha)}`, discarded: { sha: entry.sha, gs: entry.gs, name: entry.name, key: entry.key },
      hint: `To go back: Apply, or Log, Stash.${loose.length ? ` ${loose.length} untracked file(s) are in the Trash: Put Back in Finder.` : ""}` };
  }
  // Halfway: what changed goes back from the entry onto the disk, while it stays as the discard left it.
  const moved = gp.filter((p) => end.states[p] !== look.states[p] && go.some((r) => !r.untracked && pathsOf(r).includes(p)));
  const put = entry ? putBackOf(entry.sha, moved, end.states, await inTree(root, entry.tree, moved).catch(() => new Map())) : null;
  const parts = [
    doneRows.length ? `Discarded: ${few(doneRows.map(label))}.` : "Nothing was discarded whole.",
    notDone.length ? `Not discarded: ${few(notDone.map(label))}: git's words below.` : "",
    keptNote, inTrash.trim(),
    put ? `Put back returns what changed from the entry, or: ${backup.restoreCommand(root, put.sha, put.paths)}` : entry ? saved.trim() : "",
  ].filter(Boolean);
  return { ok: false, state: "failed", title: "Careful: discarded halfway", hint: parts.join(" "),
    ...(put ? { putBack: { ...put, head: req.head, name: entry.name } } : {}), output };
}

// Put back after a discard that went halfway: the files it changed, from the entry onto the disk, while they are as
// the discard left them. req: {root, key, head, sha, name, paths, states}
export async function putBack(req, lock) {
  const path = await ops.loginPath(), root = req.root, no = (why) => ({ ok: false, title: "Not put back", putBack: req, output: why });
  const head = text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null;
  if (head !== req.head) return no(`HEAD moved since the discard (${short(req.head)} -> ${short(head)}): ${backup.restoreCommand(root, req.sha, req.paths)} still does it.`);
  const now = await pathStates(root, req.paths).catch(() => null);
  if (!now) return no("the files can't be read now: look again.");
  const moved = req.paths.filter((p) => now.states[p] !== req.states[p]);
  if (moved.length) return no(`changed since the discard: ${few(moved)}. Put back would write over that: look at them first.`);
  const unsaved = unsavedIn(root).filter((u) => req.paths.includes(u.file));
  if (unsaved.length) return no(`unsaved edits in the ${unsavedPlace(unsaved)}: ${few(unsaved.map((u) => u.file))}. Save or close them first.`);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["--literal-pathspecs", "restore", `--source=${req.sha}`, "--worktree", "--", ...req.paths], lock, undefined, LOCALE); }
  catch (err) { error = String(err?.message ?? err); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const end = await pathStates(root, req.paths).catch(() => null), tree = await inTree(root, req.sha, req.paths).catch(() => null);
  const unlike = end && tree ? await notAsWritten(root, req.paths.filter((p) => tree.get(p)?.mode !== "120000" && /^[FX] /.test(diskOf(end.states[p]))).map((p) => [p, `${tree.get(p).mode} ${tree.get(p).oid}`])).catch(() => null) : null;
  if (!end || !tree || !unlike) return { ok: false, state: "unknown", title: "Careful: whether Put back worked is unknown", hint: `The files can't be read now. ${backup.restoreCommand(root, req.sha, req.paths)}`, output };
  const back = req.paths.filter((p) => { const x = tree.get(p), disk = diskOf(end.states[p]); return x.mode === "120000" ? disk === `L ${x.oid}` : /^[FX] /.test(disk) && !unlike.has(p); });
  const left = req.paths.filter((p) => !back.includes(p));
  if (!left.length && !error) return { ok: true, title: `Put back ${back.length} file(s) from "${req.name}"`,
    hint: "On disk they are as the entry has them; the index stays as the discard left it, so a renamed file is back as an untracked file under its new name, its old name as in the last commit. The entry stays in Log, Stash.", output };
  return { ok: false, state: back.length ? "failed" : error ? "unknown" : "failed", title: back.length ? "Careful: put back halfway" : "Not put back",
    hint: `${back.length ? `Back: ${few(back)}. ` : ""}Not back: ${few(left)}. ${backup.restoreCommand(root, req.sha, left)}`, output };
}
