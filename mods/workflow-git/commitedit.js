// What the Log view's menu does to the last commit of the current branch: Undo commit (and Redo), Amend (and Undo
// amend). Only a commit no server may have: the others need a force push. Every move is `update-ref HEAD <new> <old>`:
// git checks the old value itself and moves the branch HEAD is on at that moment, so an agent's switch meanwhile can't
// make it move another tip. The index and the files stay as they are; what moved is read from the refs after it.
import * as ops from "./gitops.js";
import { UNMERGED_WHY } from "./git.js";
import { pathStates, scratch } from "./stash.js";

const { read, text, lines, short, joined, SEP } = ops;
const few = (list, n = 6) => list.length > n ? `${list.slice(0, n).join(", ")} and ${list.length - n} more` : list.join(", ");
const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const tipOf = async (root, ref) => text(await read(root, null, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])) || null;
const treeOf = async (root, sha) => text(await read(root, null, ["rev-parse", "--verify", "-q", `${sha}^{tree}`])) || null;
// The command that puts a ref back, for the result: the branch by its full name, a detached HEAD as HEAD.
export const backCommand = (branch, to, from) => `git update-ref ${branch ? quote(`refs/heads/${branch}`) : "HEAD"} ${to} ${from}`;

async function agentsNow(root, anyway) {
  if (anyway) return null;
  const a = await ops.agentsIn(root);
  return a.length ? `an agent started working here: ${a.map((x) => x.tab).join(", ")}` : null;
}
async function agentsWarn(root, tail = "It may change files while this runs.") {
  const a = await ops.agentsIn(root);
  return a.length ? [{ agents: true, text: `An agent is working in this repository: ${a.map((x) => `${x.tab} (${x.status})`).join(", ")}. ${tail}` }] : [];
}

