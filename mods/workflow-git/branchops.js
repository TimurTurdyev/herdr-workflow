// What the Log view does with the branch picked in its tree: Checkout (its own git write, which a new branch made with
// a switch shares), Update of that branch and Fetch (the existing writes, called for it). A switch leaves whatever is in
// the way to git's refusal and reads what happened from the repository after it, not from the exit code: a failed
// post-checkout hook exits non-zero on a switch that happened, a failed filter leaves HEAD where it was and the files
// half switched, a file git couldn't write leaves exit 0.
import * as ops from "./gitops.js";
import { refLabel } from "./history.js";
import { unsavedIn, unsavedPlace, stopWhy, UNMERGED_WHY } from "./git.js";

const { read, text, lines, short, SEP } = ops;
const few = (list, n = 12) => list.length > n ? `${list.slice(0, n).join(", ")} and ${list.length - n} more` : list.join(", ");
// Letter case folded as this Mac's disk does it: two spellings of one branch.
export const fold = (s) => s.normalize("NFC").toLowerCase();

// `git worktree list --porcelain -z`: each worktree's path and the branch its HEAD names.
export function parseWorktrees(text) {
  const out = [];
  let path = null;
  for (const e of text.split("\0")) {
    if (e.startsWith("worktree ")) path = e.slice(9);
    else if (e.startsWith("branch ") && path) out.push({ path, ref: e.slice(7) });
  }
  return out;
}
// Where a branch is checked out, whatever letter case HEAD names it in there; as: that name when it differs.
export function checkedOut(wts, ref) {
  const w = wts.find((x) => fold(x.ref) === fold(ref));
  return { worktree: w?.path ?? null, as: w && w.ref !== ref ? w.ref.slice(11) : null };
}
const ago = (at) => { const m = Math.floor((Date.now() - at) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`; };

// The tree's pick as the actions see it: a local branch (head: picked by its HEAD row), a server branch with the local
// one of its name, a detached HEAD, or null.
export function selection(tree, filter) {
  if (!tree || !filter) return null;
  if (filter === "HEAD" && !tree.head.branch) return tree.head.sha ? { kind: "head", ref: "HEAD", sha: tree.head.sha, label: `HEAD (detached at ${short(tree.head.sha)})` } : null;
  const ref = filter === "HEAD" ? `refs/heads/${tree.head.branch}` : filter;
  const local = tree.local.find((b) => b.ref === ref) ?? (filter === "HEAD" ? tree.local.find((b) => b.current) : null);
  if (local) return { ...local, kind: "local", label: local.name, ...(filter === "HEAD" ? { head: true } : {}) };
  for (const g of tree.remotes) {
    const b = g.branches.find((x) => x.ref === ref);
    if (b) return { ...b, kind: "remote", remote: g.name, configured: g.configured, label: `${g.name}/${b.name}`, twin: tree.local.find((l) => l.name === b.name) ?? null };
  }
  return null;
}

// Why an action can't be done on the pick now, or null: the buttons, the menu and the scenarios ask this one.
// action: checkout | update | fetch | create | rename | delete | restore (of a deleted branch); ctx: {snap, busy, updating, unsaved, on}
export function branchWhy(action, sel, { snap = null, busy = false, updating = false, unsaved = [], on = null } = {}) {
  if (on) return "This place is on another machine: the Git tab writes only on this computer";
  if (!snap) return "Loading...";
  if (busy) return "Another git write is running in this repository: wait for it to finish";
  if (updating) return "Update all is running in this space: wait for it to finish";
  if (action === "fetch") return null;
  if (!snap.head) return "The repository has no commits yet";
  if (!sel && action !== "restore") return "Pick a branch in the tree first";
  if (snap.stop) return stopWhy(snap.stop);
  if (snap.rows?.some((r) => r.kind === "conflict")) return UNMERGED_WHY;
  if (action === "create" || action === "restore") return null;
  if (sel.kind === "head") return `HEAD isn't on a branch: ${action === "update" ? "Update" : action === "checkout" ? "Checkout" : "this"} works on a branch`;
  if (action === "rename" || action === "delete") {
    if (sel.kind !== "local") return `${sel.label} is a server branch: only local branches are ${action === "rename" ? "renamed" : "deleted"} here`;
    if (action === "rename") return null;
    if (sel.current) return `${sel.name} is the current branch: Checkout another one first`;
    if (sel.worktree) return `${sel.name} is checked out in another worktree: ${sel.worktree}. Switch that worktree to another branch first`;
    return null;
  }
  if (action === "update") {
    if (sel.kind === "remote") return `${sel.label} is a server branch: Update works on a local one. Fetch brings the server branches up to date`;
    if (!sel.upstream?.startsWith("refs/remotes/")) return `${sel.name} follows no branch on a server: there is nothing to update it from`;
    return null;
  }
  const local = sel.kind === "local" ? sel : sel.twin;
  if (sel.kind === "remote" && !sel.configured) return `${sel.remote} isn't a configured remote: a local branch can't follow it`;
  if (sel.kind === "remote" && !local && sel.name.startsWith("-")) return `git doesn't take a local branch named ${sel.name}`;
  if (local?.current) return `${local.name} is already the current branch`;
  if (local?.worktree) return `${local.name} is checked out in another worktree: ${local.worktree}`;
  if (unsaved.length) return `Unsaved edits in the ${unsavedPlace(unsaved)}: ${unsaved.map((u) => u.file).join(", ")}. Save or close them first`;
  return null;
}

async function localBranch(root, name) {
  const r = await read(root, null, ["for-each-ref", `--format=%(refname)${SEP}%(objectname)${SEP}%(upstream)`, `refs/heads/${name}`]);
  const f = lines(r.stdout).map((l) => l.split(SEP)).find((x) => x[0] === `refs/heads/${name}`);
  return f ? { sha: f[1], upstream: f[2] || null } : null;
}

const sha = async (root, ref) => text(await read(root, null, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])) || null;
// The changes as git status lists them, in one comparable line each.
const statusLines = (rows) => rows.map((r) => `${r.xy} ${r.key}`).sort();

