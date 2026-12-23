// New, renamed and deleted local branches from the Log view's tree, and Restore of a deleted one. A name is checked as
// git will read it later, letter case always folded: on this Mac a packed and a loose ref of names that differ only in
// case are one file, and git loses both of such a pair. Every write goes by sha and full name; its outcome is read from
// the refs after it.
import * as ops from "./gitops.js";
import * as branchops from "./branchops.js";
import { refLabel } from "./history.js";

const { read, text, lines, short, joined, SEP } = ops;
const LOCALE = ["LC_ALL=en_US.UTF-8"];
const SHOWN = 10;
const few = (list, n = 12) => list.length > n ? `${list.slice(0, n).join(", ")} and ${list.length - n} more` : list.join(", ");
export const fold = branchops.fold;
const isCurrent = (name, branch) => branch != null && fold(name) === fold(branch);
const placed = (made, name) => made === name ? [] : [`Careful: git put it as ${made}: a folder in other letter case appeared meanwhile.`];
const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
export const backCommand = (b) => `git branch --no-track -- ${quote(b.name)} ${b.sha}`;
const remoteOf = (name, remotes) => remotes.filter((r) => name.startsWith(r + "/")).sort((a, b) => b.length - a.length)[0] ?? null;
const tipOf = async (root, ref) => text(await read(root, null, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])) || null;
const subjectOf = async (root, sha) => text(await read(root, null, ["log", "-1", "--no-show-signature", "--format=%s", sha, "--"]));

// ---- What a name is checked against: every branch, server branch and tag here, and where a branch without upstream pushes

