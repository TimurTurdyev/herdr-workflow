// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Stash in the Git tab: the list, an entry's files, Apply, Pop, Drop, Restore, a new entry, and Abort of an apply.
// Apply goes by sha; drop takes only a number, found again right before it. What an apply changes (its paths) is worked
// out beforehand by merge-tree against the index tree, as git does it; the outcome and Abort go by the state of each of
// those paths before and after, never by the exit code.
import { exec, shared, setShared, readTextFile } from "herdr";
import * as ops from "./gitops.js";
import { inTheWayOf, somethingAt, onDeleted } from "./reset.js";
import { unsavedIn, unsavedPlace, stopWhy, hasLazygit, elsewhere } from "./git.js";
import { stamp } from "./history.js";

const { read, text, lines, short, joined } = ops;
export const TRASH = "/usr/bin/trash";
const LOCALE = ["LC_ALL=en_US.UTF-8"];
const SHOWN = 10;
const few = (list, n = 12) => list.length > n ? `${list.slice(0, n).join(", ")} and ${list.length - n} more` : list.join(", ");
const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
export const backCommand = (e) => `git stash store -m ${quote(e.gs)} ${e.sha}`;
const readL = (root, args) => exec("/usr/bin/env", [...LOCALE, "git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], { cwd: root });

// ---- The list

// git's own prefix of a stash message: "On <branch>: " or "WIP on <branch>: ".
const PREFIX = /^(?:WIP on|On) ([^:]*): /;
const FIELDS = ["%H", "%P", "%ct", "%gs", "%s", "%B"];

// The reflog of refs/stash, one process: its text is the signature. A sha can be in it twice (git stash store of the
// same commit), so an entry is its sha and which of the same sha it is from the top.
export function parseStashes(out) {
  const f = out.split("\0"), list = [], seen = new Map();
  for (let i = 0; i + FIELDS.length <= f.length; i += FIELDS.length) {
    const [sha, parents, ct, gs, subject, body] = f.slice(i, i + FIELDS.length);
    if (!/^[0-9a-f]{7,}$/.test(sha)) continue;
    const nth = seen.get(sha) ?? 0, p = parents.split(" ").filter(Boolean);
    seen.set(sha, nth + 1);
    list.push({ n: list.length, sha, nth, key: `${sha}:${nth}`, gs, name: gs.replace(PREFIX, "") || gs, branch: PREFIX.exec(subject)?.[1] ?? null,
      time: Number(ct) * 1000, base: p[0] ?? null, index: p[1] ?? null, untracked: p[2] ?? null, message: body.replace(/\s+$/, "") });
  }
  return list;
}

export async function readStashes(root) {
  const r = await readL(root, ["log", "-g", "-z", "--no-show-signature", `--format=${FIELDS.join("%x00")}`, "refs/stash", "--"]);
  if (r.code !== 0) {
    if (/bad revision|unknown revision|ambiguous argument/.test(r.stderr)) return { sig: "", list: [] };
    throw new Error(r.stderr.trim() || "git log -g refs/stash failed");
  }
  return { sig: r.stdout, list: parseStashes(r.stdout) };
}

// The commits the entries were made on: short sha and subject, read when the list changes.
export async function readBases(root, list) {
  const shas = [...new Set(list.map((e) => e.base).filter(Boolean))], out = new Map();
  if (!shas.length) return out;
  const r = await read(root, null, ["log", "--no-walk=unsorted", "-z", "--no-show-signature", "--format=%H%x00%s", ...shas, "--"]);
  const f = r.stdout.split("\0");
  for (let i = 0; i + 1 < f.length; i += 2) out.set(f[i].replace(/^\n/, ""), f[i + 1]);
  return out;
}

export const findEntry = (list, want) => list.find((e) => e.key === want.key && (!want.gs || e.gs === want.gs))
  ?? list.find((e) => e.sha === want.sha && (!want.gs || e.gs === want.gs)) ?? null;

export const branchText = (e) => e.branch === "(no branch)" ? "detached HEAD" : e.branch ?? "unknown branch";

// ---- An entry's files: the tracked changes against its base, and the untracked files it keeps (its third parent)

async function treeFiles(root, revs, untracked) {
  const tree = (how) => read(root, null, ["diff-tree", "-r", "-z", "--no-renames", how, ...revs]);
  const names = await tree("--name-status");
  if (names.code !== 0) throw new Error(names.stderr.trim());
  const stats = await tree("--numstat");
  const numbers = {};
  for (const entry of stats.stdout.split("\0")) {
    const [a, d, ...path] = entry.split("\t");
    if (path.length) numbers[path.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  const parts = names.stdout.split("\0").filter(Boolean), files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i][0], path = parts[i + 1];
    files.push({ path, key: untracked ? `untracked/${path}` : path, untracked, status: s === "A" || s === "D" ? s : "M", ...(numbers[path] ?? { add: 0, del: 0 }) });
  }
  return files;
}

export async function readStashEntry(root, e) {
  const tracked = e.base ? await treeFiles(root, [e.base, e.sha], false) : [];
  const loose = e.untracked ? await treeFiles(root, ["--root", "--no-commit-id", e.untracked], true) : [];
  return { files: [...tracked, ...loose] };
}

// ---- Why not now: the bar under the tree, the menu, the Stash button and the scenarios ask this
// action: apply | pop | drop | restore | create; ctx: {snap, busy, updating, on}
export function stashWhy(action, entry, { snap = null, busy = false, updating = false, on = null } = {}) {
  if (on) return "This place is on another machine: the Git tab writes only on this computer";
  if (!snap) return "Loading...";
  if (busy) return "Another git write is running in this repository: wait for it to finish";
  const files = action === "apply" || action === "pop" || action === "create";
  if (files && updating) return "Update all is running in this space: wait for it to finish";
  if (action !== "create" && action !== "restore" && !entry) return "Pick a stash entry first";
  if (snap.stop) return stopWhy(snap.stop);
  if (!files) return null;
  if (snap.rows.some((r) => r.kind === "conflict")) return "There are unmerged files here: resolve them in the Commit view, or Abort the apply there, first";
  if (action === "create") {
    if (!snap.head) return "The repository has no commits yet";
    if (!snap.rows.some((r) => r.kind !== "repo")) return "Nothing to stash";
  }
  return null;
}

// ---- The state of paths: what Apply compares before and after, and what Abort puts back

// Each path on disk: "F" a file, "X" an executable one (both then get their blob as git would store it, filters applied),
// "L <blob of the link's text>", "D" a folder, "O" something else, "N" nothing; for a path that isn't there, its
// folders that aren't there either ("M").
const DISK = `for p; do
  if [ -L "$p" ]; then printf 'L %s\\t%s\\0' "$(printf %s "$(readlink -- "$p")" | git hash-object --stdin)" "$p"
  elif [ -d "$p" ]; then printf 'D\\t%s\\0' "$p"
  elif [ -f "$p" ]; then if [ -x "$p" ]; then printf 'X\\t%s\\0' "$p"; else printf 'F\\t%s\\0' "$p"; fi
  elif [ -e "$p" ]; then printf 'O\\t%s\\0' "$p"
  else
    printf 'N\\t%s\\0' "$p"
    pre=; rest=$p
    while :; do
      case $rest in */*) ;; *) break ;; esac
      pre=\${pre:+$pre/}\${rest%%/*}; rest=\${rest#*/}
      [ -e "$pre" ] || [ -L "$pre" ] || printf 'M\\t%s\\0' "$pre"
    done
  fi
done`;
// The files of a batch in one git: names C-quoted, as --stdin-paths reads them, so any byte in them gets through.
const HASH = `for p; do printf '%s\\n' "$p"; done | git hash-object --stdin-paths`;
// One by one, when a file of the batch went meanwhile: its hash empty.
const HASH_EACH = `for p; do printf '%s\\0' "$(git hash-object --path="$p" -- "$p" 2>/dev/null)"; done`;
const cquote = (s) => `"${s.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;

// {states: {path: "<index entries>|<disk>"}, missing: folders not there}. The index entries are git's own
// "mode blob stage", so an unmerged path shows its stages.
export async function pathStates(root, paths) {
  const index = new Map(), disk = new Map(), missing = new Set();
  for (let i = 0; i < paths.length; i += 300) {
    const batch = paths.slice(i, i + 300);
    const ls = await read(root, null, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...batch]);
    if (ls.code !== 0) throw new Error(ls.stderr.trim() || "git ls-files failed");
    for (const e of ls.stdout.split("\0")) {
      const t = e.indexOf("\t");
      if (t < 0) continue;
      const p = e.slice(t + 1);
      if (!index.has(p)) index.set(p, []);
      index.get(p).push(e.slice(0, t));
    }
    const d = await exec("sh", ["-c", DISK, "disk", ...batch], { cwd: root, timeout: 120000 });
    if (d.code !== 0) throw new Error(d.stderr.trim() || "reading the files failed");
    const files = [];
    for (const e of d.stdout.split("\0")) {
      const t = e.indexOf("\t");
      if (t < 0) continue;
      const kind = e.slice(0, t), p = e.slice(t + 1);
      if (kind === "M") missing.add(p);
      else { disk.set(p, kind); if (kind === "F" || kind === "X") files.push(p); }
    }
    if (!files.length) continue;
    const h = await exec("sh", ["-c", HASH, "hash", ...files.map(cquote)], { cwd: root, timeout: 120000 });
    let oids = h.stdout.split("\n").filter(Boolean);
    if (h.code !== 0 || oids.length !== files.length) {
      const each = await exec("sh", ["-c", HASH_EACH, "hash", ...files], { cwd: root, timeout: 120000 });
      if (each.code !== 0) throw new Error(each.stderr.trim() || "reading the files failed");
      oids = each.stdout.split("\0");
    }
    files.forEach((p, k) => disk.set(p, `${disk.get(p)} ${oids[k] ?? ""}`));
  }
  const states = {};
  for (const p of paths) states[p] = `${(index.get(p) ?? []).sort().join(",")}|${disk.get(p) ?? "?"}`;
  return { states, missing: [...missing] };
}
export const unresolvedIn = (state) => state.split("|")[0].split(",").some((x) => x && !x.endsWith(" 0"));
export const diskOf = (state) => state.split("|")[1];

// "mode type blob" of these paths in a tree.
export async function inTree(root, tree, paths) {
  const out = new Map();
  for (let i = 0; i < paths.length; i += 300) {
    const r = await read(root, null, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", tree, "--", ...paths.slice(i, i + 300)]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "git ls-tree failed");
    for (const e of r.stdout.split("\0")) {
      const t = e.indexOf("\t");
      if (t >= 0) { const [mode, type, oid] = e.slice(0, t).split(" "); out.set(e.slice(t + 1), { mode, type, oid }); }
    }
  }
  return out;
}

// Only the files git makes there go; anything else keeps the folder.
const CLEAN = 'for f in index index.lock; do [ -e "$1/$f" ] && rm -- "$1/$f"; done; rmdir -- "$1"';

// git over an index of its own in a new temp folder, removed after: the real index isn't locked or written.
// from: the index file to start from, or null for an empty one; via(env, args): another way to run git (a write's).
export async function scratch(root, from, work, via = null) {
  const t = await exec("/usr/bin/mktemp", ["-d", "-t", "herdr-stash"]);
  const dir = t.code === 0 ? t.stdout.trim() : "";
  if (!/\/herdr-stash\.[A-Za-z0-9]+$/.test(dir)) throw new Error(`no temp folder: ${(t.stderr || t.stdout).trim()}`);
  try {
    const index = `${dir}/index`;
    if (from) {
      // -p keeps its time: git checks by content only the entries not older than the index (racy git).
      const c = await exec("/bin/cp", ["-p", "--", from, index]);
      if (c.code !== 0) throw new Error(c.stderr.trim() || "the index can't be copied");
    }
    const own = ["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.untrackedCache=false"];
    return await work(via ? (args) => via([`GIT_INDEX_FILE=${index}`], [...own, ...args])
      : (args) => exec("/usr/bin/env", [`GIT_INDEX_FILE=${index}`, "git", "--no-optional-locks", ...own, ...args], { cwd: root, timeout: 120000 }));
  } finally { await exec("sh", ["-c", CLEAN, "tidy", dir]).catch(() => null); }
}

// Of these [path, "<mode> <blob>"], the ones whose file isn't that as git sees it: an index of just those entries,
// refreshed against the disk, so filters, line endings and the exec bit count as git counts them.
export async function notAsWritten(root, files) {
  if (!files.length) return new Set();
  return scratch(root, null, async (git) => {
    for (let i = 0; i < files.length; i += 300) {
      const r = await git(["update-index", "--add", ...files.slice(i, i + 300).flatMap(([p, w]) => ["--cacheinfo", `${w.replace(" ", ",")},${p}`])]);
      if (r.code !== 0) throw new Error(r.stderr.trim() || "git update-index failed");
    }
    await git(["update-index", "-q", "--refresh"]);
    const d = await git(["diff-files", "-z", "--name-only"]);
    if (d.code !== 0) throw new Error(d.stderr.trim() || "git diff-files failed");
    return new Set(d.stdout.split("\0").filter(Boolean));
  });
}

// Paths at a time, as each of them takes the paths as arguments.
async function batched(root, args, paths) {
  let out = "";
  for (let i = 0; i < paths.length; i += 300) {
    const r = await read(root, null, [...args, ...paths.slice(i, i + 300)]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `git ${args.find((a) => !a.startsWith("-"))} failed`);
    out += r.stdout;
  }
  return out;
}

// ---- What an apply would do

// merge-tree as stash apply merges: the entry into the index tree, from its base. Without user merge drivers and
// attributes (nothing of the user's runs for a forecast); the outcome is read from the files anyway.
async function predict(root, indexTree, e) {
  const drivers = lines((await read(root, null, ["config", "--get-regexp", "^merge\\..*\\.driver$"])).stdout).map((l) => l.split(" ")[0]);
  const empty = text(await read(root, null, ["hash-object", "-t", "tree", "/dev/null"]));
  const r = await exec("/usr/bin/env", ["GIT_ATTR_NOSYSTEM=1", ...LOCALE, "git", "--no-optional-locks", ...drivers.flatMap((d) => ["-c", `${d}=false`]),
    "-c", "merge.default=text", "-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`, "merge-tree", "--write-tree", "-z", `--merge-base=${e.base}`, indexTree, e.sha], { cwd: root });
  if (r.code !== 0 && r.code !== 1) return { error: r.stderr.trim().split("\n").pop() || `exit ${r.code}` };
  const parts = r.stdout.split("\0"), conflicts = {};
  for (let i = 1; i < parts.length && parts[i]; i++) {
    const t = parts[i].indexOf("\t");
    if (t < 0) break;
    const p = parts[i].slice(t + 1);
    conflicts[p] = [...(conflicts[p] ?? []), parts[i].slice(0, t)].sort();
  }
  for (const p of Object.keys(conflicts)) conflicts[p] = conflicts[p].join(",");
  return { tree: parts[0], conflicts };
}