// What the confirmation shows, read once: the branch's tip, how a server branch relates to the local one of its name,
// what goes along, the commits a detached HEAD leaves on no branch. snap: the tab's snapshot (rows, key).
export async function prepare(snap, sel) {
  const root = snap.root, local = await localBranch(root, sel.name);
  if (sel.kind === "local" && !local) return { ok: false, why: `${sel.name} is gone` };
  const create = sel.kind === "remote" && !local;
  const tip = create ? await sha(root, sel.ref) : local.sha;
  if (!tip) return { ok: false, why: `${sel.label} is gone` };
  const subject = text(await read(root, null, ["log", "-1", "--no-show-signature", "--format=%s", tip, "--"]));
  let server = null;
  if (create) server = { fetchedAt: await ops.fetchedAt(root, null) };
  else if (sel.kind === "remote" && local.upstream === sel.ref) {
    const [behind, ahead] = text(await read(root, null, ["rev-list", "--left-right", "--count", `${sel.ref}...refs/heads/${sel.name}`])).split(/\s+/).map(Number);
    server = { follows: true, ahead: ahead || 0, behind: behind || 0 };
  } else if (sel.kind === "remote") server = { follows: false, upstream: local.upstream };
  const lost = snap.branch ? null : await detachedLost(root);
  const warnings = (await ops.warnings(root)).filter((w) => w.agents);
  return { ok: true, warnings, plan: { root, key: snap.key, common: snap.common, branch: snap.branch, head: snap.head, stop: snap.stop, rows: snap.rows,
    name: sel.name, label: sel.label, ref: sel.ref, create, tip, subject, local: local ? local.sha : null, server, lost } };
}

// The commits of a detached HEAD that no branch, server branch or tag has: {count, list of the first ten}.
// keep: the start of a new branch, which keeps it and what is under it.
export async function detachedLost(root, keep = null) {
  const not = ["--not", ...(keep ? [keep] : []), "--branches", "--remotes", "--tags"];
  const count = Number(text(await read(root, null, ["rev-list", "--count", "HEAD", ...not]))) || 0;
  const list = lines((await read(root, null, ["log", "--no-show-signature", `--format=%h${SEP}%s`, "-n", "10", "HEAD", ...not, "--"])).stdout).map((l) => l.split(SEP).join("  "));
  return { count, list };
}

