// The conflicts screen of the Git tab: read without drawing; every write reads the state again under the lock.
import { exec } from "herdr";
import * as ops from "./gitops.js";
import * as backup from "./backup.js";
import * as stash from "./stash.js";
import { unsavedIn, unsavedPlace, SCREEN_STOPS, hasLazygit } from "./git.js";

const { read, text, lines, short, joined, SEP } = ops;
const LOCALE = ["LC_ALL=en_US.UTF-8"];
export const few = (list, n = 8) => list.length <= n ? list.join(", ") : `${list.slice(0, n).join(", ")} and ${list.length - n} more`;
const zero = (h) => !h || /^0+$/.test(h);
const conflictRows = (snap) => snap.rows.filter((r) => r.kind === "conflict");

export { SCREEN_STOPS };

// merge | cherry-pick | revert, "none" for unmerged files with no operation, or null when the screen isn't for this.
export function opKind(snap) {
  const s = snap?.stop;
  if (s === "merge" || s === "cherry-pick" || s === "revert") return s;
  if (s === "cherry-pick or revert") return { pick: "cherry-pick", revert: "revert" }[snap.op?.todo?.cmd] ?? null;
  if (!s && snap?.rows.some((r) => r.kind === "conflict")) return "none";
  return null;
}

// Which operation it is, for the snapshots kept while it goes on: a sequence keeps its id from commit to commit.
export function opId(snap) {
  const kind = opKind(snap), o = snap?.op ?? {};
  if (!kind || kind === "none") return kind;
  if (kind === "merge") return `merge ${(o.merge ?? []).join(",")} ${snap.head}`;
  return o.seqHead ? `${kind} ${o.seqHead}` : `${kind} ${kind === "cherry-pick" ? o.pick : o.revert} ${snap.head}`;
}

// What the operation stands on: a change of it is "the state changed" for every write of the screen.
export function opSig(snap) {
  const o = snap.op ?? {};
  return JSON.stringify([snap.stop, o.merge ?? [], o.pick ?? null, o.revert ?? null, o.todo?.count ?? 0, o.todo?.sha ?? null, snap.head, snap.branch, o.seq ?? null]);
}

// Why nothing can go on with the sequence: what it would do next isn't known.
export const seqWhy = (snap) => snap.op?.seq === "unread" ? "the files of the sequence in .git/sequencer (todo, opts, abort-safety) can't be read: what git would do next isn't known. Look at them in a terminal" : null;

// How many rows of a list the screen draws.
export const ROWS = 500;

// The code of a conflict by the stages it had: what --unresolve brings back.
const CODES = { "123": "UU", "23": "AA", "12": "UD", "13": "DU", "2": "AU", "3": "UA", "1": "DD" };
const SIDED = ["UU", "AA", "UD", "DU"];

// ---- Names: read when the operation changes, not every tick

const named = new Map();

async function subjects(root, on, shas) {
  const list = shas.filter(Boolean);
  if (!list.length) return new Map();
  const r = await read(root, on, ["log", "--no-walk=unsorted", "--no-show-signature", `--format=%H${SEP}%s`, ...list, "--"]);
  return new Map(lines(r.stdout).map((l) => l.split(SEP)));
}