export async function readNames(root) {
  const r = await read(root, null, ["for-each-ref", `--format=%(refname)${SEP}%(objectname)${SEP}%(symref)${SEP}%(upstream)${SEP}%(upstream:track)`, "refs/heads", "refs/remotes", "refs/tags"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git for-each-ref failed");
  const remotes = lines((await read(root, null, ["remote"])).stdout), heads = [], servers = [], tags = [];
  const wts = branchops.parseWorktrees((await read(root, null, ["worktree", "list", "--porcelain", "-z"])).stdout);
  for (const l of lines(r.stdout)) {
    const [ref, sha, symref, upstream, track] = l.split(SEP);
    if (ref.startsWith("refs/heads/")) heads.push({ name: ref.slice(11), ref, sha, symref: symref || null, upstream: upstream || null, gone: /gone/.test(track ?? ""), ...branchops.checkedOut(wts, ref) });
    else if (ref.startsWith("refs/tags/")) tags.push(ref.slice(10));
    else {
      const full = ref.slice("refs/remotes/".length), remote = remoteOf(full, remotes);
      if (remote && full !== `${remote}/HEAD`) servers.push({ remote, name: full.slice(remote.length + 1), ref });
    }
  }
  const push = new Map(), c = await read(root, null, ["config", "-z", "--get-regexp", "^branch\\..*\\.pushremote$"]);
  for (const e of c.stdout.split("\0")) { const nl = e.indexOf("\n"); if (nl > 0) push.set(e.slice("branch.".length, nl - ".pushremote".length), e.slice(nl + 1)); }
  const pushDefault = text(await read(root, null, ["config", "--get", "remote.pushDefault"])) || null;
  return { heads, servers, tags, remotes, push, pushDefault };
}

// The remote a branch without upstream pushes to, as readSync picks it. owner: whose branch.<name>.pushRemote counts.
const pushTarget = (names, owner) => names.push.get(owner) || names.pushDefault || (names.remotes.length === 1 ? names.remotes[0] : names.remotes.includes("origin") ? "origin" : null);

// Why the name can't be taken, from what git itself says: {why}.
async function formatWhy(root, name) {
  const r = await read(root, null, ["check-ref-format", "--branch", name]);
  if (r.code !== 0) return `git doesn't take "${name}" as a branch name: no spaces or ~ ^ : ? * [ \\, no .. or //, not starting with - or ending with . or .lock`;
  if (r.stdout.trim() !== name) return `git reads "${name}" as ${r.stdout.trim()}, a branch you were on before: pick another`;
  return null;
}

// Where a name would go among the branch names here, letter case folded as this Mac's disk does it: why not, or null.
// now: said of a name taken since (Restore); folders: the names whose folders count (a rename's own one too).
export function placeWhy(heads, name, now = false, folders = heads) {
  const f = fold(name), has = now ? "exists now" : "already exists";
  const same = heads.find((x) => fold(x) === f);
  if (same) return same === name ? `${name} ${has}` : `${same} ${has}: on this Mac names that differ only in letter case are one branch`;
  const nest = heads.find((x) => fold(x).startsWith(f + "/") || f.startsWith(fold(x) + "/"));
  if (nest) return `${nest} exists${now ? " now" : ""}: git can't keep both ${nest} and ${name}`;
  const parts = name.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/"), other = folders.filter((x) => x.split("/").length > i).map((x) => x.split("/").slice(0, i).join("/")).find((x) => x !== dir && fold(x) === fold(dir));
    if (other) return `The folder ${other}/ is there in other letter case: on this Mac git would put the branch into it. Write ${other}/${parts.slice(i).join("/")}`;
  }
  return null;
}

// Names git keeps for itself: in a branch's name, in any letter case, every command that reads them calls them ambiguous.
const OWN = ["head", "orig_head", "fetch_head", "merge_head", "cherry_pick_head", "revert_head", "bisect_head", "auto_merge"];

// {why} or {why: null, warn, own}: own, the name of the branch's own upstream (a rename may take it).
// how: {old, upstream} for a rename.
export async function checkName(root, raw, names, { old = null, upstream = null } = {}) {
  const name = raw.normalize("NFC");
  if (!name) return { why: "Type a name" };
  if (old !== null && name === old) return { why: "It has this name already" };
  if (old !== null && fold(name) === fold(old)) return { why: "Only the letter case differs: rename it in a terminal" };
  if (name.includes("@{")) return { why: "@{ makes git read the name as a past position of a branch: pick another" };
  const format = await formatWhy(root, name);
  if (format) return { why: format };
  if (name === "@") return { why: "git reads @ as HEAD: a branch named @ can't be checked out. Pick another" };
  if (OWN.includes(fold(name))) return { why: `git keeps ${name.toUpperCase()} for itself: a branch named so makes every command that reads it ambiguous. Pick another` };
  const remote = names.remotes.find((r) => fold(r) === fold(name));
  if (remote) return { why: `${remote} is a remote's name: git would read ${name} as that server's default branch. Pick another` };
  const pre = /^(refs|heads|remotes|tags)\//i.exec(name);
  if (pre) return { why: `git reads a name starting with ${pre[0]} as another ref: pick another` };
  if (/^[0-9a-f]{4,40}$/i.test(name)) return { why: "git reads 4 to 40 hex digits as a commit hash: pick another" };
  const all = names.heads.map((b) => b.name), f = fold(name), place = placeWhy(all.filter((x) => x !== old), name, false, all);
  if (place) return { why: place };
  const rem = names.remotes.find((r) => f.startsWith(fold(r) + "/"));
  if (rem) return { why: `A name starting with ${rem}/ reads as a branch of the server ${rem}: Publish would break. Pick another` };
  const tag = names.tags.find((t) => fold(t) === f);
  if (tag) return { why: `The tag ${tag} has this name: git would call it ambiguous at every command. Pick another` };
  const up = upstream ? names.servers.find((s) => s.ref === upstream) : null, own = Boolean(up) && up.name === name;
  const target = pushTarget(names, old ?? name), there = names.servers.filter((s) => fold(s.name) === f && s.ref !== up?.ref);
  const hit = there.find((s) => s.remote === target);
  if (hit && !own) return { why: `${hit.remote}/${hit.name} exists on the server: Checkout it in the tree, or pick another name` };
  const fork = there.filter((s) => s.remote !== target);
  return { why: null, own, warn: fork.length ? `${fork.map((s) => `${s.remote}/${s.name}`).join(", ")} exists too: this branch won't follow it` : null };
}

// What makes a rename or delete of this branch go wrong in git itself, or null.
function shapeWhy(names, b, action) {
  const verb = action === "rename" ? "rename" : "delete";
  if (b.as) return `${b.worktree ? `HEAD in ${b.worktree}` : "HEAD"} names ${b.name} as ${b.as} (other letter case): git would leave that HEAD on no branch. Switch it to another branch first`;
  if (b.symref) return `${b.name} is a link to ${refLabel(b.symref)} (a symbolic ref): ${verb} it in a terminal`;
  const link = names.heads.find((x) => x.symref === b.ref);
  if (link) return `${link.name} is a link to ${b.name} (a symbolic ref) and would point at nothing: ${verb} it in a terminal`;
  const pair = names.heads.find((x) => x !== b && fold(x.name) === fold(b.name));
  if (pair) return action === "rename" ? `another branch, ${pair.name}, differs only in case: git on this Mac would lose both in a rename. Rename in a terminal`
    : "another branch differs only in case: git on this Mac would delete both. In a terminal: git pack-refs --all, then delete one";
  return null;
}

const followersOf = (names, b) => names.heads.filter((x) => x.upstream === b.ref).map((x) => x.name);
const agentsWarn = async (root) => (await ops.warnings(root)).filter((w) => w.agents);
async function agentsNow(root, anyway) {
  if (anyway) return null;
  const a = await ops.agentsIn(root);
  return a.length ? `an agent started working here: ${a.map((x) => x.tab).join(", ")}` : null;
}

// ---- New branch

// From the pick: a local branch (the current one counts as HEAD: no start point), a server branch, HEAD, or a commit of
// the log by sha (HEAD's own counts as HEAD). snap: the tab's snapshot, with key.
export async function prepareCreate(snap, sel) {
  const root = snap.root, names = await readNames(root);
  const head = sel.kind === "head" || (sel.kind === "local" && isCurrent(sel.name, snap.branch)) || (sel.kind === "commit" && sel.sha === snap.head);
  const ref = head ? "HEAD" : sel.ref, tip = await tipOf(root, ref);
  if (!tip) return { ok: false, why: `${sel.label} is gone` };
  if (head && tip !== snap.head) return { ok: false, why: "HEAD moved: look again" };
  const label = head ? (snap.branch ? `HEAD (${snap.branch})` : `HEAD (detached at ${short(tip)})`) : sel.label;
  // A switch away from a detached HEAD loses its commits that no branch keeps; a new branch from one of them keeps it and what is under it.
  const lost = !head && !snap.branch ? await branchops.detachedLost(root, sel.kind === "commit" ? tip : null) : null;
  return { ok: true, warnings: await agentsWarn(root), plan: { root, key: snap.key, common: snap.common, branch: snap.branch, head: snap.head, stop: snap.stop, rows: snap.rows,
    from: { ref, label, head }, tip, subject: await subjectOf(root, tip), lost, names } };
}

// name: what is typed now (the lines name it).
export function describeCreate(p, repoName, name = "") {
  const n = name || "the new branch", where = p.branch ?? `detached HEAD (${short(p.head)})`;
  const top = [`${n} starts at ${short(p.tip)}  ${p.subject}, from ${p.from.label}.`, "It follows no server branch: its first Push publishes it under its own name."];
  const stay = [...top, `Only makes the branch: you stay on ${where}, the files don't change.`];
  let go;
  if (p.from.head) go = { lines: [...top, `Switches to it: the files don't change, uncommitted changes stay as they are.${p.branch ? "" : " The commits of this detached HEAD get a branch."}`], danger: false, listTitle: null, list: [], more: 0 };
  else { const along = branchops.switchLines(p); go = { ...along, lines: [...top, `${where} -> ${n}, as Checkout does it:`, ...along.lines] }; }
  return { title: `${repoName}: new branch from ${p.from.label}`, ok: "Create", lines: stay, listTitle: null, list: [], more: 0,
    tick: { label: "Switch to it", on: true, with: { ...go, ok: "Create and switch" } } };
}

// What moved since the confirmation, as a sentence, or null. switch: HEAD and the branch must hold too.
async function createMoved(req, now, names) {
  const out = [], tip = await tipOf(req.root, req.from.ref);
  if (tip !== req.tip) out.push(`${req.from.label} ${short(req.tip)} -> ${short(tip)}`);
  if (req.switch) { const c = ops.changes(req, now); if (c) out.push(c); }
  const v = await checkName(req.root, req.name, names);
  if (v.why) out.push(v.why);
  const a = await agentsNow(req.root, req.anyway);
  if (a) out.push(a);
  return out.length ? out.join("; ") : null;
}

const backAfterCreate = (req, name) => !req.switch ? "To go back: Delete it in the tree."
  : req.branch ? `To go back: Checkout ${req.branch} and Delete ${name} in the tree.`
  : req.from.head ? `To go back: Checkout ${short(req.head)} (detached) and Delete ${name}; nothing was lost: the branch keeps those commits.`
  : `HEAD was detached at ${short(req.head)}: the reflog keeps it. To take the branch back: Delete ${name} in the tree.`;

// req: the plan + {name, switch, anyway (agents warned and confirmed)}
export async function create(req, lock) {
  const path = await ops.loginPath(), root = req.root, name = req.name.normalize("NFC");
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not created: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not created: a ${now.stop} is in progress here.` };
  const names = await readNames(root);
  const moved = await createMoved({ ...req, name }, now, names);
  if (moved) return { ok: false, moved: true, output: `Not created: the repository changed since you looked (${moved}).` };
  // undefined: the branches can't be read.
  const made = async () => { const n = await readNames(root).catch(() => null); return n ? n.heads.find((b) => fold(b.name) === fold(name)) ?? null : undefined; };
  const unread = (o) => ({ ok: false, state: "unknown", title: `${name}: whether it was made is unknown`, hint: "The branches can't be read now: look again.", output: o });
  // git refused: the name was taken between the check and the command, by someone else.
  const taken = (b, o) => ({ ok: false, state: "failed", title: `Not created: ${b.name} exists now`, hint: `Someone made it meanwhile, at ${short(b.sha)}: it is not yours.`, output: o });

  if (req.switch && !req.from.head) {
    const res = await branchops.switched({ ...req, name }, lock, path, ["switch", "--no-guess", "--no-overwrite-ignore", "--no-track", "-c", name, req.tip], LOCALE);
    if (res.switched === name) return { ...res, title: res.title ?? `Created ${name} at ${short(req.tip)}`, hint: backAfterCreate(req, name) };
    const b = await made();
    if (b === undefined) return unread(res.output);
    if (b && /already exists/.test(res.output ?? "")) return taken(b, res.output);
    return { ...res, title: b ? `Careful: ${name} was made at ${short(b.sha)}, but HEAD isn't on it` : `Not created: ${name}`,
      hint: [res.hint, b ? `Delete ${name} in the tree if you don't need it.` : ""].filter(Boolean).join(" ") || undefined };
  }

  const args = req.switch ? ["switch", "--no-guess", "--no-track", "-c", name] : ["branch", "--no-track", "--end-of-options", name, req.tip];
  let r = null, error = null;
  try { r = await ops.gitw(path, root, args, lock, undefined, LOCALE); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const b = await made(), st = req.switch ? await ops.readStatus(root, null).catch(() => null) : null;
  if (b === undefined) return unread(output);
  if (!b) return { ok: false, state: error ? "unknown" : "failed", title: `Not created: ${name}`, output: output || `git ended with exit ${r?.code}` };
  if (r && r.code !== 0 && /already exists/.test(output)) return taken(b, output);
  const notes = placed(b.name, name);
  if (b.sha !== req.tip) notes.push(`Careful: ${name} is at ${short(b.sha)}, not ${short(req.tip)} as shown: a commit was made meanwhile. The files didn't change.`);
  if (req.switch) {
    if (!st) return { ok: false, state: "unknown", title: `Created ${name} at ${short(b.sha)}; whether HEAD is on it is unknown`, hint: "The repository can't be read now: look again.", output };
    if (!isCurrent(name, st.head.branch)) return { ok: false, state: "warning", title: `Created ${name} at ${short(b.sha)}, but HEAD isn't on it`,
      hint: `HEAD is on ${st.head.branch ?? `a detached ${short(st.head.oid)}`}: the post-checkout hook moved it, or git stopped. Checkout ${name} in the tree.`, output };
    if (error || r.code !== 0) notes.push(`Switched, but git ended with ${error ? `an error (${error})` : `exit ${r.code}`}: most likely the post-checkout hook failed. Its output is below.`);
  } else if (error || r.code !== 0) notes.push(`Created, but git ended with ${error ? `an error (${error})` : `exit ${r.code}`}. Its output is below.`);
  return { ok: true, state: notes.length ? "warning" : "ok", title: `Created ${name} at ${short(b.sha)}`, hint: backAfterCreate(req, name),
    ...(req.switch ? { switched: name } : {}), output: [...notes, output].filter(Boolean).join("\n") };
}