// What a switch takes along and leaves behind, for the confirmations of Checkout and of a new branch with a switch.
export function switchLines(p) {
  const out = [];
  const tracked = p.rows.filter((r) => !r.untracked), staged = tracked.filter((r) => r.xy[0] !== ".").length, untracked = p.rows.length - tracked.length;
  out.push(tracked.length ? `Uncommitted changes go along: ${tracked.length} file(s)${staged ? `, ${staged} of them staged` : ""}. If one is in the way, git refuses and nothing is changed.` : "No uncommitted changes.");
  if (untracked) out.push(`${untracked} untracked file(s) stay where they are.`);
  if (p.lost?.count) {
    out.push({ text: `${p.lost.count} commit(s) of this detached HEAD are on no branch: after the switch only the reflog keeps them. New branch from here on HEAD keeps them.`, bad: true });
    for (const c of p.lost.list) out.push({ text: `  ${c}`, bad: true });
  }
  return {
    lines: out, danger: Boolean(p.lost?.count), listTitle: tracked.length ? "Changes that go along:" : null,
    list: tracked.slice(0, 10).map((r) => ({ text: `${r.xy}  ${r.orig ? `${r.orig} -> ${r.path}` : r.path}` })), more: Math.max(0, tracked.length - 10),
  };
}

export function describe(p, repoName) {
  const out = [`${p.branch ?? `detached HEAD (${short(p.head)})`} -> ${p.name}`, `${p.name} ${p.create ? "starts" : "is"} at ${short(p.tip)}  ${p.subject}`];
  const s = p.server;
  if (p.create) out.push(`Creates local ${p.name} from ${p.label} as it was at the last fetch (${s.fetchedAt ? ago(s.fetchedAt) : "when is unknown: Fetch first to be sure"}), following it.`);
  else if (s?.follows) out.push(`Local ${p.name} already follows ${p.label}: switching to it as it is${s.ahead || s.behind ? ` (${s.ahead} to push, ${s.behind} to pull as of the last fetch)` : ", on the same commit as of the last fetch"}.`);
  else if (s) out.push({ text: `Local ${p.name} follows ${s.upstream ? refLabel(s.upstream) : "no server branch"}, not ${p.label}: switching to it as it is.`, warn: true });
  const along = switchLines(p);
  return { title: `${repoName}: checkout ${p.create ? `${p.label} as local ${p.name}` : p.name}`, ok: "Checkout", ...along, lines: [...out, ...along.lines] };
}

// req: the plan + {anyway (agents warned and confirmed)}
export async function run(req, lock) {
  const path = await ops.loginPath(), root = req.root, name = req.name;
  // The last look, under the lock: everything shown still holds.
  const moved = [];
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) moved.push(`the repository can't be read (${now.error})`);
  else {
    const c = ops.changes(req, now);
    if (c) moved.push(c);
    const local = (await localBranch(root, name))?.sha ?? null;
    if (req.create && local) moved.push(`a local ${name} appeared`);
    else if (!req.create && !local) moved.push(`local ${name} is gone`);
    else if (!req.create && local !== req.local) moved.push(`${name} ${short(req.local)} -> ${short(local)}`);
    else if (req.create && await sha(root, req.ref) !== req.tip) moved.push(`${req.label} moved (a fetch?)`);
    if (!req.anyway) {
      const agents = await ops.agentsIn(root);
      if (agents.length) moved.push(`an agent started working here: ${agents.map((a) => a.tab).join(", ")}`);
    }
  }
  if (moved.length) return { ok: false, moved: true, output: `Not switched: the repository changed since you looked (${moved.join("; ")}).` };
  const args = req.create ? ["switch", "--no-guess", "--no-overwrite-ignore", "-c", name, "--track", req.ref] : ["switch", "--no-guess", "--no-overwrite-ignore", "--end-of-options", name];
  return switched(req, lock, path, args);
}

// What a switch left as it was in the files it should have changed: paths it changes that had no status row before it
// and have one now (git couldn't unlink or create them and still ended with 0), submodules apart: git never moves those.
async function leftBehind(root, from, to, before, after) {
  if (!from || from === to) return { files: [], subs: [] };
  const d = await read(root, null, ["diff", "--name-only", "-z", "--no-renames", from, to, "--"]);
  if (d.code !== 0) return { files: [], subs: [] };
  const changed = new Set(d.stdout.split("\0").filter(Boolean)), had = new Set(before.rows.flatMap(ops.pathsOf));
  const rows = after.rows.filter((x) => ops.pathsOf(x).some((f) => changed.has(f) && !had.has(f)));
  return { files: rows.filter((x) => !x.sub).map((x) => x.path), subs: rows.filter((x) => x.sub).map((x) => x.path) };
}