// Everything the confirmation shows and the run checks again: {ok: true, plan}, {ok: true, already: true, entry} or
// {ok: false, why, list?}. snap: a fresh snapshot.
async function inspect(snap, want) {
  const root = snap.root, no = (why, list) => ({ ok: false, why, list });
  if (snap.stop) return no(`a ${snap.stop} is in progress`);
  const unmerged = snap.rows.filter((r) => r.kind === "conflict").map((r) => r.path);
  if (unmerged.length) return no("there are unmerged files here: resolve them in the Commit view first", unmerged);
  const e = findEntry((await readStashes(root)).list, want);
  if (!e) return no(`"${want.name}" (${short(want.sha)}) isn't in the stash list any more: it was dropped somewhere else`);
  if (!e.base) return no(`${short(e.sha)} isn't a stash commit git can apply`);
  // write-tree takes the index lock and writes the index: on a copy, so a git add running here isn't refused.
  const w = await scratch(root, `${snap.gitDir}/index`, (git) => git(["write-tree"])).catch((err) => ({ code: 1, stdout: "", stderr: String(err?.message ?? err) }));
  if (w.code !== 0) return no(`the index can't be read as a tree: ${w.stderr.trim()}`);
  const indexTree = w.stdout.trim();
  const m = await predict(root, indexTree, e);
  if (m.error) return no(`what it would change can't be worked out: ${m.error}`);
  const d = await read(root, null, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", indexTree, m.tree]);
  if (d.code !== 0) return no(`what it would change can't be worked out: ${d.stderr.trim()}`);
  const tracked = [...new Set([...d.stdout.split("\0").filter(Boolean), ...Object.keys(m.conflicts)])].sort();
  const keep = new Map();
  if (e.untracked) {
    const all = await read(root, null, ["ls-tree", "-r", "-z", "--full-tree", e.untracked]);
    for (const x of all.stdout.split("\0")) { const t = x.indexOf("\t"); if (t >= 0) { const [mode, type, oid] = x.slice(0, t).split(" "); keep.set(x.slice(t + 1), { mode, type, oid }); } }
  }
  const loose = [...keep.keys()].sort(), all = [...new Set([...tracked, ...loose])].sort();
  if (!all.length) return { ok: true, already: true, entry: e };

  const unsaved = unsavedIn(root).filter((u) => all.includes(u.file));
  if (unsaved.length) return no(`there are unsaved edits in the ${unsavedPlace(unsaved)} in files it changes: save or close them first`, unsaved.map((u) => u.file));
  const set = new Set(all), dirty = snap.rows.filter((r) => !r.untracked && ops.pathsOf(r).some((p) => set.has(p))).map((r) => r.orig ? `${r.orig} -> ${r.path}` : r.path);
  if (dirty.length) return no("files it changes have uncommitted changes, in the index or on disk: commit or stash them first", dirty);
  const [idx, mine, base, res] = [await inTree(root, indexTree, tracked), await inTree(root, e.sha, all), await inTree(root, e.base, tracked), await inTree(root, m.tree, tracked)];
  const puts = tracked.filter((p) => res.has(p) || m.conflicts[p]);
  const way = await inTheWayOf(root, puts);
  if (way.length) return no("untracked or ignored files are where it puts files: move them away first", way);
  const taken = await somethingAt(root, loose);
  if (taken.length) return no("something is already on disk where it puts back its untracked files: move it away first", taken);
  const renamed = puts.filter((p) => !idx.has(p) && !mine.has(p) && !base.has(p));
  if (renamed.length) return no(`a conflict here would move a file to a new name, and Abort couldn't take that back: apply it in ${hasLazygit() ? "lazygit or a terminal" : "a terminal"}`, renamed);
  const links = tracked.filter((p) => [idx, mine, base, res].some((t) => t.get(p)?.mode === "160000"));
  if (links.length) return no("it changes a submodule: apply it in a terminal", links);
  const hide = (await batched(root, ["--literal-pathspecs", "ls-files", "-v", "-z", "--"], all)).split("\0").filter((x) => /^([a-z]|S) /.test(x)).map((x) => x.slice(2));
  if (hide.length) return no("git is told to ignore changes to files it changes (assume-unchanged or skip-worktree): git would refuse, and the Commit view doesn't show those files", hide);
  const both = loose.filter((p) => mine.has(p));
  if (both.length) return no("these paths are both in its tracked changes and in its untracked files: git wouldn't apply it whole", both);
  if ((await exec("sh", ["-c", '[ -x "$1" ]', "ready", TRASH]).catch(() => null))?.code !== 0) return no(`there is no ${TRASH} on this Mac (it comes with macOS 15): Abort needs it to take back new files`);

  const own = new Set(), a = (await batched(root, ["--literal-pathspecs", "check-attr", "-z", "merge", "filter", "--"], all)).split("\0");
  for (let i = 0; i + 2 < a.length; i += 3) if (a[i + 2] !== "unspecified") own.add(a[i]);
  // What the entry leaves at each path git merges cleanly: "<mode> <blob>", "none", or "dir" when it removes a file
  // for files under it.
  const under = new Set(), blob = (x) => `${x.mode} ${x.oid}`, writes = {};
  for (const q of [...res.keys(), ...keep.keys()]) for (let k = q.indexOf("/"); k > 0; k = q.indexOf("/", k + 1)) under.add(q.slice(0, k));
  for (const p of tracked) if (!m.conflicts[p]) writes[p] = res.has(p) ? blob(res.get(p)) : under.has(p) ? "dir" : "none";
  for (const p of loose) writes[p] = blob(keep.get(p));
  const subject = text(await read(root, null, ["log", "-1", "--no-show-signature", "--format=%s", e.base, "--"]));
  return { ok: true, plan: {
    root, common: snap.common, gitDir: snap.gitDir, branch: snap.branch, head: snap.head, stop: null,
    entry: { sha: e.sha, key: e.key, gs: e.gs, name: e.name, branch: e.branch, time: e.time, base: e.base, subject, untracked: e.untracked },
    indexTree, tree: m.tree, conflicts: m.conflicts, tracked, loose, all, writes, own: [...own],
    others: snap.rows.filter((r) => !ops.pathsOf(r).some((p) => set.has(p))).length,
  } };
}

// {ok, plan, warnings} | {ok: true, already, entry} | {ok: false, why, list}. snap: the tab's, with key.
export async function prepareApply(snap, want) {
  const now = await ops.snapshot(snap.root, null);
  const r = await inspect(now, want);
  if (!r.ok || r.already) return r;
  r.plan.key = snap.key;
  return { ...r, warnings: (await ops.warnings(snap.root)).filter((w) => w.agents) };
}

export function describeApply(p, repoName, pop) {
  const e = p.entry, n = p.all.length, u = p.loose.length, conflicts = Object.keys(p.conflicts);
  const out = [
    `"${e.name}" from ${branchText(e)}, made ${stamp(e.time)} on ${short(e.base)}  ${e.subject}.`,
    `Into ${p.branch ?? `detached HEAD (${short(p.head)})`}: ${n} file(s) change${u ? `, ${u} of them untracked files it puts back` : ""}.`,
    p.others ? `Your other uncommitted changes stay as they are: ${p.others} file(s).` : "No other uncommitted changes.",
  ];
  if (conflicts.length) out.push({ bad: true, text: `Apply stops on these conflicts: ${few(conflicts)}. Then Abort puts these files back, or resolve them in the Commit view.` });
  if (pop) out.push(conflicts.length ? "Pop keeps the entry when it stops on a conflict." : "Then the entry is dropped; its sha is in the result.");
  const loose = new Set(p.loose);
  return {
    title: `${repoName}: ${pop ? "pop" : "apply"} the stash "${e.name}"`, ok: pop ? "Pop" : "Apply", danger: conflicts.length > 0, lines: out,
    listTitle: "Files it changes:", list: p.all.slice(0, SHOWN).map((f) => ({ text: `${loose.has(f) ? "untracked  " : ""}${f}` })), more: Math.max(0, n - SHOWN),
  };
}

// ---- Apply and Pop

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// What the apply did to each of its paths, by their state before and after: {changed, meanwhile, unresolved, stuck}.
// A path counts as the apply's if it is unmerged now (it was clean before), or is what the entry leaves there (unlike:
// the files that aren't, as git sees them; paths with their own merge driver or filter: any change). Whatever else
// changed meanwhile is named and never taken back.
function judge(p, before, after, unlike, rowsBefore, rowsAfter) {
  const changed = [], meanwhile = [], unresolved = [], own = new Set(p.own), set = new Set(p.all);
  for (const path of p.all) {
    const b = before[path], a = after[path];
    if (a === b) continue;
    const open = unresolvedIn(a), w = p.writes[path], disk = diskOf(a);
    const ok = open || own.has(path) || (w === "none" ? disk === "N" : w === "dir" ? disk === "D" : Boolean(w) && !unlike.has(path));
    (ok ? changed : meanwhile).push(path);
    if (open) unresolved.push(path);
  }
  const key = (r) => `${r.xy} ${r.key}`, was = new Set(rowsBefore.map(key)), now = new Set(rowsAfter.map(key));
  const outside = (r) => !ops.pathsOf(r).some((x) => set.has(x));
  const moved = [...rowsAfter.filter((r) => outside(r) && !was.has(key(r))), ...rowsBefore.filter((r) => outside(r) && !now.has(key(r)))];
  for (const r of moved) if (!meanwhile.includes(r.path)) meanwhile.push(r.path);
  const stuck = rowsAfter.filter((r) => r.kind === "conflict" && !changed.includes(r.path)).map((r) => r.path);
  return { changed, meanwhile, unresolved, stuck };
}

// req: {plan, key, anyway (agents warned and confirmed), pop}
export async function apply(req, lock) {
  const p = req.plan, root = p.root, e = p.entry, verb = req.pop ? "popped" : "applied";
  const path = await ops.loginPath();
  // The last look, under the lock: the list, HEAD, the index tree and the paths are what was shown.
  const now = await ops.snapshot(root, null).catch((err) => ({ error: String(err?.message ?? err) }));
  if (now.error) return { ok: false, moved: true, output: `Not ${verb}: the repository can't be read (${now.error}).` };
  const c = ops.changes(p, now);
  if (c) return { ok: false, moved: true, output: `Not ${verb}: the repository changed since you looked (${c}).` };
  const again = await inspect(now, e);
  if (!again.ok) return { ok: false, output: `Not ${verb}: ${again.why}${again.list?.length ? `: ${few(again.list)}` : ""}.` };
  if (again.already) return { ok: false, output: `Not ${verb}: its changes are already in your files now.` };
  const q = again.plan, off = [];
  if (q.indexTree !== p.indexTree) off.push("the index changed");
  if (q.tree !== p.tree || !sameList(q.all, p.all) || JSON.stringify(q.conflicts) !== JSON.stringify(p.conflicts)) off.push("what it changes is different now");
  if (!req.anyway) {
    const agents = await ops.agentsIn(root);
    if (agents.length) off.push(`an agent started working here: ${agents.map((a) => a.tab).join(", ")}`);
  }
  if (off.length) return { ok: false, moved: true, output: `Not ${verb}: ${off.join("; ")}. Look again.` };

  // The paths as git starts, then the mark: a cut-off apply still leaves what an Abort or the conflicts screen needs.
  const before = await pathStates(root, p.all), rowsBefore = now.rows;
  const mark = { kind: "apply", at: Date.now(), root, gitDir: p.gitDir, head: p.head, branch: p.branch, what: e.sha,
    data: { gs: e.gs, name: e.name, paths: p.all, loose: p.loose, before: before.states, after: null, changed: null, dirs: before.missing } };
  ops.writeMark(p.gitDir, mark);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["stash", "apply", e.sha], lock, undefined, LOCALE); }
  catch (err) { error = String(err?.message ?? err); }
  const output = r ? joined(r) : "";
  const after = await pathStates(root, p.all).catch(() => null), status = await ops.readStatus(root, null).catch(() => null);
  const files = after ? p.all.filter((x) => after.states[x] !== before.states[x] && !unresolvedIn(after.states[x]) && / /.test(p.writes[x] ?? "")) : [];
  const unlike = after ? await notAsWritten(root, files.map((x) => [x, p.writes[x]])).catch(() => null) : null;
  if (error || !after || !status || !unlike) {
    const visible = after ? p.all.filter((x) => after.states[x] !== before.states[x]) : null;
    return { ok: false, state: "unknown", output: `Whether it applied is unknown: ${error ? `the command was cut off (${error})` : "the files can't be read"}. ${visible ? visible.length ? `Changed now: ${few(visible)}.` : "Nothing of it is in the files now." : ""} The entry stays; finish in ${elsewhere()}.\n${output}`.trim() };
  }
  const j = judge(p, before.states, after.states, unlike, rowsBefore, status.rows);
  const meanwhile = j.meanwhile.length ? `\nChanged meanwhile, not by the apply: ${few(j.meanwhile)}. Not taken back.` : "";
  const entry = { sha: e.sha, gs: e.gs, name: e.name };
  const keepMark = (blocked) => ops.writeMark(p.gitDir, { ...mark, data: { ...mark.data, after: after.states, changed: j.changed, blocked } });
  const blocked = j.stuck.length ? `Unmerged files the apply didn't make (${few(j.stuck)}): Abort isn't offered, resolve them in the Commit view.` : null;
  if (j.unresolved.length) {
    keepMark(blocked);
    return { ok: false, state: "warning", title: `Applied with conflicts in: ${few(j.unresolved, 6)}`, stash: entry, abort: !blocked,
      hint: `${req.pop ? "The entry stays (Pop drops it only after a clean apply). " : "The entry stays. "}${blocked ?? "Abort puts the files it changed back as they were; or resolve the conflicts in the Commit view."}`,
      output: `${output}${meanwhile}`.trim() };
  }
  if (!j.changed.length) {
    ops.writeMark(p.gitDir, null);
    if (j.stuck.length) return { ok: false, state: "failed", title: `Careful: not applied, and unmerged files showed up: "${e.name}"`,
      hint: `Unmerged files the apply didn't make: ${few(j.stuck)}. Resolve them in the Commit view; the entry stays.`, output: `${output}${meanwhile}`.trim() };
    return { ok: false, state: "failed", title: `Not applied, nothing changed: "${e.name}"`, output: `${output || `git stash apply ended with exit ${r.code}`}${meanwhile}`.trim() };
  }
  if (r.code !== 0 || j.changed.length < p.all.length) {
    keepMark(blocked);
    return { ok: false, state: "failed", title: "Careful: applied halfway", stash: entry, abort: !blocked,
      hint: `These files changed: ${few(j.changed)}. ${blocked ?? "Abort puts them back as they were; the entry stays."}`, output: `${output}${meanwhile}`.trim() };
  }
  ops.writeMark(p.gitDir, null);
  // A clean apply: git's own output (the status it prints, "Already up to date.") says nothing the title doesn't.
  if (!req.pop) return { ok: true, state: meanwhile ? "warning" : "ok", title: `Applied "${e.name}": ${p.all.length} file(s)`, stash: entry, hint: "The entry stays in the list.", output: meanwhile.trim() };
  const d = await dropOne(root, path, lock, { ...entry, key: e.key }), out = [output, d.output].filter(Boolean).join("\n") + meanwhile;
  rememberDropped(p.common, tookOut(d));
  if (d.ok) return { ...d, state: meanwhile || d.state === "warning" ? "warning" : "ok", title: `Popped "${e.name}": ${p.all.length} file(s), the entry dropped (${short(e.sha)})`, output: meanwhile.trim() };
  if (d.state === "unknown") return { ...d, ok: false, title: `Applied "${e.name}": ${p.all.length} file(s); whether the entry was dropped is unknown`,
    hint: `${d.title}. ${d.hint ?? ""}`.trim(), output: out };
  return { ...d, ok: false, state: "warning", title: `Applied "${e.name}", but the drop went wrong: ${d.title}`, output: out };
}