async function branchesAt(root, on) {
  const r = await read(root, on, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"]);
  const at = new Map();
  for (const l of lines(r.stdout)) { const i = l.indexOf(" "), sha = l.slice(0, i); at.set(sha, [...(at.get(sha) ?? []), l.slice(i + 1)]); }
  return at;
}

// The branch name of a commit when exactly one branch is on it, else its short sha and subject.
const sideOf = (sha, subj, at) => at.get(sha)?.length === 1 ? at.get(sha)[0] : `${short(sha)} ${subj.get(sha) ?? ""}`.trim();

// What came in, from the message git prepared: Update all may move the branch while the merge goes on.
export function mergeName(line) {
  const m = /^Merge (remote-tracking branch|branch|branches|tag|commit) (.+?)(?: into \S+)?$/.exec(line ?? "");
  if (!m) return null;
  const names = [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  if (!names.length) return null;
  const extra = /\(early part\)/.test(m[2]) ? " (early part)" : "", of = /' of (.+)$/.exec(m[2])?.[1];
  if (m[1] === "tag") return `tag ${names[0]}`;
  if (m[1] === "commit") return null;
  return `${names.join(" and ")}${extra}${of ? ` of ${of}` : ""}`;
}

// A pull's merge names a branch of somewhere: the remote branch at MERGE_HEAD tells it apart from ours.
async function remoteAt(root, on, sha) {
  const r = await read(root, on, ["for-each-ref", `--points-at=${sha}`, "--format=%(refname:lstrip=2)", "refs/remotes"]);
  const names = lines(r.stdout).filter((n) => !n.endsWith("/HEAD"));
  return names.length === 1 ? names[0] : null;
}

export async function firstLine(root, on, gitDir, file) {
  const r = await exec("sh", ["-c", '[ -f "$1" ] && head -n 1 -- "$1"', "first-line", `${gitDir}/${file}`], { cwd: root, on }).catch(() => null);
  return r?.code === 0 ? r.stdout.replace(/\n$/, "") : null;
}

// Facts about the operation, read once per state of it: {kind, ours, theirs, title, more, paused, stopped, subject, message}.
export async function opFacts(snap) {
  const kind = opKind(snap), sig = opSig(snap), key = `${snap.root}\n${snap.on ?? ""}`;
  const was = named.get(key);
  if (was?.sig === sig) return was.facts;
  const root = snap.root, on = snap.on ?? null, o = snap.op ?? {};
  let facts;
  if (!kind || kind === "none") facts = { kind, title: kind === "none" ? "Unmerged files, no operation in progress" : null };
  else {
    const seq = o.todo && ((kind === "cherry-pick" && o.todo.cmd === "pick") || (kind === "revert" && o.todo.cmd === "revert")) ? o.todo : null;
    const stopped = kind === "merge" ? o.merge[0] ?? null : kind === "cherry-pick" ? o.pick : o.revert;
    // No stopped commit in a sequence: its first command was committed, or reset (HEAD is still where git left it).
    const full = !stopped && seq?.sha ? text(await read(root, on, ["rev-parse", "--verify", "-q", `${seq.sha}^{commit}`])) || null : null;
    const dropped = !stopped && Boolean(seq) && (await firstLine(root, on, snap.gitDir, "sequencer/abort-safety")) === snap.head;
    const current = stopped ?? full;
    const at = await branchesAt(root, on), subj = await subjects(root, on, [snap.head, ...(kind === "merge" ? o.merge : [current])]);
    const message = await firstLine(root, on, snap.gitDir, "MERGE_MSG");
    const ours = snap.branch ?? `${short(snap.head)} ${subj.get(snap.head) ?? ""}`.trim();
    const more = seq ? Math.max(0, seq.count - 1) : 0, left = more ? ` (${more} more to go)` : "";
    const what = current ? `${short(current)} ${subj.get(current) ?? ""}`.trim() : "a commit";
    let theirs, title;
    if (kind === "merge") {
      theirs = mergeName(message);
      if (theirs?.includes(" of ") && o.merge.length === 1) theirs = (await remoteAt(root, on, o.merge[0])) ?? theirs;
      theirs ??= o.merge.length ? o.merge.map((s) => sideOf(s, subj, at)).join(" and ") : "the other side";
      title = `Merging ${theirs} into ${ours}`;
    } else if (kind === "cherry-pick") {
      theirs = current ? sideOf(current, subj, at) : "the picked commit";
      title = stopped ? `Cherry-picking ${what} onto ${ours}${left}` : `Cherry-picking onto ${ours}: ${what} ${dropped ? "is not applied" : "is committed"}${left}`;
    } else {
      theirs = current ? `the revert of ${short(current)}` : "the revert";
      title = stopped ? `Reverting ${what}${left}` : `Reverting onto ${ours}: ${what} ${dropped ? "is not applied" : "is committed"}${left}`;
    }
    facts = { kind, ours, theirs, title, more, paused: !stopped, dropped, stopped: current, subject: subj.get(current) ?? null, message, seqHead: seq ? o.seqHead : null };
  }
  named.set(key, { sig, facts });
  return facts;
}

// The screen's title for the sidebar, or null when the screen isn't for this state.
export async function sidebarTitle(root, on, repo, unmerged) {
  const snap = { root, on, stop: repo?.stop ?? null, op: repo?.op ?? {}, gitDir: repo?.gitDir, rows: unmerged.map((path) => ({ kind: "conflict", path })) };
  const kind = opKind(snap);
  if (!kind) return null;
  if (kind === "none") return "Unmerged files, no operation in progress";
  const r = await exec("git", ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { cwd: root, on }).catch(() => null);
  const [head, branch] = r?.code === 0 ? r.stdout.trim().split("\n") : [null, null];
  snap.head = head; snap.branch = branch && branch !== "HEAD" ? branch : null;
  return (await opFacts(snap)).title;
}

// ---- Files

// A marker line of n characters, as git's own check counts them; past 1000 a line that starts as one counts.
function markRe(n = 7) {
  const of = (c) => c.repeat(Math.min(n, 1000));
  return n > 1000 ? `^(${of("<")}|${of(">")}|${of("\\|")}|${of("=")})` : `^(${of("<")}|${of(">")}|${of("\\|")})( |$)|^${of("=")}$`;
}

// The length of a path's markers where it isn't git's 7: its conflict-marker-size attribute.
async function markerSizes(root, paths) {
  const out = new Map();
  if (!paths.length) return out;
  const f = (await read(root, null, ["check-attr", "-z", "conflict-marker-size", "--", ...paths])).stdout.split("\0");
  for (let i = 0; i + 2 < f.length; i += 3) { const n = parseInt(f[i + 2], 10); if (n > 0 && n !== 7) out.set(f[i], n); }
  return out;
}

// Conflict markers on disk, {path: [{line, text}]}, up to 20 a file.
const MARKERS = `pat=$1; shift
for p; do
  [ -f "$p" ] && [ ! -L "$p" ] || continue
  grep -n -E -e "$pat" -- "$p" 2>/dev/null | head -n 20 | while IFS= read -r l; do printf '%s\\t%s\\0' "$p" "$l"; done
done
exit 0`;
export async function markersIn(root, paths) {
  const out = {};
  if (!paths.length) return out;
  const sizes = await markerSizes(root, paths), groups = new Map();
  for (const p of paths) { const n = sizes.get(p) ?? 7; groups.set(n, [...(groups.get(n) ?? []), p]); }
  for (const [n, list] of groups) {
    const r = await exec("sh", ["-c", MARKERS, "markers", markRe(n), ...list], { cwd: root });
    for (const e of r.stdout.split("\0").filter(Boolean)) {
      const tab = e.indexOf("\t"), p = e.slice(0, tab), rest = e.slice(tab + 1), colon = rest.indexOf(":");
      (out[p] ??= []).push({ line: Number(rest.slice(0, colon)), text: rest.slice(colon + 1) });
    }
  }
  return out;
}
const lineList = (m) => m.map((x) => x.line).slice(0, 6).join(", ") + (m.length > 6 ? ", ..." : "");

// Blobs with a NUL in their first 8000 bytes, as git tells binary; known once per blob.
const binaries = new Map();
const NUL = `for h; do printf '%s %s\\n' "$h" "$(git cat-file blob "$h" 2>/dev/null | head -c 8000 | tr -dc '\\000' | wc -c | tr -d ' ')"; done`;
async function binaryBlobs(root, blobs) {
  const want = [...new Set(blobs.filter((h) => !zero(h) && !binaries.has(h)))];
  if (want.length) {
    const r = await exec("sh", ["-c", NUL, "nul", ...want], { cwd: root });
    for (const l of lines(r.stdout)) { const [h, n] = l.split(" "); binaries.set(h, Number(n) > 0); }
    if (binaries.size > 5000) binaries.clear();
  }
  return (h) => binaries.get(h) === true;
}

// Paths with the binary or -merge attribute.
async function binaryByAttr(root, paths) {
  if (!paths.length) return new Set();
  const r = await read(root, null, ["check-attr", "-z", "binary", "merge", "--", ...paths]);
  const f = r.stdout.split("\0"), out = new Set();
  for (let i = 0; i + 2 < f.length; i += 3) if ((f[i + 1] === "binary" && f[i + 2] === "set") || (f[i + 1] === "merge" && f[i + 2] === "unset")) out.add(f[i]);
  return out;
}

// git's resolve-undo record: the stages of paths that were unmerged and got marked resolved. {path: {1: {mode, sha}, ...}}
export async function resolveUndo(root) {
  const r = await read(root, null, ["ls-files", "--resolve-undo", "-z"]);
  const out = {};
  for (const e of r.stdout.split("\0").filter(Boolean)) {
    const tab = e.indexOf("\t"), [mode, sha, stage] = e.slice(0, tab).split(" ");
    (out[e.slice(tab + 1)] ??= {})[stage] = { mode, sha };
  }
  return out;
}
const reucKey = (st) => ["1", "2", "3"].map((s) => st[s] ? `${st[s].mode}:${st[s].sha}` : "-").join(" ");

// Which of these paths are folders in HEAD: the X of an X~side row when the folder is ours.
async function foldersInHead(root, paths) {
  if (!paths.length) return new Set();
  const r = await read(root, null, ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", ...new Set(paths)]);
  return new Set(r.stdout.split("\0").filter(Boolean).filter((e) => e.split(" ")[1] === "tree").map((e) => e.slice(e.indexOf("\t") + 1)));
}

// HEAD's entries of paths: {path: "mode sha"}.
async function headEntries(root, paths) {
  if (!paths.length) return {};
  const r = await read(root, null, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", ...paths]);
  const out = {};
  for (const e of r.stdout.split("\0").filter(Boolean)) { const tab = e.indexOf("\t"), [mode, , sha] = e.slice(0, tab).split(" "); out[e.slice(tab + 1)] = `${mode} ${sha}`; }
  return out;
}

const looks = new Map(), sets = new Map();

// Resolve-undo entries outlive a commit: with an operation going, only those whose "ours" is HEAD's version.
async function resolvedNow(snap, kind) {
  const reuc = await resolveUndo(snap.root), unmerged = new Set(conflictRows(snap).map((r) => r.path));
  const paths = Object.keys(reuc).filter((p) => !unmerged.has(p));
  if (!paths.length) return {};
  if (kind === "none") return Object.fromEntries(paths.map((p) => [p, reuc[p]]));
  const sig = JSON.stringify([snap.head, paths.map((p) => [p, reucKey(reuc[p])])]), was = looks.get(snap.root);
  const head = was?.sig === sig ? was.head : await headEntries(snap.root, paths);
  looks.set(snap.root, { sig, head });
  return Object.fromEntries(paths.filter((p) => (reuc[p]["2"] ? `${reuc[p]["2"].mode} ${reuc[p]["2"].sha}` : undefined) === head[p]).map((p) => [p, reuc[p]]));
}

// The text of a conflict row and why it has no actions here, by its code and the sides' names.
function describeRow(code, a, b) {
  switch (code) {
    case "UU": return { text: `Changed in ${a} and in ${b}` };
    case "AA": return { text: `Added in ${a} and in ${b}, differently` };
    case "UD": return { text: `${a} changed it, ${b} deleted it` };
    case "DU": return { text: `${a} deleted it, ${b} changed it` };
    case "AU": return { text: `Only in ${a}: one side of a rename, or a file where the other side has a folder or a link`, why: "rename" };
    case "UA": return { text: `Only in ${b}: one side of a rename, or a file where the other side has a folder or a link`, why: "rename" };
    case "DD": return { text: `Renamed to different names in ${a} and in ${b}`, why: "rename" };
    default: return { text: `Unmerged (${code})`, why: "rename" };
  }
}
const WHY = {
  rename: "A rename or a file against a folder: decided for all its paths at once, in a terminal",
  paired: "Part of a file against a folder or a link: decided in a terminal",
  sub: "A submodule: decided in a terminal",
};
const whyOf = (kind) => `${WHY[kind]}${hasLazygit() ? " or lazygit" : ""}`;

// Labels of the sides in a file's markers: {ours, theirs} from "<<<<<<< X" and ">>>>>>> Y".
function markerLabels(m) {
  const label = (c) => m?.map((x) => x.text[0] === c ? x.text.replace(/^(.)\1* ?/, "").trim() : "").find(Boolean);
  const a = label("<"), b = label(">");
  return a || b ? { ours: a || "version A (stage 2)", theirs: b || "version B (stage 3)" } : null;
}

// Everything the screen shows: {kind, title, conflicts, resolved, others, empty, ...facts}.
export async function readScreen(snap, { apply = null } = {}) {
  const kind = opKind(snap);
  if (!kind) return null;
  const facts = await opFacts(snap), root = snap.root, unmerged = conflictRows(snap);
  // On a pause of a sequence the resolved files are an earlier commit's, already made.
  const reuc = facts.paused ? {} : await resolvedNow(snap, kind);
  // Text conflicts with sides: binary blobs, links, submodules and the X~side paths of a file against a folder are told apart.
  const blobs = unmerged.filter((r) => !r.sub).flatMap((r) => r.stages.slice(1));
  const set = JSON.stringify([root, snap.head, unmerged.map((r) => [r.path, r.xy, r.stages])]), seen = sets.get(root);
  const isBin = await binaryBlobs(root, blobs);
  const attr = seen?.set === set ? seen.attr : await binaryByAttr(root, unmerged.map((r) => r.path));
  const all = new Set(snap.rows.map((r) => r.path)), tilde = (p) => /^(.+)~[^/]+$/.exec(p)?.[1] ?? null;
  const folders = seen?.set === set ? seen.folders : await foldersInHead(root, unmerged.map((r) => tilde(r.path)).filter(Boolean));
  const pairedTo = (p) => { const x = tilde(p); return x && (all.has(x) || folders.has(x) || snap.rows.some((r) => r.path.startsWith(`${x}/`))) ? x : null; };
  const marks = kind !== "none" ? null : seen?.set === set && seen.marks ? seen.marks : await markersIn(root, unmerged.map((r) => r.path));
  sets.set(root, { set, attr, folders, marks });
  // With no operation, the sides are named by the apply of this tab, or by the markers, or not at all.
  const stashed = kind === "none" && (apply || Object.values(marks).some((m) => m.some((x) => /^>+ Stashed changes$/.test(x.text))));
  const origin = kind !== "none" ? null : apply ? `From applying the stash "${apply.data.name}" here` : stashed ? "From applying a stash (the markers say \"Stashed changes\")"
    : "Where they came from is unknown: no merge, cherry-pick or revert is in progress (an apply of a stash, checkout -m, merge --squash and cherry-pick -n leave files like this)";
  const unsaved = new Set(unsavedIn(root).map((u) => u.file));
  const conflicts = unmerged.map((r) => {
    const code = r.xy, link = r.modes.includes("120000"), sub = Boolean(r.sub) || r.modes.includes("160000");
    const binary = !sub && !link && (attr.has(r.path) || r.stages.slice(1).some(isBin));
    const labels = kind === "none" ? (stashed ? { ours: "your files", theirs: apply ? `the stash "${apply.data.name}"` : "the stash" } : markerLabels(marks[r.path]) ?? { ours: "version A (stage 2)", theirs: "version B (stage 3)" })
      : { ours: facts.ours, theirs: facts.theirs };
    const d = describeRow(code, labels.ours, labels.theirs), paired = pairedTo(r.path);
    const why = paired ? whyOf("paired") : d.why ? whyOf(d.why) : sub ? whyOf("sub") : null;
    const sided = SIDED.includes(code) && !why, plain = sided && !binary && !link;
    const note = sided && binary ? "A binary file: no markers to edit. Take one side" : sided && link ? "A link: no markers to edit. Take one side" : null;
    const sides = sided ? [2, 3].map((stage) => ({ stage, name: stage === 2 ? labels.ours : labels.theirs, gone: zero(r.stages[stage - 1]) })) : null;
    return { path: r.path, key: r.key, code, stages: r.stages, modes: r.modes, text: d.text, why, note, link, sub, binary, paired: Boolean(paired),
      sides, open: plain, mark: plain, again: plain && (code === "UU" || code === "AA"), unsaved: unsaved.has(r.path) };
  });
  const byPath = new Map(snap.rows.map((r) => [r.path, r]));
  const resolved = Object.entries(reuc).map(([path, st]) => {
    const code = CODES[["1", "2", "3"].filter((s) => st[s]).join("")] ?? "UU", row = byPath.get(path);
    // The file changed after it was marked: the index has the marked version, the disk another one.
    const changed = Boolean(row && row.xy && row.xy[1] !== "." && row.xy !== "??");
    return { path, key: row?.key ?? path, code, reuc: reucKey(st), text: `Resolved. It was: ${describeRow(code, facts.ours ?? "one side", facts.theirs ?? "the other side").text}`,
      changed, row: row ?? null, unresolve: SIDED.includes(code), unsaved: unsaved.has(path) };
  // One that waits for Mark again comes first: past ROWS it would have no row to press.
  }).sort((a, b) => (b.changed - a.changed) || a.path.localeCompare(b.path));
  const done = new Set(resolved.map((r) => r.path));
  const others = snap.rows.filter((r) => r.kind !== "conflict" && !ops.pathsOf(r).some((p) => done.has(p)));
  // With nothing unmerged left: whether the commit would change anything.
  let empty = null;
  if (kind !== "none" && !unmerged.length && snap.head) empty = (await read(root, null, ["diff", "--cached", "--quiet", "HEAD", "--"])).code === 0;
  return { ...facts, kind, sig: opSig(snap), id: opId(snap), origin, stashed: Boolean(stashed), conflicts, resolved, others, empty };
}

// Why Continue can't be pressed now, from the screen as read (the write asks again under the lock), or null.
export function continueWhy(screen, { busy = false, unsaved = [] } = {}) {
  if (!screen || screen.kind === "none") return "No operation to continue";
  if (busy) return "Another git write is running in this repository: wait for it to finish";
  if (unsaved.length) return `Unsaved edits in the ${unsavedPlace(unsaved)}: ${unsaved.map((u) => u.file).join(", ")}. Save or close them first`;
  if (screen.conflicts.length) return `${screen.conflicts.length} file(s) still unmerged: ${few(screen.conflicts.map((r) => r.path), 4)}`;
  const changed = screen.resolved.filter((r) => r.changed);
  if (changed.length) return `Changed after it was marked resolved: ${few(changed.map((r) => r.path), 4)}. Mark it again, or put it back`;
  if (screen.empty && !screen.paused && screen.kind !== "merge") return `Nothing to commit: the ${screen.kind} of ${short(screen.stopped)} adds nothing now: Skip it`;
  return null;
}

// ---- Writes. Each one first reads the state again and holds it against what the screen showed.

export async function lookAgain(req) {
  const now = await ops.snapshot(req.root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { why: `the repository can't be read (${now.error})` };
  if (now.common !== req.common) return { why: "another repository is at this path" };
  if (opSig(now) !== req.sig) return { why: seqWhy(now) ?? "the state changed: the operation moved on or ended. Look again", moved: true };
  return { now };
}

// An unmerged row as the screen showed it, read again under the lock: {now, row}, or {why, moved}.
async function rowAgain(req) {
  const a = await lookAgain(req);
  if (a.why) return { why: `${a.why[0].toUpperCase()}${a.why.slice(1)}.`, moved: a.moved };
  const row = conflictRows(a.now).find((r) => r.path === req.path);
  if (!row) return { why: "It isn't unmerged any more (marked somewhere else?). Look again.", moved: true };
  if (row.xy !== req.code || row.stages.join(" ") !== req.stages.join(" ")) return { why: "The state changed: its conflict isn't the one shown. Look again.", moved: true };
  const unsaved = unsavedIn(req.root).filter((u) => u.file === req.path);
  if (unsaved.length) return { why: `Unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first.` };
  return { now: a.now, row };
}

// req: {root, key, common, sig, path, code, stages, force (the second press: markers left as they are)}
export async function markResolved(req, lock) {
  const path = await ops.loginPath(), no = (output, extra = {}) => ({ ok: false, title: `Not marked: ${req.path}`, output, ...extra });
  const c = await rowAgain(req);
  if (c.why) return no(c.why, { moved: c.moved });
  if (!req.force) {
    const m = (await markersIn(req.root, [req.path]))[req.path];
    if (m?.length) return no(`Conflict markers are still in it, lines ${lineList(m)}. Mark resolved again to mark it as it is.`, { markers: { path: req.path, sig: req.sig } });
  }
  const r = await ops.gitw(path, req.root, ["--literal-pathspecs", "add", "-A", "--", req.path], lock, undefined, LOCALE);
  const st = await ops.readStatus(req.root, null).catch(() => null);
  if (!st) return { ok: false, state: "unknown", title: `Marked resolved? ${req.path}`, output: `The status can't be read after git add.\n${joined(r)}`.trim() };
  if (st.rows.some((x) => x.kind === "conflict" && x.path === req.path)) return no(joined(r) || `git add ended with exit ${r.code}`);
  return { ok: true, title: `Marked resolved: ${req.path}`, hint: "Changed your mind: Back to unmerged in its row brings the conflict back; the file stays as it is.", output: r.code ? joined(r) : "" };
}

// The conflict of a resolved file back: req {root, key, common, sig, path, code, reuc}. The file isn't touched.
export async function unresolve(req, lock) {
  const path = await ops.loginPath();
  const a = await lookAgain(req), no = (output, extra = {}) => ({ ok: false, title: `Not brought back: ${req.path}`, output, ...extra });
  if (a.why) return no(`${a.why[0].toUpperCase()}${a.why.slice(1)}.`, { moved: a.moved });
  const st = (await resolveUndo(req.root))[req.path];
  if (!st || reucKey(st) !== req.reuc) return no("git no longer has the conflict it was resolved from (marked again, or the index was rewritten). Look again.", { moved: true });
  const unsaved = unsavedIn(req.root).filter((u) => u.file === req.path);
  if (unsaved.length) return no(`Unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first.`);
  const r = await ops.gitw(path, req.root, ["update-index", "--unresolve", "--", req.path], lock, undefined, LOCALE);
  // --unresolve ends with 0 whatever it did: the status says.
  const now = await ops.readStatus(req.root, null).catch(() => null);
  const row = now?.rows.find((x) => x.kind === "conflict" && x.path === req.path);
  if (!now) return { ok: false, state: "unknown", title: `Back to unmerged? ${req.path}`, output: `The status can't be read after git update-index.\n${joined(r)}`.trim() };
  if (!row) return no(joined(r) || "git didn't bring the conflict back.");
  return { ok: true, title: `Back to unmerged: ${req.path}`, hint: "The file is as it was; its conflict is open again.", output: "" };
}

// ---- A side, or the markers again: a file changed after git left it goes into a copy first

const gitOf = (path, root, lock) => (env, args) => ops.gitw(path, root, args, lock, undefined, [...env, ...LOCALE]);

// Whether the file is on disk and whether it isn't what git left (AUTO_MERGE's version, the mode too): {there, edited}.
// No AUTO_MERGE, as after checkout -m, counts as edited.
// git's diff goes through the clean filter and the line endings; the bytes are held against what a checkout of that version writes.
const EDITED = `[ -e "$1" ] || [ -L "$1" ] || exit 3
git --no-optional-locks --literal-pathspecs diff --quiet --no-ext-diff --no-textconv AUTO_MERGE -- "$1" 2>/dev/null || exit 1
[ -f "$1" ] && [ ! -L "$1" ] || exit 0
{ git --no-optional-locks cat-file --filters "AUTO_MERGE:$1" 2>/dev/null || echo unread; } | cmp -s - "$1"`;
export async function editedNow(root, path) {
  const r = await exec("sh", ["-c", EDITED, "edited", path], { cwd: root });
  return { there: r.code !== 3, edited: r.code !== 0 && r.code !== 3 };
}

// The copy before a write over the file: of a change made after git left it, and with no operation of any file
// (nothing else takes it back). {saved, edited} or {why, moved}; req.asked: the confirmation named the copy.
async function copyFirst(req, now, git, what) {
  const e = await editedNow(req.root, req.path);
  if (!e.there || (!e.edited && opKind(now) !== "none")) return { saved: null, edited: e.edited };
  if (e.edited && !req.asked) return { why: "It was changed after you pressed: press again to see what it overwrites", moved: true };
  try {
    const { tree, raw } = await backup.filesOnHead(req.root, git, now.head, [req.path]);
    const saved = await backup.save(req.root, git, { tree, raw, head: now.head, message: `Herdr: copy ${what} - ${req.path}`, what: `Copy ${what}`, paths: [req.path],
      at: { common: req.common, gitDir: req.gitDir, id: req.id } });
    return { saved, edited: e.edited };
  } catch (x) { return { why: `The copy of what is in it couldn't be made: ${String(x?.message ?? x)}. Nothing was done` }; }
}
const keptText = (saved) => saved ? ` What was in it is saved: ${short(saved.sha)}. To bring it back: ${saved.restore}` : "";
const keptOf = (saved) => ({ restore: saved?.restore ?? null, backup: saved?.ref ?? null });

// One side's version of an unmerged file, or no file where that side deleted it, marked resolved.
// req: {root, key, common, gitDir, sig, id, path, code, stages, side (2 or 3), name, again (the row has Start over), asked}
export async function takeSide(req, lock) {
  const p = req.path, gone = zero(req.stages[req.side - 1]), no = (output, extra = {}) => ({ ok: false, title: `Not taken: ${p}`, output, ...extra });
  const c = await rowAgain(req);
  if (c.why) return no(c.why, { moved: c.moved });
  const path = await ops.loginPath(), git = gitOf(path, req.root, lock);
  const w = await copyFirst(req, c.now, git, gone ? `before deleting it, as ${req.name} did` : `before taking ${req.name}`);
  if (w.why) return no(`${w.why}.`, { moved: w.moved });
  const failed = (r, what) => ({ ok: false, state: "failed", title: `Not taken: ${p}`, hint: `${what}${keptText(w.saved)}`.trim(), output: joined(r), ...keptOf(w.saved) });
  // checkout-index takes the stage with its mode and replaces a link instead of writing through it.
  if (gone) {
    const r = await ops.gitw(path, req.root, ["--literal-pathspecs", "rm", "-q", "--", p], lock, undefined, LOCALE);
    if (r.code !== 0) return failed(r, "git didn't delete it.");
  } else {
    const r = await ops.gitw(path, req.root, ["checkout-index", "-f", `--stage=${req.side}`, "--", p], lock, undefined, LOCALE);
    if (r.code !== 0) return failed(r, "git didn't write that version.");
    const a = await ops.gitw(path, req.root, ["--literal-pathspecs", "add", "-A", "--", p], lock, undefined, LOCALE);
    if (a.code !== 0) return failed(a, `The file is the version from ${req.name} now, but marking it resolved failed: Mark resolved in its row.`);
  }
  const st = await ops.readStatus(req.root, null).catch(() => null);
  if (!st || st.rows.some((x) => x.kind === "conflict" && x.path === p))
    return { ok: false, state: "unknown", title: `Taken? ${p}`, hint: `${st ? "It is still unmerged." : "The status can't be read after it."}${keptText(w.saved)}`, output: "", ...keptOf(w.saved) };
  const back = req.again ? " Changed your mind: Back to unmerged in its row brings the conflict back, then Start over with markers writes them again."
    : " Changed your mind: Back to unmerged in its row brings the conflict back.";
  return { ok: true, title: gone ? `Deleted, as in ${req.name}: ${p}` : `Took ${req.name}: ${p}`, hint: `Marked resolved.${keptText(w.saved)}${back}`, output: "", ...keptOf(w.saved) };
}

// AUTO_MERGE is this conflict's only while the stages are the operation's: apply -3 or a stash apply leaves an older one.
const THEIRS = { merge: "MERGE_HEAD", "cherry-pick": "CHERRY_PICK_HEAD", revert: "REVERT_HEAD^" };
async function autoMergeOf(req, now) {
  const theirs = THEIRS[opKind(now)], p = req.path;
  if (!theirs) return false;
  const r = await read(req.root, null, ["rev-parse", `HEAD:${p}`, `${theirs}:${p}`]);
  if (r.code !== 0 || lines(r.stdout).join(" ") !== req.stages.slice(1).join(" ")) return false;
  const size = (await markerSizes(req.root, [p])).get(p);
  return (await read(req.root, null, ["--literal-pathspecs", "grep", "-q", "-E", "-e", markRe(size), "AUTO_MERGE", "--", p])).code === 0;
}

// The conflict markers again, UU and AA: as git wrote them (AUTO_MERGE) during an operation, else merged again by git.
// req: {root, key, common, gitDir, sig, id, path, code, stages, asked}
export async function startOver(req, lock) {
  const p = req.path, no = (output, extra = {}) => ({ ok: false, title: `Markers not written: ${p}`, output, ...extra });
  if (req.code !== "UU" && req.code !== "AA") return no("Only a file changed or added on both sides has markers to write.");
  const c = await rowAgain(req);
  if (c.why) return no(c.why, { moved: c.moved });
  const auto = await autoMergeOf(req, c.now), e = auto ? await editedNow(req.root, p) : null;
  if (e?.there && !e.edited) return { ok: true, title: `As git left it: ${p}`, hint: "It is what git wrote at the conflict, markers and all: nothing was written.", output: "" };
  const path = await ops.loginPath(), git = gitOf(path, req.root, lock);
  const w = await copyFirst(req, c.now, git, "before Start over");
  if (w.why) return no(`${w.why}.`, { moved: w.moved });
  const r = await ops.gitw(path, req.root, auto ? ["--literal-pathspecs", "restore", "--source=AUTO_MERGE", "--worktree", "--", p] : ["--literal-pathspecs", "checkout", "-m", "--", p], lock, undefined, LOCALE);
  if (r.code !== 0) return { ok: false, state: "failed", title: `Markers not written: ${p}`, hint: `git refused.${keptText(w.saved)}`, output: joined(r), ...keptOf(w.saved) };
  const how = auto ? "As git wrote them at the conflict" : "git merged the two sides again: its markers say ours (the left side) and theirs (the right side)";
  return { ok: true, title: `Markers again: ${p}`, hint: `${how}; it stays unmerged.${keptText(w.saved)}`, output: "", ...keptOf(w.saved) };
}

// The confirmation of a write over a file changed after git left it: {title, ok, lines}. req as the write's, op "side" or "startOver".
export function describeOverwrite(req, repoName) {
  const p = req.path, gone = req.op === "side" && zero(req.stages[req.side - 1]);
  const then = req.op === "startOver" ? "Then git writes the conflict markers again, and it stays unmerged."
    : gone ? `Then it is deleted, as ${req.name} did, and the deletion is marked resolved.` : `Then it becomes the version from ${req.name} and is marked resolved.`;
  const lines = [{ warn: true, text: `${p} was changed after git left it (by hand, in an editor or by an agent). What is in it now is saved as a copy first, and the result shows the command that brings it back.` }, then];
  if (req.kind === "none") lines.push("With no operation going there is no Abort to take everything back: every such write here makes a copy first.");
  const ok = req.op === "startOver" ? "Start over" : gone ? "Delete it" : `Take ${req.name}`;
  return { title: `${repoName}: ${req.op === "startOver" ? "start over with markers" : gone ? `delete, as ${req.name} did` : `take ${req.name}`} - ${p}`, ok, lines };
}

// ---- What git doesn't track, where git writes

const nul = (s) => s.split("\0").filter(Boolean);
export const chunks = (list, n = 300) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

export async function names(root, args) {
  const r = await read(root, null, args);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${joined(r) || `exit ${r.code}`}`);
  return nul(r.stdout);
}

export async function present(root, tree, paths) {
  const out = new Set();
  for (const b of chunks(paths)) for (const p of await names(root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", tree, "--", ...b])) out.add(p);
  return out;
}

// What is on disk at these paths: "d" a folder, "f" anything else (a link too); a missing one isn't in the map.
async function onDisk(root, paths) {
  const out = new Map();
  for (const b of chunks(paths)) {
    const r = await exec("sh", ["-c", 'for p; do if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then printf "f%s\\0" "$p"; elif [ -d "$p" ]; then printf "d%s\\0" "$p"; fi; done', "on-disk", ...b], { cwd: root });
    if (r.code !== 0) throw new Error(`what is on disk can't be read: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    for (const x of nul(r.stdout)) out.set(x.slice(1), x[0]);
  }
  return out;
}

// Where git writes a file: untracked files there (for the snapshot), and a folder or file in the way that git would wipe: {loose, blocked}.
export async function inTheWay(root, paths, notIndexed) {
  if (!paths.length) return { loose: [], blocked: [] };
  const ups = [...new Set(paths.flatMap((p) => p.split("/").slice(1).map((_, i) => p.split("/").slice(0, i + 1).join("/"))))];
  const disk = await onDisk(root, [...paths, ...ups]);
  const loose = paths.filter((p) => notIndexed.has(p) && disk.get(p) === "f").sort();
  const folders = paths.filter((p) => disk.get(p) === "d"), files = ups.filter((p) => disk.get(p) === "f"), blocked = new Set();
  for (const b of chunks(folders)) {
    const left = await names(root, ["--literal-pathspecs", "ls-files", "-z", "-o", "--directory", "--no-empty-directory", "--", ...b]);
    for (const f of b) if (left.some((x) => x.startsWith(`${f}/`))) blocked.add(f);
  }
  for (const b of chunks(files)) {
    const tracked = new Set(await names(root, ["--literal-pathspecs", "ls-files", "-z", "--", ...b]));
    for (const f of b) if (!tracked.has(f)) blocked.add(f);
  }
  return { loose, blocked: [...blocked].sort() };
}

// ---- Continue

const CONTINUE = { merge: ["merge", "--continue"], "cherry-pick": ["cherry-pick", "--continue"], revert: ["revert", "--continue"] };

// What is staged beyond base (AUTO_MERGE, the automatic merge, or HEAD): {path: "mode sha status"}, null when it can't be told.
async function stagedOver(root, base) {
  const r = await read(root, null, ["diff-index", "--cached", "-z", "--no-renames", base, "--"]);
  if (r.code !== 0) return null;
  const out = {}, parts = r.stdout.split("\0");
  for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) { const [, mode, , sha, st] = parts[i].split(" "); out[parts[i + 1]] = `${mode} ${sha} ${st}`; }
  return out;
}

// Paths whose staged entry isn't the one the confirmation showed.
const stagedMoved = (was, now) => [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((p) => was[p] !== now[p]).sort();

// The checks of Continue on a fresh look: {screen, why, list, markers}.
async function continueChecks(snap, force) {
  const screen = await readScreen(snap, {});
  if (!screen || screen.kind === "none") return { why: "there is no merge, cherry-pick or revert here to continue" };
  if (seqWhy(snap)) return { screen, why: seqWhy(snap) };
  const unsaved = unsavedIn(snap.root);
  if (unsaved.length) return { screen, why: `unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first`, list: unsaved.map((u) => u.file) };
  if (screen.conflicts.length) return { screen, why: "files are still unmerged", list: screen.conflicts.map((r) => r.path) };
  const changed = screen.resolved.filter((r) => r.changed);
  if (changed.length) return { screen, why: "files changed after they were marked resolved: mark them again (the commit takes the marked version)", list: changed.map((r) => r.path), again: changed.map((r) => r.path) };
  const rest = await restWhy(snap, screen);
  if (rest) return { screen, why: rest };
  if (!force) {
    const m = await markersIn(snap.root, screen.resolved.map((r) => r.path)), hit = Object.entries(m);
    if (hit.length) return { screen, why: "conflict markers are still in files marked resolved. Continue again to commit them as they are", list: hit.map(([p, x]) => `${p}: lines ${lineList(x)}`), markers: true };
  }
  if (screen.empty && !screen.paused && screen.kind !== "merge") return { screen, why: `the ${screen.kind} of ${short(screen.stopped)} adds nothing now: there is nothing to commit. Skip it instead` };
  return { screen, why: null };
}

// The confirmation of Continue, under the lock of the click: {ok, why, list, plan}.
export async function prepareContinue(snap, { force = false } = {}) {
  const c = await continueChecks(snap, force);
  if (c.why) return { ok: false, why: c.why, list: c.list, markers: Boolean(c.markers), again: c.again ?? null };
  const s = c.screen, done = new Set(s.resolved.map((r) => r.path)), auto = s.paused ? null : await stagedOver(snap.root, "AUTO_MERGE");
  const base = auto ? "AUTO_MERGE" : "HEAD", staged = auto ?? await stagedOver(snap.root, "HEAD");
  if (!staged) return { ok: false, why: "what is staged can't be read" };
  const todo = s.more ? await todoList(snap) : [];
  const mark = ops.readMark(snap.gitDir), here = mark && mark.kind === s.kind && mark.head === snap.head;
  return { ok: true, plan: { root: snap.root, key: snap.key, common: snap.common, gitDir: snap.gitDir, sig: s.sig, kind: s.kind, title: s.title, ours: s.ours, theirs: s.theirs,
    head: snap.head, branch: snap.branch, stopped: s.stopped, paused: s.paused, dropped: s.dropped, seqHead: s.seqHead, more: s.more, message: s.message, force, here: Boolean(here),
    resolved: [...done], extra: auto ? Object.keys(auto).filter((p) => !done.has(p)) : s.paused ? [] : null, staged: { base, entries: staged }, todo } };
}

async function todoList(snap) {
  const r = await exec("sh", ["-c", '[ -f "$1" ] && grep -v "^#\\|^$" -- "$1"', "todo", `${snap.gitDir}/sequencer/todo`], { cwd: snap.root }).catch(() => null);
  return r?.code === 0 ? lines(r.stdout) : [];
}

const WRITES = `[ "$1" = revert ] && r=-R; shift
ids=$(git --no-optional-locks rev-parse "$@" 2>/dev/null) || exit 4
printf '%s\\n' "$ids" | git --no-optional-locks diff-tree --stdin -r -m --root --no-renames --name-status -z $r`;

// The same commits merged onto a tree one after another, as git will apply them: what each step writes there. It ends
// where git would stop (a conflict) and where it can't be asked: another strategy, a git whose merge-tree takes no trees.
const SIM = `kind=$1; t=$2; opts=$3; shift 3
m=1
if [ -f "$opts" ]; then
  git config --file "$opts" --get-regexp '^options\\.strategy' >/dev/null 2>&1 && exit 0
  m=$(git config --file "$opts" --get options.mainline 2>/dev/null)
fi
case $m in ''|*[!0-9]*) m=1 ;; esac
ids=$(git --no-optional-locks rev-parse "$@" 2>/dev/null) || exit 4
nl='
'
for c in $ids; do
  if [ "$kind" = revert ]; then base=$c; other=$c^$m; else base=$c^$m; other=$c; fi
  out=$(git --no-optional-locks merge-tree --write-tree --no-messages --merge-base="$base" "$t" "$other" 2>/dev/null); x=$?
  n=\${out%%"$nl"*}
  [ "$x" -le 1 ] || exit 0
  case $n in ''|*[!0-9a-f]*) exit 0 ;; esac
  printf '%s\\0' "$c"
  git --no-optional-locks diff-tree -r --no-renames --name-status -z "$t" "$n" || exit 4
  [ "$x" = 0 ] || exit 0
  t=$n
done`;

// "<sha>\0", then its "<status>\0<path>\0" pairs: path -> the first sha that writes there, added to out. False when the text isn't that.
function writesOf(stdout, out) {
  const t = stdout.split("\0");
  let sha = null;
  for (let i = 0; t[i]; i++) {
    if (/^[0-9a-f]{40,64}$/.test(t[i])) sha = t[i];
    else if (/^[AMTD]$/.test(t[i]) && sha && t[i + 1]) { const st = t[i++]; if (st !== "D" && !out.has(t[i])) out.set(t[i], sha); }
    else return false;
  }
  return true;
}

// The index as a tree, on a copy of it: what Continue commits before the rest is applied.
const indexTree = (snap) => stash.scratch(snap.root, `${snap.gitDir}/index`, async (g) => text(await g(["write-tree"])) || null).catch(() => null);

// What the commits still to come write, each in its turn: path -> the first of them that writes there. Null when it can't be read.
// By each commit's own changes, and by the merges themselves: git puts a file added to a folder renamed here under the new name.
async function restWrites(snap, kind, more, skip) {
  const cmd = kind === "revert" ? "revert" : "pick", out = new Map();
  const rest = (await todoList(snap)).slice(1).map((l) => new RegExp(`^${cmd} ([0-9a-f]{4,64})(?: |$)`).exec(l)?.[1]);
  if (rest.length !== more || rest.some((x) => !x)) return null;
  const ids = rest.map((s) => `${s}^{commit}`);
  for (const b of chunks(ids)) {
    const r = await exec("sh", ["-c", WRITES, "writes", cmd, ...b], { cwd: snap.root, timeout: 30000 }).catch(() => null);
    if (r?.code !== 0 || !writesOf(r.stdout, out)) return null;
  }
  // Skip resets to HEAD and goes on from there.
  const from = skip ? snap.head && `${snap.head}^{tree}` : await indexTree(snap);
  if (!from) return skip ? out : null;
  const r = await exec("sh", ["-c", SIM, "sim", cmd, from, `${snap.gitDir}/sequencer/opts`, ...ids], { cwd: snap.root, timeout: 30000 }).catch(() => null);
  return r?.code === 0 && writesOf(r.stdout, out) ? out : null;
}

// Why Continue or Skip can't go on, or null: a file git doesn't track lies where a commit still to come writes.
// git stops before an untracked one only when it gets there, and writes over an ignored one without asking.
export async function restWhy(snap, f, skip = false) {
  if (!f.more) return null;
  const writes = await restWrites(snap, f.kind, f.more, skip);
  if (!writes) return "what the commits still to come write can't be read (.git/sequencer/todo), so files git doesn't track could be lost under them. Look at it in a terminal";
  const paths = [...writes.keys()], tracked = new Set();
  try {
    for (const b of chunks(paths)) for (const p of await names(snap.root, ["--literal-pathspecs", "ls-files", "-z", "--", ...b])) tracked.add(p);
    // Skip resets to HEAD first: a path of HEAD is tracked again by then.
    if (skip) for (const p of await present(snap.root, snap.head, paths.filter((x) => !tracked.has(x)))) tracked.add(p);
    const { loose, blocked } = await inTheWay(snap.root, paths, new Set(paths.filter((p) => !tracked.has(p))));
    const hit = [...new Set([...loose, ...blocked])].sort(), by = (p) => writes.get(p) ?? writes.get(paths.find((x) => x.startsWith(`${p}/`)));
    return hit.length ? `in the way of the commits still to come: ${few(hit.map((p) => `${p} (${short(by(p))} writes there)`))}. git doesn't track what is there and writes over an ignored file without asking: move it away first` : null;
  } catch (e) { return `what is in the way of the commits still to come can't be read: ${String(e?.message ?? e)}`; }
}

export function describeContinue(p, repoName) {
  const out = [];
  if (p.dropped) out.push({ warn: true, text: `${short(p.stopped)} is not applied: it won't be on ${p.branch ?? "the detached HEAD"}. Continue goes on without it, applying the rest one commit at a time, and stops again on a conflict.` });
  else if (p.paused) out.push(`${short(p.stopped)} is committed already. Continue applies the rest, one commit at a time, and stops again on a conflict.`);
  else {
    out.push(`Commits the ${p.kind} on ${p.branch ?? "the detached HEAD"} with the message git prepared: ${p.message || "(none)"}.`);
    if (p.more) out.push(`Then the rest, ${p.more} commit(s), one at a time; it stops again on a conflict.`);
  }
  if (p.extra?.length) out.push({ warn: true, text: `Also staged and going into this commit, beyond the automatic merge and the resolved files: ${few(p.extra)}.` });
  if (p.extra === null && !p.paused) out.push("What else is staged can't be told (git left no AUTO_MERGE): everything staged goes in.");
  if (!p.here) out.push({ warn: true, text: `This ${p.kind} wasn't started here (a terminal${hasLazygit() ? ", lazygit" : ""} or an agent): check that it is the one you mean.` });
  if (p.force) out.push({ warn: true, text: "Conflict markers are left in resolved files: they go into the commit as they are." });
  if (!p.paused) out.push("Hooks run on this commit and may refuse it; then the operation stays as it is.");
  if (p.more) out.push({ warn: true, text: `${p.paused ? "No hook runs here: the" : "The"} commits after it that apply cleanly git makes without the pre-commit and commit-msg hooks.` });
  const list = [...p.resolved.map((x) => ({ text: `resolved  ${x}` })), ...(p.extra ?? []).map((x) => ({ text: `staged    ${x}`, other: true })), ...p.todo.slice(1).map((x) => ({ text: `next      ${x}` }))];
  return { title: `${repoName}: continue - ${p.title}`, ok: "Continue", lines: out, listTitle: list.length ? "What goes:" : null, list: list.slice(0, 200), more: Math.max(0, list.length - 200) };
}

// The outcome is read from the state after the command, not from its exit code.
export async function continueOp(req, lock) {
  const path = await ops.loginPath(), root = req.root, label = req.kind;
  const a = await lookAgain(req);
  if (a.why) return { ok: false, title: `Not continued: ${label}`, moved: a.moved, output: `${a.why[0].toUpperCase()}${a.why.slice(1)}.` };
  const c = await continueChecks({ ...a.now, key: req.key }, req.force);
  if (c.why) return { ok: false, title: `Not continued: ${label}`, output: `Not continued: ${c.why}${c.list?.length ? `: ${few(c.list)}` : ""}.`, markers: c.markers ? { continue: true, sig: req.sig } : null };
  const staged = await stagedOver(root, req.staged.base), off = staged ? stagedMoved(req.staged.entries, staged) : null;
  if (!staged) return { ok: false, title: `Not continued: ${label}`, output: "What is staged can't be read now. Look again." };
  if (off.length) return { ok: false, moved: true, title: `Not continued: ${label}`, output: `What is staged changed after you confirmed: ${few(off)}. Look again.` };
  let r = null, error = null;
  try { r = await ops.gitw(path, root, CONTINUE[req.kind], lock, undefined, ["GIT_EDITOR=true", ...LOCALE]); }
  catch (e) { error = String(e?.message ?? e); }
  const output = r ? joined(r) : "";
  const after = await ops.snapshot(root, null).catch(() => null);
  return continueOutcome(req, a.now, after, { code: r?.code ?? null, output, error });
}

// The next commit of a sequence stopped: on a conflict, empty, or not committed for another reason.
export async function nextStop(after, sha, lead, where, output) {
  const unmerged = after.rows.filter((r) => r.kind === "conflict");
  const subj = text(await read(after.root, null, ["log", "-1", "--no-show-signature", "--format=%s", sha, "--"]));
  const empty = unmerged.length ? false : (await read(after.root, null, ["diff", "--cached", "--quiet", "HEAD", "--"])).code === 0;
  return { ok: false, state: "warning", title: `${lead}Stopped on the next commit: ${short(sha)} ${subj}`,
    hint: unmerged.length ? `${unmerged.length} conflict(s) in it: resolve them here, then Continue. The commits before it are on ${where}.`
      : empty ? "It adds nothing here now: Skip it." : "It has no conflicts, yet git didn't commit it: its words are below. Look at it before going on.", output };
}

// git refused the next commit of a sequence before applying it (local changes in its way): Continue would go on without it.
export async function refusedNext(after, was, lead, where, output) {
  const kind = opKind(after);
  if (!kind || kind === "none" || !after.op?.todo || after.op.pick || after.op.revert) return null;
  const f = await opFacts(after);
  if (!f.dropped || !f.stopped || f.stopped === was) return null;
  return { ok: false, state: "warning", title: `${lead}Stopped before the next commit: ${short(f.stopped)} ${f.subject ?? ""}`.trim(),
    hint: `git didn't apply it: its words are below. Continue now goes on without it; Abort ends the ${kind} and puts ${where} back where it was before it.`, output };
}

// Which of the ends the state shows: finished, stopped on the next commit, refused by a hook, empty, refused by git, unknown.
export async function continueOutcome(req, before, after, { code, output, error }) {
  const kind = req.kind, Kind = kind[0].toUpperCase() + kind.slice(1), where = req.branch ?? "the detached HEAD";
  if (!after) return { ok: false, state: "unknown", title: `${Kind}: outcome unknown`, hint: `The repository can't be read now.${error ? ` The command was cut off: ${error}.` : ""}`, output };
  const unmerged = after.rows.filter((r) => r.kind === "conflict"), nowKind = opKind(after);
  const moved = after.head !== before.head, stoppedNow = kind === "merge" ? after.op?.merge?.[0] ?? null : kind === "cherry-pick" ? after.op?.pick : after.op?.revert;
  if (error) {
    const seen = `Now: ${nowKind && nowKind !== "none" ? `the ${nowKind} is still going` : "no operation is going"}, HEAD ${moved ? `moved to ${short(after.head)}` : "didn't move"}, ${unmerged.length} unmerged file(s).`;
    return { ok: false, state: "unknown", title: `${Kind}: outcome unknown`, hint: `The command was cut off (${error}): what it did is unknown. ${seen}`, output };
  }
  if (!after.stop && !unmerged.length && moved) {
    const from = req.seqHead ?? before.head;
    const n = text(await read(after.root, null, ["rev-list", "--count", `${from}..${after.head}`]));
    const what = kind === "merge" ? `Merged ${req.theirs} into ${where}` : kind === "cherry-pick" ? `Cherry-pick finished: ${n || "?"} commit(s) on ${where}` : `Revert finished: ${n || "?"} commit(s) on ${where}`;
    return { ok: true, title: `${what}: ${short(after.head)}`, hint: `${where} was at ${short(from)} before the ${kind}.`, output: code ? output : "", finished: { kind, from, to: after.head } };
  }
  if (nowKind === kind && stoppedNow && stoppedNow !== req.stopped) return nextStop(after, stoppedNow, "", where, output);
  const refused = nowKind === kind && !stoppedNow ? await refusedNext(after, req.stopped, "", where, output) : null;
  if (refused) return refused;
  if (nowKind === kind && !moved && stoppedNow === (req.paused ? null : req.stopped)) {
    if (/is now empty|nothing to commit/i.test(output)) return { ok: false, state: "failed", title: `Not continued: the ${kind} would be empty`, hint: "Nothing changed: Skip it.", output };
    const gitSaid = /^(error|fatal):/m.test(output);
    if (!gitSaid && output) return { ok: false, state: "failed", refused: true, title: `Not continued: a hook refused the commit`,
      hint: `The ${kind} is still going and what you resolved is kept. If the hook is about the other side's files or message, it is decided in a terminal, or with Abort.`, output };
    if (!output) return { ok: false, state: "failed", title: `Not continued: git or a hook refused (exit ${code})`, hint: "Nothing changed.", output };
    return { ok: false, state: "failed", title: `Not continued: git refused`, hint: "Nothing changed.", output };
  }
  return { ok: false, state: "unknown", title: `${Kind}: outcome unclear`, hint: `${seenNow(after, before)} Look before doing more.`, output };
}

// What the state shows after a command whose end isn't one of the known ones.
export function seenNow(after, before) {
  const unmerged = after.rows.filter((r) => r.kind === "conflict"), nowKind = opKind(after), moved = after.head !== before.head;
  return `Now: ${nowKind && nowKind !== "none" ? `a ${nowKind} is going` : after.stop ? `a ${after.stop} is going` : "no operation is going"}, HEAD ${moved ? `moved to ${short(after.head)}` : "didn't move"}, ${unmerged.length} unmerged file(s).`;
}

// A file changed after it was marked, marked again as it is now: req {root, key, common, sig, path, reuc, force}.
export async function markAgain(req, lock) {
  const p = req.path, no = (output, extra = {}) => ({ ok: false, title: `Not marked again: ${p}`, output, ...extra });
  const a = await lookAgain(req);
  if (a.why) return no(`${a.why[0].toUpperCase()}${a.why.slice(1)}.`, { moved: a.moved });
  const st = (await resolveUndo(req.root))[p];
  if (conflictRows(a.now).some((r) => r.path === p) || !st || reucKey(st) !== req.reuc) return no("It isn't resolved from the conflict shown any more (put back or marked somewhere else). Look again.", { moved: true });
  const unsaved = unsavedIn(req.root).filter((u) => u.file === p);
  if (unsaved.length) return no(`Unsaved edits in the ${unsavedPlace(unsaved)}: save or close them first.`);
  const m = req.force ? null : (await markersIn(req.root, [p]))[p];
  if (m?.length) return no(`Conflict markers are in it, lines ${lineList(m)}. Mark it again to mark it as it is.`, { markers: { again: true, path: p, sig: req.sig } });
  const r = await ops.gitw(await ops.loginPath(), req.root, ["--literal-pathspecs", "add", "-A", "--", p], lock, undefined, LOCALE);
  if (r.code !== 0) return no(joined(r));
  return { ok: true, title: `Marked again: ${p}` };
}