// ---- Rename

export async function prepareRename(snap, sel) {
  const root = snap.root, names = await readNames(root), b = names.heads.find((x) => x.name === sel.name);
  if (!b) return { ok: false, why: `${sel.name} is gone` };
  const shape = shapeWhy(names, b, "rename");
  if (shape) return { ok: false, why: shape };
  return { ok: true, warnings: await agentsWarn(root), plan: { root, key: snap.key, common: snap.common, branch: snap.branch, head: snap.head, stop: snap.stop,
    old: b.name, tip: b.sha, subject: await subjectOf(root, b.sha), upstream: b.upstream, gone: b.gone, followers: followersOf(names, b),
    worktree: b.worktree, current: isCurrent(b.name, snap.branch), names } };
}

// own: the name typed is the upstream's own name (no refusal, and following it stays).
export function describeRename(p, repoName, name = "", own = false) {
  const up = p.upstream ? refLabel(p.upstream) : null, out = [`${p.old} -> ${name || "..."}`, `At ${short(p.tip)}  ${p.subject}: only the name changes.`];
  if (p.current) out.push("It is the current branch: HEAD goes with it.");
  else if (p.worktree) out.push(`It is checked out in ${p.worktree}: that worktree goes with it.`);
  if (up) out.push(p.gone ? `${up} is gone from the server.` : `The server branch ${up} keeps its name.`);
  if (p.followers.length) out.push({ text: `${few(p.followers, 5)} follow${p.followers.length === 1 ? "s" : ""} ${p.old}: they will follow nothing.`, warn: true });
  if (up && own) out.push(`It keeps following ${up}, which has this name: Push goes there as before.`);
  return { title: `${repoName}: rename ${p.old}`, ok: "Rename", lines: out,
    tick: up && !own ? { label: `Stop following ${up}: the next Push publishes it under the new name`, on: true,
      off: `It keeps following ${up}: git can't tell where it pushes then, Push from here won't work.` } : null };
}