// {parents, author, email, date, subject, message} of a commit; message is %B as git keeps it.
async function facts(root, sha) {
  const r = await read(root, null, ["log", "-1", "--no-show-signature", `--format=%P${SEP}%an${SEP}%ae${SEP}%ad${SEP}%s${SEP}%B`, sha, "--"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git log ended with exit ${r.code}`);
  const [parents, author, email, date, subject, ...rest] = r.stdout.split(SEP);
  return { parents: parents.trim() ? parents.trim().split(" ") : [], author, email, date, subject, message: rest.join(SEP).replace(/\n+$/, "") };
}

// The files a commit changed, both names of a rename.
async function changedPaths(root, from, to) {
  const r = await read(root, null, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--no-commit-id", from, to]);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
}

// Other branches, tags and other worktrees' detached HEADs that have the commit: they keep it whatever happens here.
export async function holders(root, sha, branch) {
  const r = await read(root, null, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads", "refs/tags"]);
  const out = lines(r.stdout).filter((x) => x !== `refs/heads/${branch}`).map((x) => x.startsWith("refs/tags/") ? `tag ${x.slice(10)}` : x.slice(11));
  const wt = await read(root, null, ["worktree", "list", "--porcelain", "-z"]);
  let at = null;
  for (const e of [...wt.stdout.split("\0"), ""]) {
    if (e.startsWith("worktree ")) at = { path: e.slice(9), head: null, detached: false };
    else if (at && e.startsWith("HEAD ")) at.head = e.slice(5);
    else if (at && e === "detached") at.detached = true;
    else if (!e && at) {
      if (at.detached && at.head && (await read(root, null, ["merge-base", "--is-ancestor", sha, at.head])).code === 0) out.push(`the detached HEAD of ${at.path}`);
      at = null;
    }
  }
  return out;
}

// Why the commit isn't the last one of the current branch now, or null. Its parents aren't known here.
function lastWhy(snap, sha) {
  if (!snap.branch) return "HEAD isn't on a branch (detached)";
  if (snap.head !== sha) return `it isn't the tip of ${snap.branch} any more`;
  if (snap.stop) return `a ${snap.stop} is in progress here`;
  if (snap.rows.some((r) => r.kind === "conflict")) return "there are unmerged files here: resolve them in the Commit view first";
  return null;
}

// What the last look under the lock finds changed, as a sentence, or null. want: {common, branch, sha}.
async function movedSince(root, now, want, anyway) {
  const out = [];
  if (now.common !== want.common) out.push("another repository is at this path");
  if (now.branch !== want.branch) out.push(`branch ${want.branch ?? "(detached)"} -> ${now.branch ?? "(detached)"}`);
  else if (now.head !== want.sha) out.push(`${want.branch ?? "HEAD"} ${short(want.sha)} -> ${short(now.head)}`);
  const a = await agentsNow(root, anyway);
  if (a) out.push(a);
  return out.length ? out.join("; ") : null;
}

// HEAD after a move: {branch (null: detached), sha}, or null when it can't be read.
async function headNow(root) {
  const sym = await read(root, null, ["symbolic-ref", "-q", "HEAD"]);
  if (sym.code !== 0 && sym.code !== 1) return null;
  return { branch: sym.code === 0 ? sym.stdout.trim().replace(/^refs\/heads\//, "") : null, sha: await tipOf(root, "HEAD") };
}

// HEAD from `from` to `to`, whatever it is on; then which ref took the move: moved is the branch (null: a detached HEAD),
// undefined when nothing moved; unknown when that can't be told.
async function moveHead(root, lock, { branch, from, to, why }) {
  const path = await ops.loginPath();
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["update-ref", "-m", why, "HEAD", to, from], lock); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const head = await headNow(root).catch(() => null);
  if (!head) return { unknown: true, output };
  if (branch && await tipOf(root, `refs/heads/${branch}`) === to) return { moved: branch, head, output };
  if (!error && r.code === 0 && head.sha === to) return { moved: head.branch, head, output };
  return { unknown: Boolean(error) || r?.code === 0, head, output };
}

const where = (head) => head ? `HEAD is ${head.branch ? `on ${head.branch}` : "detached"} at ${short(head.sha)} now` : "the repository can't be read now";

// What a move ended with, for the result. words: {done (title when the branch moved), what ("Undo of 1a2b3c4d")}.
function told(req, m, words) {
  const exp = req.branch;
  if (m.moved === exp) return { ok: true, state: "ok", title: words.done, output: m.output };
  if (m.moved === null) return { ok: true, state: "warning", title: `The branch wasn't moved; the detached HEAD is now at ${short(words.to)}`,
    output: [`HEAD was detached on the same commit right before the move: it moved, ${exp} is still at ${short(words.from)}.`, m.output].filter(Boolean).join("\n") };
  if (m.moved !== undefined) return { ok: true, state: "warning", title: `Careful: ${m.moved} was moved to ${short(words.to)}, not ${exp ?? "the detached HEAD"}`,
    output: [`HEAD was switched to ${m.moved} (on the same commit) right before the move: ${m.moved} moved, ${exp ?? "the detached HEAD"} is still at ${short(words.from)}.`, m.output].filter(Boolean).join("\n") };
  if (m.unknown) return { ok: false, state: "unknown", title: `${words.what}: outcome unknown`, hint: `${where(m.head)}: look before doing it again.`, output: m.output };
  return { ok: false, state: "failed", title: `Not done: ${words.what}`, hint: `Nothing was moved: ${where(m.head)}.`, output: m.output || "git update-ref failed" };
}

// ---- Undo commit and Redo

// snap: the tab's snapshot, with key.
export async function prepareUndo(snap, sha) {
  const root = snap.root, last = lastWhy(snap, sha);
  if (last) return { ok: false, why: last };
  const c = await facts(root, sha);
  if (c.parents.length !== 1) return { ok: false, why: c.parents.length ? "it is a merge commit" : "it is the first commit of the repository" };
  const server = await ops.serverWhy(root, snap.key, snap.branch, sha);
  if (server) return { ok: false, why: server };
  const parent = c.parents[0], p = await facts(root, parent);
  return { ok: true, warnings: await agentsWarn(root, `Its next "git add" and commit may take the undone changes into its own commit.`),
    plan: { root, key: snap.key, common: snap.common, branch: snap.branch, sha, parent, subject: c.subject, author: c.author, parentSubject: p.subject,
      mine: ops.lastCommit(snap.key, snap.branch)?.sha === sha, holders: await holders(root, sha, snap.branch) } };
}

export function describeUndo(p, repoName) {
  const out = [`${p.branch} goes back to ${short(p.parent)}  ${p.parentSubject}.`,
    `${short(p.sha)}  ${p.subject} leaves the branch. Its changes stay in the files and in the index (staged); nothing else is touched.`];
  if (!p.mine) out.push({ text: `It wasn't made in this tab: ${p.author} made it (an agent or a terminal).`, warn: true });
  if (p.holders.length) out.push(`It stays in ${few(p.holders)}.`);
  out.push("The result has Redo and a command to put it back.");
  return { title: `${repoName}: undo commit ${short(p.sha)}`, ok: "Undo commit", lines: out };
}

// req: {root, key, common, branch, sha, parent, anyway}
export async function undoCommit(req, lock) {
  const root = req.root;
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not undone: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not undone: a ${now.stop} is in progress here.` };
  if (now.rows.some((r) => r.kind === "conflict")) return { ok: false, output: `Not undone: ${UNMERGED_WHY}.` };
  const moved = await movedSince(root, now, req, req.anyway);
  if (moved) return { ok: false, moved: true, output: `Not undone: the repository changed since you looked (${moved}).` };
  const server = await ops.serverWhy(root, req.key, req.branch, req.sha);
  if (server) return { ok: false, output: `Not undone: ${short(req.sha)}: ${server}.` };
  const c = await facts(root, req.sha), paths = await changedPaths(root, req.parent, req.sha), mine = ops.lastCommit(req.key, req.branch);
  const m = await moveHead(root, lock, { branch: req.branch, from: req.sha, to: req.parent, why: "Herdr Git tab: undo commit" });
  const res = told(req, m, { done: `Undone: ${req.branch} is back at ${short(req.parent)}`, what: `Undo of ${short(req.sha)}`, from: req.sha, to: req.parent });
  if (m.moved === undefined) return res;
  const record = m.moved === req.branch && mine?.sha === req.sha ? mine : null;
  if (record) ops.setLastCommit(req.key, req.branch, null);
  return { ...res, hint: `To go back: Redo, or in a terminal: ${backCommand(m.moved, req.sha, req.parent)}`,
    undone: { branch: m.moved, sha: req.sha, parent: req.parent, message: c.message, paths, commit: record } };
}

// The undone commit back on its branch. req: {root, key, common, branch, sha, parent, commit, anyway}
export async function redo(req, lock) {
  const root = req.root;
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not redone: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not redone: a ${now.stop} is in progress here.` };
  if (now.rows.some((r) => r.kind === "conflict")) return { ok: false, output: `Not redone: ${UNMERGED_WHY}.` };
  const moved = await movedSince(root, now, { ...req, sha: req.parent }, req.anyway);
  if (moved) return { ok: false, moved: true, output: `Not redone: the repository changed since the undo (${moved}).` };
  if ((await read(root, null, ["cat-file", "-e", `${req.sha}^{commit}`])).code !== 0) return { ok: false, output: `Not redone: git no longer has ${req.sha}.` };
  const m = await moveHead(root, lock, { branch: req.branch, from: req.parent, to: req.sha, why: "Herdr Git tab: redo commit" });
  const res = told(req, m, { done: `Redone: ${req.branch ?? "HEAD"} is at ${short(req.sha)} again`, what: `Redo of ${short(req.sha)}`, from: req.parent, to: req.sha });
  if (m.moved === undefined) return res;
  if (m.moved === req.branch && req.commit) ops.setLastCommit(req.key, req.branch, req.commit);
  return { ...res, hint: "To take it back again: Undo commit in its menu in the Log.", redone: { branch: m.moved, sha: req.sha } };
}

// ---- Amend

// The target of Amend, read when the mode starts: refused for what Amend doesn't do.
export async function prepareAmend(snap, sha) {
  const root = snap.root, last = lastWhy(snap, sha);
  if (last) return { ok: false, why: last };
  const c = await facts(root, sha);
  if (c.parents.length !== 1) return { ok: false, why: c.parents.length ? "it is a merge commit" : "it is the first commit of the repository" };
  const parent = c.parents[0];
  if (await treeOf(root, sha) === await treeOf(root, parent)) return { ok: false, why: "it changes no files: an empty commit isn't amended here. Undo it instead" };
  const server = await ops.serverWhy(root, snap.key, snap.branch, sha);
  if (server) return { ok: false, why: server };
  return { ok: true, target: { root, key: snap.key, common: snap.common, branch: snap.branch, sha, parent, subject: c.subject, message: c.message } };
}

// The tree a commit of `paths` as they are on disk onto `sha` would have: what `commit --amend --only` writes.
async function treeWith(root, sha, paths) {
  return scratch(root, null, async (git) => {
    const rt = await git(["read-tree", sha]);
    if (rt.code !== 0) throw new Error(rt.stderr.trim() || "git read-tree failed");
    for (let i = 0; i < paths.length; i += 300) {
      const u = await git(["--literal-pathspecs", "update-index", "--add", "--remove", "--", ...paths.slice(i, i + 300)]);
      if (u.code !== 0) throw new Error(u.stderr.trim() || "git update-index failed");
    }
    const w = await git(["write-tree"]);
    if (w.code !== 0) throw new Error(w.stderr.trim() || "git write-tree failed");
    return w.stdout.trim();
  });
}
const EMPTY = "the commit would be empty: Undo it instead";
async function emptyWhy(root, target, paths) {
  return await treeWith(root, target.sha, paths) === await treeOf(root, target.parent) ? EMPTY : null;
}

// What the confirmation shows, bound to the ticked files' state now. t: the mode's target; text: the message in the field.
export async function prepareAmendRun(snap, t, rows, text) {
  const root = snap.root;
  if (snap.common !== t.common) return { ok: false, why: "another repository is at this path" };
  if (snap.branch !== t.branch) return { ok: false, why: `the branch changed: ${t.branch} -> ${snap.branch ?? "(detached)"}` };
  const last = lastWhy(snap, t.sha);
  if (last) return { ok: false, why: last };
  const server = await ops.serverWhy(root, t.key, t.branch, t.sha);
  if (server) return { ok: false, why: server };
  const ticked = await ops.tickedWhy(root, rows, snap.rows);
  if (ticked) return { ok: false, why: ticked };
  const paths = rows.flatMap(ops.pathsOf), empty = await emptyWhy(root, t, paths);
  if (empty) return { ok: false, why: empty };
  const c = await facts(root, t.sha);
  return { ok: true, warnings: paths.length ? await ops.warnings(root) : await agentsWarn(root), plan: { ...t, message: c.message, text, rows, paths, states: (await pathStates(root, paths)).states,
    author: `${c.author} <${c.email}>`, date: c.date, holders: await holders(root, t.sha, t.branch) } };
}

const shown = (m) => m.split("\n").slice(0, 8).map((l) => `    ${l}`);

export function describeAmend(p, repoName) {
  const out = [`${short(p.sha)}  ${p.subject} on ${p.branch} is replaced by a new commit with the same parent.`];
  if (ops.tidy(p.text) !== ops.tidy(p.message)) out.push("The message before:", ...shown(ops.tidy(p.message)), "and after:", ...shown(ops.tidy(p.text)));
  else out.push("The message stays the same.");
  out.push(p.rows.length ? "The ticked files go into it as they are on disk now; the rest of the index stays out." : "No files are added: only the message changes.");
  out.push(`The author (${p.author}) and the author date (${p.date}) stay.`, "Your hooks (pre-commit, commit-msg) run as for a commit.");
  if (p.holders.length) out.push({ text: `${few(p.holders)} keep the old commit: they don't move.`, warn: true });
  out.push("The result has Undo amend: the branch goes back to the old commit, what was added stays staged.");
  return { title: `${repoName}: amend ${short(p.sha)}`, ok: "Amend", lines: out,
    listTitle: p.rows.length ? "Added to the commit:" : null, list: p.rows.map((r) => ({ text: r.orig ? `${r.orig} -> ${r.path}` : r.path })), more: 0 };
}

// The new commit at the branch's tip: {sha, message} if it is there with the old parent, else null.
async function amendedTo(root, req) {
  const tip = await tipOf(root, `refs/heads/${req.branch}`);
  if (!tip || tip === req.sha) return null;
  const c = await facts(root, tip).catch(() => null);
  return c && c.parents.length === 1 && c.parents[0] === req.parent ? { sha: tip, message: c.message } : null;
}

// git's own refusal of an amend that would leave the commit empty: its advice and status aren't for here.
const GIT_EMPTY = /would make\s+it empty/;
const LOCALE = ["LC_ALL=en_US.UTF-8"];

// req: the plan + {anyway}
export async function amend(req, lock) {
  const path = await ops.loginPath(), root = req.root;
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not amended: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not amended: a ${now.stop} is in progress here.` };
  const moved = await movedSince(root, now, req, req.anyway);
  if (moved) return { ok: false, moved: true, output: `Not amended: the repository changed since you looked (${moved}).` };
  const server = await ops.serverWhy(root, req.key, req.branch, req.sha);
  if (server) return { ok: false, output: `Not amended: ${short(req.sha)}: ${server}.` };
  const st = (await pathStates(root, req.paths)).states, changed = req.paths.filter((x) => st[x] !== req.states[x]);
  if (changed.length) return { ok: false, moved: true, output: `Not amended: changed since you looked: ${few(changed, 12)}.` };
  const ticked = await ops.tickedWhy(root, req.rows, now.rows);
  if (ticked) return { ok: false, output: `Not amended: ${ticked}.` };
  if (await emptyWhy(root, req, req.paths)) return { ok: false, output: `Not amended: ${EMPTY}.` };
  const { fresh, why } = await ops.intendNew(path, req, lock);
  if (why) return { ok: false, output: `Not amended: ${why}` };
  const mine = ops.lastCommit(req.key, req.branch);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["--literal-pathspecs", "commit", "--amend", "--only", "--cleanup=whitespace", `--message=${req.text}`, ...(req.paths.length ? ["--", ...req.paths] : [])], lock, undefined, LOCALE); }
  catch (e) { error = String(e?.message ?? e); }
  const output = r ? joined(r) : "", made = await amendedTo(root, req).catch(() => null);
  if (made) {
    const record = mine?.sha === req.sha ? mine : null;
    if (record) ops.setLastCommit(req.key, req.branch, null);
    const notes = [];
    if (ops.tidy(made.message) !== ops.tidy(req.text)) notes.push(`Careful: the message isn't the one you wrote (a commit-msg hook changed it?). It is:\n${made.message}`);
    if (error || r.code !== 0) notes.push(`git ended with ${error ? `an error (${error})` : `exit ${r.code}`} after the commit was made. Its output is below.`);
    return { ok: true, state: notes.length ? "warning" : "ok", title: `Amended: ${short(req.sha)} -> ${short(made.sha)}`,
      hint: `To go back: Undo amend, or in a terminal: ${backCommand(req.branch, req.sha, made.sha)}`, output: [...notes, output].filter(Boolean).join("\n"),
      amended: { branch: req.branch, old: req.sha, new: made.sha, parent: req.parent, commit: record } };
  }
  const head = await headNow(root).catch(() => null);
  if (error || head?.sha !== req.sha) return { ok: false, state: "unknown", title: `Amend of ${short(req.sha)}: outcome unknown`,
    hint: `${where(head)}. Nothing was undone: look at the branch before doing it again.`, output: [error ? `The commit was cut off: ${error}` : "", output].filter(Boolean).join("\n") };
  const left = await ops.takeBackIntent(path, root, fresh, lock);
  if (GIT_EMPTY.test(output)) return { ok: false, refused: true, output: `Not amended: ${EMPTY}.${left}` };
  return { ok: false, refused: true, output: `${output || `git commit failed (exit ${r.code})`}${left}` };
}

// The branch back on the commit Amend replaced. req: {root, key, common, branch, old, new, commit, anyway}
export async function undoAmend(req, lock) {
  const root = req.root;
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not undone: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not undone: a ${now.stop} is in progress here.` };
  if (now.rows.some((r) => r.kind === "conflict")) return { ok: false, output: `Not undone: ${UNMERGED_WHY}.` };
  const moved = await movedSince(root, now, { ...req, sha: req.new }, req.anyway);
  if (moved) return { ok: false, moved: true, output: `Not undone: the repository changed since the amend (${moved}).` };
  const server = await ops.serverWhy(root, req.key, req.branch, req.new);
  if (server) return { ok: false, output: `Not undone: ${short(req.new)}: ${server}.` };
  if ((await read(root, null, ["cat-file", "-e", `${req.old}^{commit}`])).code !== 0) return { ok: false, output: `Not undone: git no longer has ${req.old}.` };
  const m = await moveHead(root, lock, { branch: req.branch, from: req.new, to: req.old, why: "Herdr Git tab: undo amend" });
  const res = told(req, m, { done: `Amend undone: ${req.branch} is back at ${short(req.old)}`, what: `Undo amend of ${short(req.new)}`, from: req.new, to: req.old });
  if (m.moved === undefined) return res;
  if (m.moved === req.branch && req.commit) ops.setLastCommit(req.key, req.branch, req.commit);
  return { ...res, hint: `The index and the files weren't touched: what the amend added is staged now. To go back: ${backCommand(m.moved, req.new, req.old)}` };
}