// ---- Drop and Restore

const count = (list, sha) => list.filter((x) => x.sha === sha).length;

// The entry's number found right before the drop; the outcome is the list after it and the sha git names. Between the
// two another stash or drop may shift the numbers (nothing holds them): then whatever went is named with its way back.
async function dropOne(root, path, lock, want) {
  let before;
  try { before = (await readStashes(root)).list; }
  catch (err) { return { ok: false, state: "unknown", title: `The stash list can't be read (${String(err?.message ?? err)})`, hint: `Nothing was dropped yet; if "${want.name}" is still in the list, drop it there.` }; }
  const hit = findEntry(before, want);
  if (!hit) return { ok: false, title: `Not dropped: "${want.name}"`, output: `"${want.name}" (${short(want.sha)}) isn't in the stash list any more.` };
  const backOf = (x) => ({ sha: x.sha, gs: x.gs, name: x.name, was: count(before, x.sha) }), mine = backOf(hit);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["stash", "drop", `stash@{${hit.n}}`], lock, undefined, LOCALE); }
  catch (err) { error = String(err?.message ?? err); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const after = await readStashes(root).catch(() => null);
  if (!after) return { ok: false, state: "unknown", title: `Drop of "${hit.name}": outcome unknown`, restore: mine,
    hint: `The stash list can't be read now. If it went: Restore, or ${backCommand(mine)}`, output };
  const gone = [];
  for (const x of before) if (count(after.list, x.sha) < count(before, x.sha) && !gone.some((y) => y.sha === x.sha)) gone.push(x.sha === hit.sha ? hit : x);
  const said = r ? /Dropped .*\(([0-9a-f]{40,64})\)/.exec(`${r.stdout}\n${r.stderr}`)?.[1] : null;
  // A stash made between the look and the drop took the number: git names it, the list before doesn't have it.
  const newer = said && !gone.some((x) => x.sha === said) ? await madeMeanwhile(root, said, after.list) : null;
  const ours = newer ? null : gone.find((x) => x.sha === said) ?? (gone.length === 1 && gone[0] === hit ? hit : null);
  const others = gone.filter((x) => x !== ours), named = (list) => list.map((x) => `"${x.name}" ${short(x.sha)}: ${backCommand(backOf(x))}`).join("; ");
  const also = others.length ? `; also gone from the list meanwhile: ${named(others)}` : "";
  const left = count(after.list, hit.sha) >= count(before, hit.sha) ? `"${hit.name}" is still in the list.` : "";
  if (newer) return { ok: false, state: error ? "unknown" : "failed", title: `Careful: a newer entry was dropped: "${newer.name}" ${short(newer.sha)}`, restore: newer,
    hint: ["A stash was made right before the drop and took its number.", left, `Restore brings "${newer.name}" back, or ${backCommand(newer)}${also}`].filter(Boolean).join(" "), output };
  if (!gone.length) return { ok: false, state: error ? "unknown" : "failed", title: `Not dropped: "${hit.name}"`,
    hint: error ? `The command was cut off; "${hit.name}" is still in the list. If it goes later: ${backCommand(mine)}` : undefined, output: output || `git stash drop ended with exit ${r.code}` };
  if (ours === hit) {
    if (error) return { ok: false, state: "unknown", title: `The drop was cut off; "${hit.name}" ${short(hit.sha)} isn't in the list now`, restore: mine,
      hint: `To go back: Restore, or ${backCommand(mine)}${also}`, output };
    return { ok: true, state: also ? "warning" : "ok", title: `Dropped "${hit.name}" ${short(hit.sha)}`, restore: mine, hint: `To go back: Restore, or ${backCommand(mine)}${also}`, output };
  }
  if (ours) return { ok: false, state: error ? "unknown" : "failed", title: `Careful: another entry was dropped: "${ours.name}" ${short(ours.sha)}`, restore: backOf(ours),
    hint: ["The numbers moved right before the drop (a stash was made or dropped meanwhile).", left, `Restore brings "${ours.name}" back, or ${backCommand(backOf(ours))}${also}`].filter(Boolean).join(" "), output };
  // Which of them the command took isn't known: each with its way back, none restored by a click.
  return { ok: false, state: error ? "unknown" : "failed", title: `Careful: ${gone.length} entr${gone.length === 1 ? "y" : "ies"} went, which by this drop is unknown`,
    hint: [left, `Gone from the list: ${named(gone)}`].filter(Boolean).join(" "), gone: gone.map(backOf), output };
}