// req: the plan + {name, stop (the tick: stop following the upstream), anyway}
export async function rename(req, lock) {
  const path = await ops.loginPath(), root = req.root, old = req.old, name = req.name.normalize("NFC");
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not renamed: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not renamed: a ${now.stop} is in progress here.` };
  const names = await readNames(root), b = names.heads.find((x) => x.name === old), moved = [];
  if (!b) moved.push(`${old} is gone`);
  else {
    if (b.sha !== req.tip) moved.push(`${old} ${short(req.tip)} -> ${short(b.sha)}`);
    const shape = shapeWhy(names, b, "rename");
    if (shape) return { ok: false, output: `Not renamed: ${shape}.` };
    const v = await checkName(root, name, names, { old, upstream: b.upstream });
    if (v.why) moved.push(v.why);
  }
  const a = await agentsNow(root, req.anyway);
  if (a) moved.push(a);
  if (moved.length) return { ok: false, moved: true, output: `Not renamed: the repository changed since you looked (${moved.join("; ")}).` };
  // Taken before git runs: the pruning of marks may drop the old name's mark as soon as that branch is gone.
  const mark = ops.resetMark(req.key, old), pushed = ops.pushRecord(req.key, old);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["branch", "-m", "--end-of-options", old, name], lock); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const after = await readNames(root).catch(() => null);
  if (!after) return { ok: false, state: "unknown", title: `Rename of ${old}: outcome unknown`, hint: "The branches can't be read now: look again.", output };
  const nb = after.heads.find((x) => fold(x.name) === fold(name)), ob = after.heads.find((x) => fold(x.name) === fold(old));
  if (!nb) return { ok: false, state: error ? "unknown" : "failed", title: `Not renamed: ${old}`, output: output || `git branch -m ended with exit ${r?.code}` };
  if (mark) { ops.markReset(req.key, name, mark); ops.markReset(req.key, old, null); }
  // Both names left: the old branch still has the pushed commits, so its record stays too.
  if (pushed) { ops.markPushed(req.key, nb.name, pushed); if (!ob || ob.name === nb.name) ops.markPushed(req.key, old, null); }
  const notes = placed(nb.name, name);
  if (ob) notes.push(`Careful: ${old} is still there too (at ${short(ob.sha)}).`);
  if (nb.sha !== req.tip) notes.push(`Careful: ${name} is at ${short(nb.sha)}, not ${short(req.tip)} as shown.`);
  if (req.current && !isCurrent(name, text(await read(root, null, ["branch", "--show-current"])))) notes.push(`Careful: HEAD isn't on ${name}.`);
  else if (!req.current && b.worktree && nb.worktree !== b.worktree) notes.push(`Careful: the worktree ${b.worktree} isn't on ${name}.`);
  if (error || r.code !== 0) notes.push(`git ended with ${error ? `an error (${error})` : `exit ${r.code}`}. Its output is below.`);
  if (req.stop && b.upstream) {
    const u = await ops.gitw(path, root, ["branch", "--unset-upstream", "--end-of-options", name], lock).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
    const nb2 = (await readNames(root).catch(() => null))?.heads.find((x) => fold(x.name) === fold(name)), still = nb2 ? nb2.upstream : b.upstream;
    if (still) notes.push(`Renamed, but still follows ${refLabel(still)}: git couldn't stop it (${joined(u) || `exit ${u.code}`}). In a terminal: git branch --unset-upstream ${quote(name)}`);
  }
  return { ok: true, state: notes.length ? "warning" : "ok", title: `Renamed ${old} -> ${name}`, hint: "To go back: Rename it back in the tree.",
    renamed: { from: `refs/heads/${old}`, to: nb.ref }, output: [...notes, output].filter(Boolean).join("\n") };
}