// The switch and its outcome, read from the repository after it: Checkout, and a new branch made with a switch.
// req: {root, name (where it goes), branch and head (as shown), tip (where name was shown)}; args: the git switch.
// extra: the environment of the git call (its language, for a caller that reads its words).
export async function switched(req, lock, path, args, extra = undefined) {
  const root = req.root, name = req.name;
  const unsaved = unsavedIn(root);
  if (unsaved.length) return { ok: false, output: `Not switched: unsaved edits in the ${unsavedPlace(unsaved)} (${unsaved.map((u) => u.file).join(", ")}). Save or close them first.` };

  // The files as git starts: a half switch is told against this, not against what the confirmation showed.
  const base = await ops.readStatus(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (base.error) return { ok: false, output: `Not switched: the repository can't be read (${base.error}).` };
  let r = null, error = null;
  try { r = await ops.gitw(path, root, args, lock, undefined, extra); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? ops.joined(r) : "", error ?? ""].filter(Boolean).join("\n");
  const after = await ops.readStatus(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (after.error) return { ok: false, state: "unknown", output: `Whether it switched is unknown: the repository can't be read (${after.error}).\n${output}`.trim() };
  const prev = req.branch ?? `detached HEAD (${short(req.head)})`;
  const back = req.branch ? `To go back: Checkout ${req.branch}.` : `HEAD was detached at ${short(req.head)}: the reflog keeps it.`;
  const branch = after.head.branch, head = after.head.oid;

  if (branch === name) {
    const notes = [], left = await leftBehind(root, base.head.oid, head, base, after);
    if (left.files.length) notes.push(`Careful: git couldn't write these files, and they are still as before the switch: ${few(left.files)}. They show as changes now, but they aren't yours: git's output says why (a folder without write access?).`);
    if (error || r.code !== 0) notes.push(`Switched, but git ended with ${error ? `an error (${error})` : `exit ${r.code}`}: most likely the post-checkout hook failed. Its output is below.`);
    if (head !== req.tip) notes.push(`Careful: ${name} is ${short(head)}, not ${short(req.tip)} as shown: it moved while switching.`);
    const subs = left.subs.map((s) => `Submodule ${s} is still at its old commit: git submodule update moves it.`);
    return { ok: true, state: notes.length ? "warning" : "ok", switched: name, hint: back, left: left.files,
      ...(left.files.length ? { title: `Switched to ${name}, but ${left.files.length} file(s) weren't written` } : {}), output: [...notes, ...subs, output].filter(Boolean).join("\n") };
  }
  const stayed = req.branch ? branch === req.branch : !branch;
  if (stayed) {
    if (error) return { ok: false, state: "unknown", hint: `Whether git finished is unknown: it was cut off (${error}). ${prev} is still current for now: look at the files before Checkout again.`, output };
    // A commit made meanwhile changes the list by itself: its files don't count as touched by the switch.
    const moved = head === base.head.oid ? "" : ` HEAD moved meanwhile: ${short(base.head.oid)} -> ${short(head)}, a commit made while switching.`;
    let skip = new Set();
    if (moved) {
      const d = await read(root, null, ["diff", "--name-only", "-z", "--no-renames", base.head.oid, head, "--"]).catch(() => null);
      if (d?.code !== 0) return { ok: false, state: "unknown", hint: `Not switched: ${prev} is still current.${moved} Whether the switch touched files can't be told: see git's output.`, output };
      skip = new Set(d.stdout.split("\0").filter(Boolean));
    }
    const counts = (x) => !ops.pathsOf(x).some((f) => skip.has(f));
    const before = new Set(statusLines(base.rows)), changed = after.rows.filter((x) => counts(x) && !before.has(`${x.xy} ${x.key}`)).map((x) => x.path);
    const listed = new Set(statusLines(after.rows)), dropped = base.rows.filter((x) => counts(x) && !listed.has(`${x.xy} ${x.key}`)).map((x) => x.path);
    const touched = [...new Set([...changed, ...dropped])];
    if (!touched.length) {
      const way = ops.inTheWay(r?.stderr ?? "", `in ${name}`);
      return { ok: false, refused: true, hint: `Not switched, nothing was changed${way ? `: ${way}` : ""}.${moved}`, output: output || `git switch failed (exit ${r?.code})` };
    }
    const few = touched.length > 12 ? `${touched.slice(0, 12).join(", ")} and ${touched.length - 12} more` : touched.join(", ");
    return { ok: false, state: "failed", hint: `Careful: the switch stopped halfway. ${prev} is still the current branch, but it changed these files: ${few}. Your own uncommitted edits were not overwritten: git checks them before it starts.${moved} Fix the cause in git's output and Checkout again, or hand it to an agent.`, output };
  }
  return { ok: true, state: "warning", switched: branch, hint: back,
    output: [`The switch to ${name} ran, and then HEAD went on to ${branch ?? `a detached ${short(head)}`}: the post-checkout hook moved it.`, output].filter(Boolean).join("\n") };
}