// The entry a drop took that wasn't in the list read before it: its message as its commit has it (git stash push makes
// both the same), and how many entries had its sha right before the drop.
async function madeMeanwhile(root, sha, after) {
  const r = await readL(root, ["log", "-1", "--no-show-signature", "--format=%s", sha, "--"]).catch(() => null);
  const gs = r?.code === 0 && r.stdout.trim() ? r.stdout.trim() : `On (unknown): ${short(sha)}`;
  return { sha, gs, name: gs.replace(PREFIX, "") || gs, was: count(after, sha) + 1 };
}

// req: {root, common, key (of the write), entry: {sha, gs, key, name}}
export async function drop(req, lock) {
  const path = await ops.loginPath();
  const now = await ops.snapshot(req.root, null).catch(() => null);
  if (now?.stop) return { ok: false, title: `Not dropped: "${req.entry.name}"`, output: `A ${now.stop} is in progress here.` };
  const r = await dropOne(req.root, path, lock, req.entry);
  rememberDropped(now?.common ?? req.common, tookOut(r));
  return r;
}

// ---- Dropped here: what Drop and Pop took out of the list, per repository (its common git dir), so the way back
// outlives the result of the write. One key: a key in shared is never removed.

const DROPPED = "workflowGit.dropped", KEEP = 20, DAYS = 30 * 86400000;
const sameEntry = (a, b) => a.sha === b.sha && a.gs === b.gs;
const tookOut = (r) => r.restore ? [r.restore] : r.gone ?? [];
export const droppedIn = (common) => (common ? shared(DROPPED)?.[common] : null) ?? [];