// ---- Delete and Restore

// The commits only this branch has (no other local branch or tag): how many a server branch keeps as of the last fetch
// and which, how many only a detached HEAD keeps, and the ones that go with it.
// Throws when git can't count them: none would be read as "nothing lost".
export async function splitCommits(root, name, tip, detached) {
  const not = ["--not", `--exclude=${name}`, "--branches", "--tags"];
  const count = async (args) => {
    const r = await read(root, null, ["rev-list", "--count", tip, ...args]), n = Number(text(r));
    if (r.code !== 0 || !Number.isInteger(n)) throw new Error(r.stderr.trim() || `git rev-list ended with exit ${r.code}`);
    return n;
  };
  const only = await count(not);
  if (!only) return { only: 0, server: 0, servers: [], head: 0, lost: 0, list: [] };
  const off = await count([...not, "--remotes"]), lostNot = detached ? [...not, "--remotes", "HEAD"] : [...not, "--remotes"];
  const lost = detached ? await count(lostNot) : off;
  let servers = [];
  if (only > off) {
    const mine = lines((await read(root, null, ["rev-list", tip, ...not])).stdout), offList = new Set(lines((await read(root, null, ["rev-list", tip, ...not, "--remotes"])).stdout));
    const kept = mine.find((c) => !offList.has(c));
    if (kept) servers = lines((await read(root, null, ["for-each-ref", "--format=%(refname)", "--contains", kept, "refs/remotes"])).stdout).filter((x) => !x.endsWith("/HEAD")).map(refLabel);
  }
  const list = lost ? lines((await read(root, null, ["log", "--no-show-signature", `--format=%h${SEP}%s`, "-n", String(SHOWN), tip, ...lostNot, "--"])).stdout).map((l) => l.split(SEP).join("  ")) : [];
  return { only, server: only - off, servers, head: off - lost, lost, list };
}