function writeDropped(common, list) {
  const all = { ...(shared(DROPPED) ?? {}) };
  if (list.length) all[common] = list; else delete all[common];
  setShared(DROPPED, all);
}

// entries: {sha, gs, name, was} as the way back of a drop has them.
export function rememberDropped(common, entries, at = Date.now()) {
  if (!common || !entries.length) return;
  const fresh = entries.map((e) => ({ sha: e.sha, gs: e.gs, name: e.name, was: e.was, at }));
  writeDropped(common, [...fresh, ...droppedIn(common).filter((x) => !fresh.some((y) => sameEntry(x, y)))].slice(0, KEEP));
}

// Which of these shas git no longer has, asked once a minute or when the shas change: one process for all.
const presence = new Map();
async function missingOf(root, common, shas) {
  const sig = shas.join(" "), was = presence.get(common);
  if (was && was.sig === sig && Date.now() - was.at < 60000) return was.missing;
  const r = await exec("sh", ["-c", `printf '%s\\n' "$@" | git cat-file --batch-check='%(objectname) %(objecttype)'`, "check", ...shas], { cwd: root, timeout: 15000 }).catch(() => null);
  // Cut off or failed: nothing known, nothing hidden.
  if (r?.code !== 0) return was?.missing ?? new Set();
  const missing = new Set(lines(r.stdout).map((l) => l.split(" ")).filter(([, type]) => type !== "commit").map(([sha]) => sha));
  presence.set(common, { sig, at: Date.now(), missing });
  return missing;
}

// The remembered entries to show, and the memory pruned: an entry goes when it is back in the list, git no longer
// has it, or it is older than 30 days. listAt: when the list was read; an entry remembered after that is kept, as the
// list may be from before its drop.
export async function droppedNow(root, common, list, listAt) {
  const mem = droppedIn(common);
  if (!mem.length) return [];
  const missing = await missingOf(root, common, [...new Set(mem.map((x) => x.sha))]), now = Date.now();
  const back = (x) => x.at < listAt && count(list, x.sha) >= x.was;
  const gone = mem.filter((x) => back(x) || missing.has(x.sha) || now - x.at > DAYS);
  if (gone.length) writeDropped(common, droppedIn(common).filter((x) => !gone.some((y) => sameEntry(x, y) && x.at === y.at)));
  return mem.filter((x) => !gone.includes(x) && count(list, x.sha) < x.was);
}

// The dropped entry back on top of the list, under its own message: while fewer entries have its sha than before the drop.
// req: {root, key, entry: {sha, gs, name, was}}
export async function restore(req, lock) {
  const path = await ops.loginPath(), e = req.entry;
  const before = (await readStashes(req.root)).list, mine = (l) => l.filter((x) => x.sha === e.sha && x.gs === e.gs).length;
  if (count(before, e.sha) >= e.was) return { ok: false, title: `Not restored: "${e.name}"`, output: "It is in the stash list already." };
  let r = null, error = null;
  try { r = await ops.gitw(path, req.root, ["stash", "store", "-m", e.gs, e.sha], lock, undefined, LOCALE); }
  catch (err) { error = String(err?.message ?? err); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const after = await readStashes(req.root).catch(() => null);
  if (!after) return { ok: false, state: "unknown", title: `Restore of "${e.name}": outcome unknown`, restore: e, hint: `The stash list can't be read now. If it isn't back: ${backCommand(e)}`, output };
  const back = mine(after.list) > mine(before);
  if (error) return { ok: false, state: "unknown", title: `The restore was cut off; "${e.name}" ${back ? "is" : "isn't"} in the list now`, restore: back ? undefined : e,
    hint: back ? "It is at the top of the Stash list." : `Restore again, or ${backCommand(e)}`, output };
  return back ? { ok: true, title: `Restored "${e.name}" ${short(e.sha)}`, hint: "It is at the top of the Stash list.", output }
    : { ok: false, title: `Not restored: "${e.name}"`, output: output || `git stash store ended with exit ${r.code}` };
}

// ---- A new entry from the current changes

// What makes git stash lose or refuse something, before anything changes: {why, list} or null.
async function createBlock(snap, untracked) {
  const root = snap.root, rows = snap.rows;
  if (snap.stop) return { why: `a ${snap.stop} is in progress` };
  const unmerged = rows.filter((r) => r.kind === "conflict").map((r) => r.path);
  if (unmerged.length) return { why: "there are unmerged files here: resolve them in the Commit view first", list: unmerged };
  const tracked = rows.filter((r) => !r.untracked), loose = rows.filter((r) => r.untracked && r.kind !== "repo");
  if (!tracked.length && !(untracked && loose.length)) return { why: loose.length ? "there are only untracked files: tick Include untracked files to stash them" : "there is nothing to stash" };
  const ita = rows.filter((r) => r.xy === ".A").map((r) => r.path);
  if (ita.length) return { why: `files are marked as new in the index without content (intent-to-add): the stash refuses them. "git rm --cached <file>" takes the mark back and keeps the file`, list: ita };
  const v = (await read(root, null, ["ls-files", "-v", "-z"])).stdout.split("\0");
  const assumed = v.filter((x) => /^[a-z] /.test(x)).map((x) => x.slice(2));
  if (assumed.length) return { why: "git is told to assume these tracked files unchanged: the stash would lose their edits without a word", list: assumed };
  const skipped = v.filter((x) => x.startsWith("S ")).map((x) => x.slice(2));
  if (skipped.length) {
    const st = await pathStates(root, skipped), edited = skipped.filter((x) => { const [idx, disk] = st.states[x].split("|"); return disk !== "N" && disk.split(" ")[1] !== idx.split(" ")[1]; });
    if (edited.length) return { why: "these files are marked skip-worktree and edited on disk: the stash would lose the edits", list: edited };
  }
  const kept = new Set(loose.map((r) => r.path)), removed = rows.filter((r) => r.xy[0] === "D" && kept.has(r.path)).map((r) => r.path);
  if (removed.length) return { why: "these files are removed from the index but kept on disk: commit that first, or the entry couldn't be applied later", list: removed };
  const back = await onDeleted(root, rows);
  if (back.length) return { why: "something is on disk where the stash would put deleted tracked files back: move it away first", list: back };
  const unsaved = unsavedIn(root);
  if (unsaved.length) return { why: `there are unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first`, list: unsaved.map((u) => u.file) };
  return null;
}

export async function prepareCreate(snap) {
  const now = await ops.snapshot(snap.root, null);
  const c = ops.changes(snap, now);
  if (c) return { ok: false, why: `the repository changed since you looked (${c}): look again` };
  const block = await createBlock(now, true);
  if (block) return { ok: false, ...block };
  return { ok: true, plan: { root: now.root, key: snap.key, common: now.common, gitDir: now.gitDir, branch: now.branch, head: now.head, stop: null, rows: now.rows },
    warnings: (await ops.warnings(snap.root)).filter((w) => w.agents) };
}

export function describeCreate(p, repoName) {
  const tracked = p.rows.filter((r) => !r.untracked), loose = p.rows.filter((r) => r.untracked && r.kind !== "repo"), repos = p.rows.filter((r) => r.kind === "repo");
  const out = [
    `All uncommitted changes of ${p.branch} go to the stash, not only the ticked ones: ${tracked.length} file(s).`,
    "Empty name: git names it \"WIP on <branch>: <last commit>\".",
  ];
  if (repos.length) out.push(`Repositories inside this one stay: ${few(repos.map((r) => r.path), 5)}.`);
  const files = (rows) => ({
    listTitle: rows.length ? "Files that go:" : null, more: Math.max(0, rows.length - SHOWN),
    list: rows.slice(0, SHOWN).map((r) => ({ text: r.untracked ? `untracked  ${r.path}` : `${r.xy}  ${r.orig ? `${r.orig} -> ${r.path}` : r.path}` })),
  });
  // With the tick on, the count and the list take the untracked files too.
  const all = [...tracked, ...loose], on = { ...files(all), lines: [`All uncommitted changes of ${p.branch} go to the stash, not only the ticked ones: ${all.length} file(s), ${loose.length} of them untracked.`, ...out.slice(1)] };
  return {
    title: `${repoName}: stash the changes of ${p.branch}`, ok: "Stash", lines: out, input: true, ...files(tracked),
    tick: loose.length ? { label: `Include untracked files (${loose.length})`, on: false, off: `${loose.length} untracked file(s) stay.`, with: on } : null,
  };
}

// req: plan + {name, untracked, anyway}
export async function create(req, lock) {
  const path = await ops.loginPath(), root = req.root;
  const now = await ops.snapshot(root, null).catch((err) => ({ error: String(err?.message ?? err) }));
  if (now.error) return { ok: false, moved: true, output: `Not stashed: the repository can't be read (${now.error}).` };
  const c = ops.changes(req, now);
  if (c) return { ok: false, moved: true, output: `Not stashed: the repository changed since you looked (${c}).` };
  if (!req.anyway) {
    const agents = await ops.agentsIn(root);
    if (agents.length) return { ok: false, moved: true, output: `Not stashed: an agent started working here: ${agents.map((a) => a.tab).join(", ")}. Look again.` };
  }
  const block = await createBlock(now, req.untracked);
  if (block) return { ok: false, output: `Not stashed: ${block.why}${block.list?.length ? `: ${few(block.list)}` : ""}.` };
  const before = (await readStashes(root)).list;
  const args = ["stash", "push", ...(req.name ? [`--message=${req.name}`] : []), ...(req.untracked ? ["--include-untracked"] : [])];
  let r = null, error = null;
  try { r = await ops.gitw(path, root, args, lock, undefined, LOCALE); }
  catch (err) { error = String(err?.message ?? err); }
  const output = r ? joined(r) : "";
  const after = await readStashes(root).catch(() => null), status = await ops.readStatus(root, null).catch(() => null);
  if (!after || !status) return { ok: false, state: "unknown", output: `Whether it was stashed is unknown (${error ?? "the repository can't be read"}).\n${output}`.trim() };
  const top = after.list[0], made = top && (after.list.length > before.length || top.sha !== before[0]?.sha) ? top : null;
  if (!made) return { ok: false, state: error ? "unknown" : "failed", title: "Nothing was stashed", output: output || error || "git stash push made no entry" };
  const key = (r) => `${r.xy} ${r.key}`, now2 = new Set(status.rows.map(key));
  const still = now.rows.filter((x) => (!x.untracked || (req.untracked && x.kind !== "repo")) && now2.has(key(x))).map((x) => x.path);
  if (still.length) return { ok: false, state: "warning", title: `Stashed as "${made.name}" ${short(made.sha)}, and still in the files`,
    hint: `The changes are in the stash and still in the files: ${few(still)}. Look at them before Apply or Pop.`, output };
  return { ok: true, title: `Stashed as "${made.name}" ${short(made.sha)}`, hint: "Apply or Pop it in Log, Stash.", output };
}

// ---- Abort of an apply made here

// The mark of an apply here that Abort can take back now, or null.
export function abortable(snap) {
  const m = snap ? ops.readMark(snap.gitDir) : null;
  return m?.kind === "apply" && m.data?.after && m.data.changed?.length && !m.data.blocked && m.head === snap.head && m.root === snap.root
    && !abortOff(snap)?.length ? m : null;
}

// Per worktree: what the mark's files were last compared at, which of them the apply no longer holds, which aren't read.
const looked = new Map(), intact = new Map(), unread = new Map();
export function abortOff(snap) {
  const m = snap ? ops.readMark(snap.gitDir) : null, i = snap ? intact.get(snap.gitDir) : null;
  return m && i?.at === m.at ? i.off : null;
}

// A mark goes when HEAD moved or nothing of its apply is left in the files. Not while a write runs here: the mark of an
// apply is saved before its command. Before the apply its paths had no status rows, so the files are compared again
// only when their rows change.
export async function pruneMark(snap, busy) {
  const m = ops.readMark(snap.gitDir);
  if (!m || busy) return m;
  if (m.head !== snap.head) { ops.writeMark(snap.gitDir, null); return null; }
  const set = new Set(m.data.paths), rowed = new Set(snap.rows.flatMap((r) => ops.pathsOf(r)));
  // What the apply left that git ignores has no status row: those few files are read each time instead.
  const quiet = m.data.after ? m.data.paths.filter((x) => !rowed.has(x) && m.data.after[x] !== m.data.before[x]) : [];
  const q = quiet.length ? await pathStates(m.root, quiet).catch(() => null) : null;
  const sig = `${m.at}\n${snap.rows.filter((r) => ops.pathsOf(r).some((x) => set.has(x))).map((r) => `${r.xy} ${r.key}`).join("\n")}\n${q ? quiet.map((x) => q.states[x]).join("\n") : ""}`
    + await textsOf(snap, m, set);
  if (looked.get(snap.gitDir) === sig) return m;
  const now = await pathStates(m.root, m.data.paths).catch(() => null);
  if (!now) return m;
  looked.set(snap.gitDir, sig);
  if (m.data.paths.every((x) => now.states[x] === m.data.before[x])) { ops.writeMark(snap.gitDir, null); return null; }
  if (m.data.after) intact.set(snap.gitDir, { at: m.at, off: (m.data.changed ?? []).filter((x) => now.states[x] !== m.data.after[x]) });
  return m;
}

// An unmerged file edited in place keeps its status row: up to 20 of them are read as files, which starts no process.
async function textsOf(snap, m, set) {
  if (!m.data.after || m.data.blocked) return "";
  const was = unread.get(snap.gitDir), skip = was?.at === m.at ? was.skip : new Set(), out = [];
  for (const r of snap.rows.filter((x) => x.kind === "conflict" && set.has(x.path) && !skip.has(x.path)).slice(0, 20)) {
    const t = await readTextFile(`${m.root}/${r.path}`).catch(() => null);
    if (typeof t !== "string" || t.length > 200000) skip.add(r.path);
    else out.push(`\0${r.path}\0${t}`);
  }
  unread.set(snap.gitDir, { at: m.at, skip });
  return out.join("");
}

// What Abort would do: the files the apply made go to the Trash (out of the index only, when there is no file), the
// rest back to HEAD.
export async function abortPlan(snap) {
  const m = abortable(snap);
  if (!m) return { ok: false, why: "there is no apply here to take back" };
  const head = await inTree(snap.root, "HEAD", m.data.changed), fresh = m.data.changed.filter((x) => !head.has(x));
  return { ok: true, plan: { root: m.root, key: snap.key, gitDir: m.gitDir, head: m.head, name: m.data.name, back: m.data.changed.filter((x) => head.has(x)),
    trash: fresh.filter((x) => diskOf(m.data.after[x]) !== "N"), unindex: fresh.filter((x) => diskOf(m.data.after[x]) === "N") } };
}

export function describeAbort(p, repoName) {
  const all = [...p.back.map((x) => ({ text: `HEAD   ${x}` })), ...p.trash.map((x) => ({ text: `Trash  ${x}` })), ...p.unindex.map((x) => ({ text: `Index  ${x}` }))];
  return {
    title: `${repoName}: abort the apply of "${p.name}"`, ok: "Abort",
    lines: [`The files the apply changed go back as they were before it: ${p.back.length} back to HEAD, ${p.trash.length} new one(s) to the Trash${p.unindex.length ? `, ${p.unindex.length} out of the index` : ""}.`,
      "Your other changes and anything changed meanwhile stay. The stash entry stays in the list."],
    listTitle: "Files:", list: all.slice(0, 200), more: Math.max(0, all.length - 200),
  };
}

// req: {root, key, gitDir}. Back to the state before the apply, for exactly the paths it changed, if they are still
// as it left them. The conflicts screen calls it too: everything abortable() checks is checked here again.
export async function abort(req, lock) {
  const path = await ops.loginPath();
  const m = ops.readMark(req.gitDir), root = m?.root;
  if (!m || m.kind !== "apply" || !m.data?.after || !m.data.changed?.length) return { ok: false, title: "Not aborted", output: "There is no apply here to take back." };
  const changed = m.data.changed, no = (why) => ({ ok: false, title: "Not aborted", abort: false, output: `${why}. The stash entry stays in the list; resolve the files in the Commit view.` });
  if (m.root !== req.root) return no(`the apply was made in ${m.root}, not in ${req.root}`);
  if (m.data.blocked) return { ok: false, title: "Not aborted", abort: false, output: m.data.blocked };
  const head = text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null;
  if (head !== m.head) return no(`HEAD moved since the apply (${short(m.head)} -> ${short(head)})`);
  const now = await pathStates(root, changed);
  const moved = changed.filter((x) => now.states[x] !== m.data.after[x]);
  if (moved.length) return no(`changed since the apply: ${few(moved)}`);
  const unsaved = unsavedIn(root).filter((u) => changed.includes(u.file));
  if (unsaved.length) return no(`unsaved edits in the ${unsavedPlace(unsaved)}: ${few(unsaved.map((u) => u.file))}. Save or close them`);
  if ((await exec("sh", ["-c", '[ -x "$1" ]', "ready", TRASH]).catch(() => null))?.code !== 0) return no(`there is no ${TRASH} on this Mac`);
  const inHead = await inTree(root, "HEAD", changed), fresh = changed.filter((x) => !inHead.has(x)), back = changed.filter((x) => inHead.has(x));
  const notes = [], trashed = [];
  let cut = null;
  try {
    // First what HEAD doesn't have: the file to the Trash one by one, then out of the index (--remove drops an entry
    // only when its file is gone, so one left on disk keeps its entry as it is); then the rest back to HEAD.
    if (fresh.length) {
      const gone = [];
      for (const x of fresh) {
        if (diskOf(now.states[x]) === "N") { gone.push(x); continue; }
        const t = await exec(TRASH, ["-s", `${root}/${x}`], { timeout: 60000 }).catch((err) => ({ code: 1, stderr: String(err?.message ?? err) }));
        if (t.code === 0) { gone.push(x); trashed.push(x); } else notes.push(`${x} not moved to the Trash: ${(t.stderr || t.stdout || "").trim()}`);
      }
      const r = gone.length ? await ops.gitw(path, root, ["--literal-pathspecs", "update-index", "--remove", "--", ...gone], lock) : null;
      if (r && r.code !== 0) notes.push(`git update-index: ${joined(r)}`);
    }
    // A folder where HEAD has a file (the apply put files under it): checkout would empty it, so only an empty one goes.
    const folders = back.filter((x) => diskOf(now.states[x]) === "D");
    const full = folders.length ? (await exec("sh", ["-c", 'for d; do rmdir -- "$d" 2>/dev/null; [ -d "$d" ] && printf "%s\\0" "$d"; done; exit 0', "rmdir", ...folders], { cwd: root })).stdout.split("\0").filter(Boolean) : [];
    for (const x of full) notes.push(`${x} is a folder with files in it now: not put back`);
    const put = back.filter((x) => !full.includes(x));
    if (put.length) {
      const r = await ops.gitw(path, root, ["--literal-pathspecs", "checkout", "HEAD", "--", ...put], lock);
      if (r.code !== 0) notes.push(`git checkout: ${joined(r)}`);
    }
    // Folders the apply made: only empty ones go, deepest first; a folder with someone's files in it stays.
    const dirs = [...(m.data.dirs ?? [])].sort((a, b) => b.split("/").length - a.split("/").length);
    if (dirs.length) await exec("sh", ["-c", 'for d; do rmdir -- "$d" 2>/dev/null; done; exit 0', "rmdir", ...dirs], { cwd: root }).catch(() => null);
  } catch (err) { cut = String(err?.message ?? err); }
  const end = await pathStates(root, changed).catch(() => null);
  const off = end ? changed.filter((x) => end.states[x] !== m.data.before[x]) : null;
  const output = [cut ? `The command was cut off: ${cut}` : "", ...notes].filter(Boolean).join("\n"), inTrash = trashed.length ? ` In the Trash: ${few(trashed)}.` : "";
  if (off && !off.length) ops.writeMark(req.gitDir, null);
  if (cut || !off) return { ok: false, state: "unknown", abort: false, title: cut ? "Careful: Abort was cut off" : "Careful: how Abort ended is unknown",
    hint: `${!off ? "The files can't be read now." : off.length ? `Not as before the apply now: ${few(off)}.` : "The files are as before the apply now."}${inTrash} Look at the files in the Commit view.`, output };
  if (!off.length) return { ok: true, title: `Aborted the apply of "${m.data.name}"`, hint: `${changed.length} file(s) are as before it${trashed.length ? `; ${trashed.length} new one(s) are in the Trash` : ""}. The entry stays in the list.`, output };
  return { ok: false, state: "failed", title: "Careful: aborted halfway", hint: `These files aren't as before the apply: ${few(off)}.${inTrash} Look at them in the Commit view; the entry stays in the list.`, output };
}