export async function prepareDelete(snap, sel) {
  const root = snap.root, names = await readNames(root), b = names.heads.find((x) => x.name === sel.name);
  if (!b) return { ok: false, why: `${sel.name} is gone` };
  if (isCurrent(b.name, snap.branch)) return { ok: false, why: `${b.name} is the current branch: Checkout another one first` };
  if (b.worktree) return { ok: false, why: `${b.name} is checked out in another worktree: ${b.worktree}. Switch that worktree to another branch first` };
  const shape = shapeWhy(names, b, "delete");
  if (shape) return { ok: false, why: shape };
  let split;
  try { split = await splitCommits(root, b.name, b.sha, !snap.branch); }
  catch (e) { return { ok: false, why: `git can't tell which commits only ${b.name} has (${e.message}): delete it in a terminal if you mean to` }; }
  return { ok: true, warnings: await agentsWarn(root), plan: { root, key: snap.key, common: snap.common, branch: snap.branch, head: snap.head, stop: snap.stop,
    name: b.name, tip: b.sha, subject: await subjectOf(root, b.sha), upstream: b.upstream, gone: b.gone, followers: followersOf(names, b),
    mark: Boolean(ops.resetMark(snap.key, b.name)), split } };
}

export function describeDelete(p, repoName) {
  const s = p.split, up = p.upstream ? refLabel(p.upstream) : null, out = [`${p.name} at ${short(p.tip)}  ${p.subject}`];
  if (up) out.push(p.gone ? `${up} is gone from the server already.` : `${up} stays on the server.`);
  if (p.followers.length) out.push({ text: `${few(p.followers, 5)} follow${p.followers.length === 1 ? "s" : ""} ${p.name}: they will follow nothing.`, warn: true });
  if (p.mark) out.push("Its reset here isn't sent yet: that note goes with it, and Restore brings it back.");
  if (!s.only) out.push({ text: "Everything in it is in other branches.", good: true });
  if (s.server) out.push({ text: `${s.server} commit(s) of it are kept only by ${s.servers.length ? few(s.servers, 3) : "a server branch"} as of the last fetch.`, warn: true });
  if (s.head) out.push({ text: `${s.head} commit(s) are kept only by the detached HEAD: they go when you switch away.`, warn: true });
  if (s.lost) out.push({ text: `${s.lost} commit(s) are in no other branch, tag or server branch: they go with it.`, bad: true });
  out.push("The result has Restore and a command to bring it back; git keeps the commits until its next cleanup.");
  return { title: `${repoName}: delete ${p.name}`, ok: "Delete", danger: s.lost > 0, lines: out,
    listTitle: s.lost ? "Commits that go with it:" : null, list: s.list.map((c) => ({ text: c, other: true })), more: Math.max(0, s.lost - s.list.length) };
}

// branch.<name>.* of this repository, in order. A key of another branch with a dot in its name (a.b for a) doesn't count.
async function branchConfig(root, name) {
  const r = await read(root, null, ["config", "--local", "-z", "--list"]), pre = `branch.${name}.`, out = [];
  for (const e of r.stdout.split("\0")) {
    const nl = e.indexOf("\n"), key = nl < 0 ? e : e.slice(0, nl);
    if (key.startsWith(pre) && !key.slice(pre.length).includes(".")) out.push([key, nl < 0 ? null : e.slice(nl + 1)]);
  }
  return out;
}

const inUse = (out) => /used by worktree at '([^']*)'|checked out at '([^']*)'/.exec(out);

// req: the plan + {anyway}
export async function remove(req, lock) {
  const path = await ops.loginPath(), root = req.root, name = req.name;
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, moved: true, output: `Not deleted: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not deleted: a ${now.stop} is in progress here.` };
  const names = await readNames(root), b = names.heads.find((x) => x.name === name), moved = [];
  if (!b) return { ok: false, moved: true, output: `Not deleted: ${name} is gone already.` };
  if (b.sha !== req.tip) moved.push(`${name} ${short(req.tip)} -> ${short(b.sha)}`);
  if (isCurrent(name, now.branch)) moved.push(`${name} is the current branch now`);
  else if (b.worktree) moved.push(`${name} is checked out in ${b.worktree} now`);
  const shape = shapeWhy(names, b, "delete");
  if (shape) return { ok: false, output: `Not deleted: ${shape}.` };
  if (!moved.length) {
    let s;
    try { s = await splitCommits(root, name, b.sha, !now.branch); }
    catch (e) { return { ok: false, output: `Not deleted: git can't tell which commits only ${name} has now (${e.message}).` }; }
    if (s.lost > req.split.lost) moved.push(`${s.lost} of its commits would go now, not ${req.split.lost}`);
  }
  const a = await agentsNow(root, req.anyway);
  if (a) moved.push(a);
  if (moved.length) return { ok: false, moved: true, output: `Not deleted: the repository changed since you looked (${moved.join("; ")}).` };
  const config = await branchConfig(root, name), mark = ops.resetMark(req.key, name), pushed = ops.pushRecord(req.key, name);
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["-c", "core.abbrev=no", "branch", "-D", "--end-of-options", name], lock, undefined, LOCALE); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const after = await readNames(root).catch(() => null);
  if (!after) return { ok: false, state: "unknown", title: `Delete of ${name}: outcome unknown`, hint: `The branches can't be read now. If it went: ${backCommand({ name, sha: req.tip })}`, output };
  if (after.heads.some((x) => fold(x.name) === fold(name))) {
    const use = inUse(output);
    return { ok: false, state: error ? "unknown" : "failed", title: `Not deleted: ${name}`,
      hint: use ? `${name} is in use in the worktree ${use[1] ?? use[2]}: a rebase or bisect there works on it. Finish it there first.` : undefined, output: output || `git branch -D ended with exit ${r?.code}` };
  }
  // -D takes the branch's reflog too: git's own line is the one record of the tip it deleted.
  const said = lines(r?.stdout ?? "").map((l) => /^Deleted branch .* \(was ([0-9a-f]{40,64})\)\.?$/.exec(l)?.[1]).find(Boolean) ?? null;
  const sha = said ?? req.tip, back = { name, sha, config, mark, pushed };
  if (mark) ops.markReset(req.key, name, null);
  if (pushed) ops.markPushed(req.key, name, null);
  const notes = [];
  if (said && said !== req.tip) notes.push(`Careful: ${name} moved at the last moment: the tip deleted is ${said}, not ${short(req.tip)} as shown.`);
  if (!said) notes.push(`git didn't name the tip it deleted: it was ${req.tip} when you looked.`);
  // -D ends with 0 when it couldn't take the settings out (.git/config locked): they stay, and Restore leaves them.
  const warned = lines(r?.stderr ?? "").filter((l) => /^(warning|error):/i.test(l));
  if (warned.length) notes.push(`git warned: ${warned.join(" ")}`);
  return { ok: true, state: notes.length ? "warning" : "ok", title: `Deleted ${name} (${short(sha)})`, branchBack: back,
    hint: `To go back: Restore, or ${backCommand(back)}. git keeps its commits until its next cleanup: restore it soon.`, output: [...notes, output].filter(Boolean).join("\n") };
}

// The deleted branch again on the same sha, then its settings and mark, only if this Restore made it. A refusal keeps
// the record and the command, so the sha isn't lost: -D took the branch's reflog.
// req: {root, key, back: {name, sha, config, mark, pushed}}
export async function restore(req, lock) {
  const path = await ops.loginPath(), root = req.root, b = req.back;
  const no = (why) => ({ ok: false, title: `Not restored: ${b.name}`, branchBack: b, hint: `Later, in a terminal: ${backCommand(b)}`, output: why });
  const names = await readNames(root);
  const place = placeWhy(names.heads.map((x) => x.name), b.name, true);
  if (place) return no(`${place}.`);
  if ((await read(root, null, ["cat-file", "-e", `${b.sha}^{commit}`])).code !== 0) return { ok: false, title: `Not restored: ${b.name}`, output: `git no longer has ${b.sha}: it can't be restored.` };
  let r = null, error = null;
  try { r = await ops.gitw(path, root, ["branch", "--no-track", "--end-of-options", b.name, b.sha], lock); }
  catch (e) { error = String(e?.message ?? e); }
  const output = [r ? joined(r) : "", error ? `The command was cut off: ${error}` : ""].filter(Boolean).join("\n");
  const after = await readNames(root).catch(() => null), made = after?.heads.find((x) => fold(x.name) === fold(b.name));
  if (!after) return { ok: false, state: "unknown", title: `Restore of ${b.name}: outcome unknown`, branchBack: b, hint: `The branches can't be read now: look again. If it isn't there: ${backCommand(b)}`, output };
  if (!made) return { ok: false, state: error ? "unknown" : "failed", title: `Not restored: ${b.name}`, branchBack: b, output: output || `git branch ended with exit ${r?.code}` };
  if (made.sha !== b.sha) return { ok: false, state: "warning", title: `Careful: ${b.name} is at ${short(made.sha)}, not ${short(b.sha)}`, hint: "Its settings weren't written back.", output };
  // Settings that outlived the delete are left as they are: written again they would be doubled.
  const kept = b.config.length ? await branchConfig(root, b.name) : [];
  const left = [];
  if (!kept.length) for (const [key, value] of b.config) {
    const c = value === null ? null : await ops.gitw(path, root, ["config", "--local", "--add", "--end-of-options", key, value], lock).catch(() => null);
    if (c?.code !== 0) left.push(key);
  }
  if (b.mark) ops.markReset(req.key, b.name, b.mark);
  if (b.pushed) ops.markPushed(req.key, made.name, b.pushed);
  const where = placed(made.name, b.name);
  const set = !b.config.length ? "" : kept.length ? "Its settings were still there (git couldn't take them out at the delete): left as they are."
    : left.length ? `These settings weren't written back: ${few(left, 6)}.` : "Its settings are back too.";
  return { ok: true, state: left.length || kept.length || where.length ? "warning" : "ok", title: `Restored ${b.name} at ${short(b.sha)}`,
    hint: [set, b.mark ? "Its reset is marked as not sent again." : ""].filter(Boolean).join(" ") || undefined, output: [...where, output].filter(Boolean).join("\n") };
}
