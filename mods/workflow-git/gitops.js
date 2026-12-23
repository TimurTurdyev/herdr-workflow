// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Git writes of the Git tab: commit of the ticked files, push, publish, pull, fetch, force push (through
// guard.mjs) and Update all. One write at a time per repository, worktrees counting as one, from any copy of the mod;
// each runs in a task no view owns, so closing the tab changes nothing. Every wait (PATH, network) comes first,
// the last look at the repository stands right before the git command.
import { exec, shared, setShared, panes, agents, home, appHome } from "herdr";
import { READ } from "./diff.js";
import { repoState, unsavedIn, unsavedPlace, hasLazygit, elsewhere, upstreamHow } from "./git.js";
import { FILTER, SPLICE, PICK_GIT, PICK_DIFF, WHOLE, rangeKey } from "./partial.js";

export const SEP = "\x1f";
export const PROTECTED = ["main", "master"];
// Local git (hooks included) and guard.mjs (its own limits: 30 s ask, 300 s push), in ms; network git in seconds.
const LOCAL = 590000, GUARD = 400000;
export const limits = { net: 120 };
// The mod's own copy of lazygit/guard.mjs: the Git tab doesn't need lazygit's folder.
export const guardPath = () => `${appHome()}/mods/workflow-git/guard.mjs`;

export const read = (root, on, args, timeout) => exec("git", [...READ, ...args], { cwd: root, on, timeout });
export const text = (r) => r.code === 0 ? r.stdout.trim() : "";
export const lines = (s) => s.split("\n").filter(Boolean);
export const short = (sha) => sha ? sha.slice(0, 8) : "none";

// Hooks color their output and git redraws progress with \r: keep the text, drop the terminal codes.
const plain = (s) => (s ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n").trim();
const CUT = 8 * 1024 * 1024 - 65536;
export const joined = (r) => {
  const all = [r.stdout, r.stderr].map(plain).filter(Boolean).join("\n");
  return (r.stdout?.length ?? 0) >= CUT || (r.stderr?.length ?? 0) >= CUT ? `${all}\n(the output was cut at 8 MiB)` : all;
};

// ---- What the tab shows

function entry(xy, path, orig) {
  const [x, y] = xy;
  const kind = orig ? "renamed" : y === "D" || x === "D" ? "deleted" : x === "A" || y === "A" ? "new" : "modified";
  return { key: orig ? `${orig}\0${path}` : path, path, orig: orig ?? null, kind, untracked: false, xy };
}

// `git status --porcelain=v2 --branch -z`: the branch line and one row per change; a rename is one row with both paths.
export function parseStatus(raw) {
  const parts = raw.split("\0"), rows = [], head = { oid: null, branch: null, upstream: null, ahead: 0, behind: 0 };
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    if (e.startsWith("# ")) {
      const [, k, ...v] = e.split(" ");
      if (k === "branch.oid") head.oid = v[0] === "(initial)" ? null : v[0];
      else if (k === "branch.head") head.branch = v[0] === "(detached)" ? null : v.join(" ");
      else if (k === "branch.upstream") head.upstream = v.join(" ");
      else if (k === "branch.ab") { head.ahead = Math.abs(Number(v[0])) || 0; head.behind = Math.abs(Number(v[1])) || 0; }
    } else if (e[0] === "?") {
      // A folder of its own repository (a clone or a worktree inside this one): git would commit it as a bare
      // submodule link, so it is listed, never ticked or committed.
      const path = e.slice(2);
      rows.push({ key: path, path, orig: null, kind: path.endsWith("/") ? "repo" : "new", untracked: true, xy: "??" });
    }
    else if (e[0] === "1") { const f = e.split(" "); rows.push({ ...entry(f[1], f.slice(8).join(" ")), ...(f[2][0] === "S" ? { sub: true } : {}) }); }
    else if (e[0] === "2") {
      const f = e.split(" "), path = f.slice(9).join(" "), orig = parts[++i];
      rows.push(f[1][0] === "C" ? entry("A.", path) : entry(f[1], path, orig));
    } else if (e[0] === "u") {
      // Stage modes and blobs (1 base, 2 ours, 3 theirs), "0..." where a stage is missing; sub: "S..." for a submodule.
      const f = e.split(" "), path = f.slice(10).join(" ");
      rows.push({ key: path, path, orig: null, kind: "conflict", untracked: false, xy: f[1], modes: f.slice(3, 6), stages: f.slice(7, 10), ...(f[2][0] === "S" ? { sub: true } : {}) });
    }
  }
  return { head, rows };
}

export async function readStatus(root, on) {
  const r = await read(root, on, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--find-renames"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "git status failed");
  return parseStatus(r.stdout);
}

// The paths a row stands for in git: a rename is both.
export const pathsOf = (row) => row.orig ? [row.orig, row.path] : [row.path];

// A ticked rename whose old name is listed again, unticked (a new file written there): `commit --only` takes the
// old name as it is on disk, so that file would go into the commit. The reason, or null.
export function renameClash(ticked, rows) {
  const on = new Set(ticked.filter((r) => !r.orig).map((r) => r.path));
  const r = ticked.find((x) => x.orig && !on.has(x.orig) && rows.some((y) => y.path === x.orig));
  return r ? `${r.orig} -> ${r.path} is ticked, and ${r.orig} is listed again, unticked: committing the rename would take that file too. Tick both or neither` : null;
}

export async function recentSubjects(root, on, n = 5) {
  const r = await read(root, on, ["log", "--no-show-signature", "--format=%s", "-n", String(n), "--"]);
  return r.code === 0 ? lines(r.stdout) : [];
}

export async function pushUrl(root, on, remote) {
  const r = await read(root, on, ["remote", "get-url", "--push", "--all", "--", remote]), list = lines(r.stdout);
  if (r.code !== 0 || !list.length) return { error: r.stderr.trim() || `${remote} has no push URL` };
  if (list.length > 1) return { error: `${remote} pushes to ${list.length} addresses: one push can't be checked against all of them, use ${elsewhere()}` };
  return { url: list[0] };
}

const standardFetch = async (root, on, remote) => lines((await read(root, on, ["config", "--get-all", `remote.${remote}.fetch`])).stdout)
  .some((f) => f.replace(/^\+/, "") === `refs/heads/*:refs/remotes/${remote}/*`);

// A remote whose fetch writes outside refs/remotes/ (a mirror, local branches updated directly): a fetch would itself
// rewrite local branches.
export async function unsafeFetch(root, on) {
  const r = await read(root, on, ["config", "--get-regexp", "^remote\\..*\\.(fetch|mirror)$"]);
  for (const l of lines(r.stdout)) {
    const [key, value = ""] = [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)];
    if (key.endsWith(".mirror") && /^(true|yes|on|1)$/i.test(value)) return `${key} = ${value}: a fetch here mirrors the server over local branches`;
    const dst = value.replace(/^\+/, "").split(":")[1];
    if (key.endsWith(".fetch") && !value.startsWith("^") && dst && !dst.startsWith("refs/remotes/")) return `${key} = ${value}: a fetch here writes ${dst}, not only remote branches`;
  }
  return null;
}

// When the last fetch was, by FETCH_HEAD; null if never or unknown.
export async function fetchedAt(root, on) {
  const r = await exec("sh", ["-c", 'f=$(git rev-parse --git-path FETCH_HEAD) && stat -f %m "$f" 2>/dev/null || stat -c %Y "$f"'], { cwd: root, on }).catch(() => null);
  return r?.code === 0 && Number(r.stdout.trim()) ? Number(r.stdout.trim()) * 1000 : null;
}

// Where this branch gets from and pushes to, and what the one sync button does about it (as of the last fetch).
// state: none | split | publish | push | pull | force | fetch.
export async function readSync(root, on, branch, head) {
  const s = { branch, head, remotes: [], target: null, ahead: 0, behind: 0, state: "none", why: null, note: null, fetchedAt: null };
  if (!branch) { s.why = "HEAD isn't on a branch"; return s; }
  if (!head) { s.why = "No commits yet"; return s; }
  s.remotes = lines((await read(root, on, ["remote"])).stdout);
  if (!s.remotes.length) { s.why = "This repository has no remote: there is nowhere to push to or pull from"; return s; }
  if (text(await read(root, on, ["config", "--get", "push.default"])) === "nothing") { s.why = "push.default is \"nothing\": git has no push target"; return s; }
  const refs = await read(root, on, ["for-each-ref", `--format=%(refname)${SEP}%(upstream)${SEP}%(upstream:track)${SEP}%(push)${SEP}%(push:remotename)${SEP}%(upstream:remotename)`, `refs/heads/${branch}`]);
  const [, upstream, track, push, pushRemote, upRemote] = refs.stdout.split("\n").map((l) => l.split(SEP)).find((f) => f[0] === `refs/heads/${branch}`) ?? [];
  let t;
  if (upstream) {
    if (!push || !pushRemote) { s.why = `git can't tell where ${branch} pushes: use ${elsewhere()}`; return s; }
    if (push !== upstream) {
      s.state = "split";
      s.why = `${branch} gets from ${upstream.replace(/^refs\/remotes\//, "")} and pushes to ${push.replace(/^refs\/remotes\//, "")}: one button can't do both, use ${elsewhere()}`;
      return s;
    }
    if (!upstream.startsWith(`refs/remotes/${upRemote}/`) || !await standardFetch(root, on, upRemote)) {
      s.why = `can't tell which branch on ${upRemote} ${upstream} stands for (unusual fetch refspec): use ${elsewhere()}`;
      return s;
    }
    t = { remote: upRemote, name: upstream.slice(`refs/remotes/${upRemote}/`.length), tracking: upstream, setUpstream: false, gone: /gone/.test(track ?? "") };
  } else {
    // No upstream yet: the push goes to a branch of the same name and makes it the upstream.
    const remote = text(await read(root, on, ["config", "--get", `branch.${branch}.pushRemote`])) || text(await read(root, on, ["config", "--get", "remote.pushDefault"]))
      || (s.remotes.length === 1 ? s.remotes[0] : s.remotes.includes("origin") ? "origin" : "");
    if (!remote || !s.remotes.includes(remote)) { s.why = `Several remotes and none is the default: use ${elsewhere()}`; return s; }
    if (!await standardFetch(root, on, remote)) { s.why = `${remote} has an unusual fetch refspec: use ${elsewhere()}`; return s; }
    t = { remote, name: branch, tracking: `refs/remotes/${remote}/${branch}`, setUpstream: true, gone: false };
  }
  t.ref = `refs/heads/${t.name}`;
  t.sha = text(await read(root, on, ["rev-parse", "--verify", "-q", t.tracking])) || null;
  s.target = t;
  s.fetchedAt = await fetchedAt(root, on);
  if (!t.sha) {
    s.state = "publish";
    s.ahead = Number(text(await read(root, on, ["rev-list", "--count", head, "--not", `--remotes=${t.remote}`]))) || 0;
    s.note = t.gone ? `${t.remote}/${t.name} was deleted on the server: publishing creates it again` : null;
    return s;
  }
  const [behind, ahead] = text(await read(root, on, ["rev-list", "--left-right", "--count", `${t.sha}...${head}`])).split(/\s+/).map(Number);
  s.behind = behind || 0; s.ahead = ahead || 0;
  s.state = s.ahead && s.behind ? "force" : s.ahead ? "push" : s.behind ? "pull" : "fetch";
  if (t.setUpstream) s.note = `${t.remote}/${t.name} isn't ${branch}'s upstream yet: it becomes the upstream`;
  return s;
}

// Everything an operation is bound to, read when it is offered and again right before it runs.
export async function snapshot(root, on) {
  const ids = await repoState(root, on);
  const st = await readStatus(root, on);
  const sync = await readSync(root, on, st.head.branch, st.head.oid);
  const url = sync.target ? await pushUrl(root, on, sync.target.remote) : null;
  return { root, on: on ?? null, common: ids.common, gitDir: ids.gitDir, stop: ids.stop, op: ids.op, branch: st.head.branch, head: st.head.oid, sync, url, rows: st.rows };
}

// What moved between what was shown and now: nothing (null) or a sentence.
export function changes(a, b, { push = false, pull = false } = {}) {
  const out = [];
  if (b.common !== a.common) out.push("another repository is at this path");
  if (b.branch !== a.branch) out.push(`branch ${a.branch ?? "(detached)"} -> ${b.branch ?? "(detached)"}`);
  if (b.head !== a.head) out.push(`HEAD ${short(a.head)} -> ${short(b.head)}`);
  if (b.stop !== a.stop) out.push(b.stop ? `a ${b.stop} started` : `the ${a.stop} ended`);
  if (push || pull) {
    const x = a.sync.target, y = b.sync.target;
    if (!y || x.remote !== y.remote || x.ref !== y.ref || x.tracking !== y.tracking) out.push(`target ${x.remote}/${x.name} -> ${y ? `${y.remote}/${y.name}` : "none"}`);
    else if (x.sha !== y.sha) out.push(`${x.remote}/${x.name} ${short(x.sha)} -> ${short(y.sha)} (a fetch?)`);
  }
  if (push && (b.url?.url ?? null) !== (a.url?.url ?? null)) out.push(`push address ${a.url?.url} -> ${b.url?.url ?? b.url?.error}`);
  return out.length ? out.join("; ") : null;
}

// ---- Environment

// exec gets a PATH without what the shell profile adds; hooks (python3 and the like) need the terminal's.
// Only a PATH that was read is kept: after a failure the next write asks the shell again.
let env = null;
export function userPath() {
  env ??= (async () => {
    const own = await exec("sh", ["-c", 'printf "%s\\n" "$PATH"; printf "%s" "${SHELL:-/bin/zsh}"'], { timeout: 5000 }).catch(() => null);
    const [path = null, shell = "/bin/zsh"] = own?.stdout.split("\n") ?? [];
    let login, error = null;
    try { login = await exec(shell || "/bin/zsh", ["-l", "-i", "-c", 'printf "\\n@@%s@@\\n" "$PATH"'], { timeout: 15000 }); }
    catch (e) { error = String(e?.message ?? e); }
    const user = /@@([^\n]*)@@/.exec(login?.stdout ?? "")?.[1] || null;
    if (!user) error ??= login?.stderr.trim().split("\n").pop() || `exit code ${login?.code}`;
    setShared("workflowGit.env", { exec: path, shell, user, error, at: Date.now() });
    if (!user) throw new Error(`${shell} -l -i gave no PATH (${error})`);
    return user;
  })();
  const mine = env;
  mine.catch(() => { if (env === mine) env = null; });
  return mine;
}

export async function loginPath() {
  try { return await userPath(); }
  catch (e) { throw new Error(`Not run: your login shell gave no PATH, and hooks need it (${e?.message ?? e}). Try again.`); }
}

// Network git under a time limit that ends the whole process group (ssh, a remote helper), not only git.
const NETWRAP = `my $t = shift; my $pid = fork; die "fork: $!" unless defined $pid;
if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 }
$SIG{ALRM} = sub { kill "TERM", -$pid; sleep 1; kill "KILL", -$pid; print STDERR "\\nNo answer in $t s: stopped.\\n"; exit 124 };
alarm $t; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8);`;

// A git a task started holds the lock till its time limit even if Herdr stops following the task.
async function held(lock, timeout, run) {
  if (lock) lock.gitUntil = Date.now() + timeout + GRACE;
  try { return await run(); }
  finally { if (lock) lock.gitUntil = 0; }
}
const ENV = (path) => [`PATH=${path}`, "GIT_TERMINAL_PROMPT=0"];
// extra: more NAME=value pairs, such as a locale for output that is read.
export const gitw = (path, root, args, lock, timeout = LOCAL, extra = []) => held(lock, timeout, () => exec("/usr/bin/env", [...ENV(path), ...extra, "git", ...args], { cwd: root, timeout }));
export const netw = (path, root, args, lock, secs = limits.net) => held(lock, (secs + 15) * 1000, () => exec("/usr/bin/env", [...ENV(path), "perl", "-e", NETWRAP, String(secs), "git", ...args], { cwd: root, timeout: (secs + 15) * 1000 }));
// Other programs of a write (perl, cp, rm), with its PATH and under its lock.
const toolw = (path, root, argv, lock, timeout = LOCAL, extra = []) => held(lock, timeout, () => exec("/usr/bin/env", [...ENV(path), ...extra, ...argv], { cwd: root, timeout }));
// node by its full path, looked for outside the repository and only in absolute folders: the repository can't
// put its own in its place. Without node or guard.mjs nothing runs, and the answer says why.
const GUARD_NODE = `[ -f "$1" ] || exit 3; shift
for d; do case $d in /*) [ -f "$d/node" ] && [ -x "$d/node" ] && { printf %s "$d/node"; exit 0; } ;; esac; done; exit 4`;
// {node} or {why}: why guard.mjs can't be run.
async function guardNode(path) {
  const guard = guardPath(), dirs = ["/opt/homebrew/bin", ...path.split(":"), "/usr/local/bin"];
  const r = await exec("/bin/sh", ["-c", GUARD_NODE, "guard-node", guard, ...dirs], { cwd: "/", timeout: 10000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code === 0 && r.stdout.startsWith("/")) return { node: r.stdout };
  return { why: `guard.mjs not run: ${r.code === 3 ? `${guard} is missing` : r.code === 4 ? "node isn't found (Homebrew's folder, your login PATH, /usr/local/bin)" : `node can't be looked for: ${joined(r) || `exit code ${r.code}`}`}` };
}
const guardRun = (path, root, node, args, lock) => held(lock, GUARD, () => exec("/usr/bin/env", [...ENV(path), node, guardPath(), ...args], { cwd: root, timeout: GUARD }));
export async function guardw(path, root, args, lock) {
  const g = await guardNode(path);
  return g.why ? { code: 127, stdout: "", stderr: g.why } : guardRun(path, root, g.node, args, lock);
}

// ---- One write per repository

export const opKey = (on, common) => `workflowGit.op.${JSON.stringify([on ?? null, common])}`;
const commitKey = (key) => key.replace("workflowGit.op.", "workflowGit.commit.");
const locks = globalThis[Symbol.for("herdr.workflowGit.gitLocks")] ??= new Map();
const GRACE = 15000;

// A lock holds while its task lives, however long that is. A task cancelled before its finally (a layout switch)
// holds it only while a git it started may still run.
export function busy(key) {
  const lock = locks.get(key);
  if (!lock) return false;
  if (!lock.task || !lock.task.is_done()) return true;
  if (Date.now() < lock.gitUntil) return true;
  locks.delete(key);
  return false;
}

// Runs work(lock) as the one write of this repository; false if one is running. Its record in shared outlives the tab:
// {op, label, root, state: running | ok | failed | unknown, output, ...}.
export function startOp(cx, { key, op, label, root }, work) {
  if (busy(key)) return false;
  const lock = { task: null, gitUntil: 0 }, base = { op, label, root, started: Date.now() };
  locks.set(key, lock);
  setShared(key, { ...base, state: "running" });
  lock.task = cx.spawn(async () => {
    let r;
    try { r = await work(lock); }
    catch (e) { r = { ok: false, output: String(e?.message ?? e) }; }
    finally {
      if (locks.get(key) === lock) locks.delete(key);
      setShared(key, { ...base, ...r, state: r?.state ?? (r?.ok ? "ok" : "failed"), finished: Date.now() });
    }
  }, { owner: null });
  return true;
}

// A record left "running" with no task of this Herdr behind it: Herdr quit, restarted or reloaded the mod
// meanwhile (a cancelled task never reaches its finally). How it ended is unknown.
export const interrupted = (key) => shared(key)?.state === "running" && !busy(key);

// Holds a repository's lock for part of a longer task (Update all); false if another write holds it.
function take(key, task) {
  if (busy(key)) return null;
  const lock = { task, gitUntil: 0 };
  locks.set(key, lock);
  return lock;
}
const release = (key, lock) => { if (locks.get(key) === lock) locks.delete(key); };

// A reset of the Git tab that moved a branch here and didn't reach the server: {branch, target, sent: false}, or
// sent: null while the push runs or when its outcome is unknown. One per branch, kept apart from the write's record,
// which the next write replaces; a pull or Update would bring back what the reset replaced.
const resetKey = (key) => key.replace("workflowGit.op.", "workflowGit.reset.");
// shared holds one mark or a list of them: a branch name is never a key, it may be "__proto__".
const resetMarks = (key) => {
  const v = shared(resetKey(key));
  if (!v) return [];
  if (Array.isArray(v)) return v;
  return typeof v.branch === "string" ? [v] : Object.values(v);
};
export const resetMark = (key, branch) => (branch ? resetMarks(key).find((m) => m?.branch === branch) ?? null : null);
// One mark keeps the single form, which code before per-branch marks reads too.
export function markReset(key, branch, mark) {
  const all = resetMarks(key).filter((m) => m?.branch !== branch);
  if (mark) all.unshift({ ...mark, branch });
  setShared(resetKey(key), all.length === 1 ? all[0] : all.length ? all : null);
}
// Marks of branches that are gone, or whose server branch holds the reset already (sent some other way), are dropped.
// With the tab's snapshot the current branch costs nothing, and the other marked ones are read at most once a minute.
const pruned = new Map();
export async function pruneResetMarks(root, key, snap = null) {
  const marks = resetMarks(key);
  if (!marks.length) return;
  const mine = snap?.branch ? marks.find((m) => m.branch === snap.branch) : null, t = snap?.sync?.target;
  if (mine && t?.sha && t.sha === mine.target) markReset(key, snap.branch, null);
  if (snap && Date.now() - (pruned.get(key) ?? 0) < 60000) return;
  pruned.set(key, Date.now());
  for (const m of marks) {
    const branch = m.branch;
    if (snap && branch === snap.branch) continue;
    const tip = text(await read(root, null, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`])) || null;
    const server = tip ? (await readSync(root, null, branch, tip)).target : null;
    if (!tip || (server?.sha && server.sha === m.target)) markReset(key, branch, null);
  }
}
export function unsentReset(key, branch, head) {
  const m = resetMark(key, branch);
  return m && m.sent === false && m.target === head ? m : null;
}
// Any push of the branch from the tab puts the reset on the server, or what was committed on top of it.
const pushedBranch = (key, branch) => { if (resetMark(key, branch)) markReset(key, branch, null); };

// Holds the repository's lock while work(lock, cx) looks around before a write is offered (it asks the server and
// fetches); false if a write is running. The task is the view's: closing the tab ends it and frees the lock.
export function withLock(cx, key, work) {
  if (busy(key)) return false;
  const lock = { task: null, gitUntil: 0 };
  locks.set(key, lock);
  lock.task = cx.spawn(async (cx) => { try { await work(lock, cx); } finally { release(key, lock); } });
  return true;
}

// ---- What the tab started in a worktree

// One mark per worktree (its git dir), the same shape for every operation that can stop halfway or on a conflict:
// {kind, at, root, gitDir, head, branch, what (the one sha it started from), data (what its Abort needs)}.
// Saved before the command runs, so a cut-off one still has it.
const markKey = (gitDir) => `workflowGit.mark.${gitDir}`;
export const readMark = (gitDir) => (gitDir ? shared(markKey(gitDir)) : null) ?? null;
export const writeMark = (gitDir, mark) => setShared(markKey(gitDir), mark ?? null);

// ---- Agents and unsaved text

// The real folder and git common dir of a folder, for a few seconds.
const WHERE = `d=$(cd -- "$1" 2>/dev/null && pwd -P) || exit 1
printf '%s\\n' "$d"
c=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) && cd -- "$d" && cd -- "$c" && pwd -P || true`;
const places = new Map();
async function where(dir) {
  const hit = places.get(dir);
  if (hit && Date.now() - hit.at < 5000) return hit.value;
  const r = await exec("sh", ["-c", WHERE, "where", dir], { timeout: 5000 }).catch(() => null);
  const [real, common = null] = r?.code === 0 ? r.stdout.split("\n") : [];
  const value = real ? { real, common: common || null } : null;
  places.set(dir, { at: Date.now(), value });
  return value;
}

// Agents working in this repository: their folder is in it or in one of its worktrees (same git common dir),
// or a project folder above it (not home, ~/Dev or a folder right under them). Real paths, so links and
// look-alike names don't count. A warning, not a guarantee: agents without a pane of their own aren't seen.
export async function agentsIn(root) {
  const me = await where(root);
  if (!me) return [];
  const h = (await where(home()))?.real ?? home(), top = new Set([h, `${h}/Dev`]);
  const parent = (dir) => dir.replace(/\/[^/]*$/, "") || "/";
  const tooHigh = (dir) => top.has(dir) || top.has(parent(dir)) || dir.split("/").filter(Boolean).length < 2;
  const names = new Map(agents().map((a) => [a.pane, a.tab_name]));
  const out = [];
  for (const p of panes()) {
    if ((p.status !== "working" && p.status !== "blocked") || !p.cwd || p.pane.includes("/")) continue;
    const it = await where(p.cwd);
    if (!it) continue;
    const inside = it.common ? it.common === me.common : me.real.startsWith(it.real + "/") && !tooHigh(it.real);
    if (inside) out.push({ tab: names.get(p.pane) ?? p.tab, status: p.status, cwd: p.cwd });
  }
  return out;
}

// Before a commit or a pull: who else may be writing here.
export async function warnings(root) {
  const out = [];
  const busyAgents = await agentsIn(root);
  if (busyAgents.length) out.push({ agents: true, text: `An agent is working in this repository: ${busyAgents.map((a) => `${a.tab} (${a.status})`).join(", ")}. It may change files while this runs.` });
  const unsaved = unsavedIn(root);
  if (unsaved.length) out.push({ text: `Unsaved edits in the ${unsavedPlace(unsaved)}: ${unsaved.map((u) => u.file).join(", ")}. Disk has the saved version.` });
  return out;
}

// ---- Commit

// The last commit this tab made on a branch, {sha, parent, branch, message, paths, pushed, at}: Undo in its result is
// offered for it. A write that takes it off the branch takes the record too, and its way back puts it back. One per
// branch: a commit on another branch, in this worktree or in another, leaves it.
// shared holds one record or a list of them: a branch name is never a key, it may be "__proto__".
const commitsOf = (key) => { const v = shared(commitKey(key)); return !v ? [] : Array.isArray(v) ? v : [v]; };
const onBranch = (branch) => (c) => (c.branch ?? null) === (branch ?? null);
export const lastCommit = (key, branch) => commitsOf(key).find(onBranch(branch)) ?? null;
export const lastCommits = (key) => commitsOf(key);
// One record keeps the single form, which code before per-branch records reads too. The 20 newest stay.
export function setLastCommit(key, branch, c) {
  const rest = commitsOf(key).filter((x) => !onBranch(branch)(x));
  const all = (c ? [c, ...rest] : rest).sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 20);
  setShared(commitKey(key), all.length === 1 ? all[0] : all.length ? all : null);
}
const ITA = /^1 \.A /;

// Paths of ours still marked intent-to-add (not added by someone since); null if git couldn't tell.
async function stillIntent(root, paths) {
  if (!paths.length) return [];
  const r = await read(root, null, ["--literal-pathspecs", "status", "--porcelain=v2", "-z", "--untracked-files=no", "--", ...paths]);
  if (r.code !== 0) return null;
  return r.stdout.split("\0").filter((e) => ITA.test(e)).map((e) => e.split(" ").slice(8).join(" "));
}

// git's own tidying of a message given with --message: no trailing spaces, no runs of blank lines.
export const tidy = (m) => m.split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

// The short sha git commit names after a clean exit ("[main 1a2b3c4] ..."), or null.
const saidBy = (r) => (r?.code === 0 ? /^\[[^\]\n]* ([0-9a-f]{7,40})\]/m.exec(r.stdout)?.[1] : null) ?? null;

// The commit this request made, {sha, parent, merge (more parents than one)}, or null. A clean exit names it in git's
// output; otherwise HEAD counts if its parent is where the branch was and the message is ours after git's tidying.
async function madeBy(root, r, req) {
  const abbrev = saidBy(r);
  const named = abbrev ? text(await read(root, null, ["rev-parse", "--verify", "-q", `${abbrev}^{commit}`])) || null : null;
  const sha = named ?? (text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null);
  if (!sha || sha === req.head) return null;
  const log = await read(root, null, ["log", "-1", "--no-show-signature", `--format=%P${SEP}%B`, sha, "--"]);
  const [parents = "", message = ""] = log.stdout.split(SEP), all = parents.trim().split(" ").filter(Boolean), parent = all[0] ?? null, merge = all.length > 1;
  if (named) return { sha, parent, merge };
  if (parent !== (req.head ?? null)) return null;
  return r?.code === 0 || tidy(message) === tidy(req.message) ? { sha, parent, merge } : null;
}

// git commit ended and what it made can't be read: what is known, as the start of the result's sentence.
const unread = (said, r, error, cut) => said ? `The commit ${said} was made, but reading it back was cut off (${cut})`
  : `Whether the commit was made is unknown: git commit ${error ? `didn't finish (${error})` : `ended with exit ${r.code}`}, and reading the result was cut off (${cut})`;

// HEAD, its branch and a started operation as they are this moment: the last look before a write that stands on them.
async function tipNow(root) {
  const head = text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null;
  const sym = await read(root, null, ["symbolic-ref", "-q", "HEAD"]);
  return { head, branch: sym.code === 0 ? sym.stdout.trim().replace(/^refs\/heads\//, "") : null, stop: (await repoState(root, null)).stop };
}

const onDisk = async (root, path) => (await exec("sh", ["-c", '[ -e "$1" ] || [ -L "$1" ]', "on-disk", path], { cwd: root }).catch(() => null))?.code === 0;

// Adds to the record of the running write: what a later look needs if the task is cut off.
export function progress(key, extra) {
  const rec = shared(key);
  if (rec?.state === "running") setShared(key, { ...rec, ...extra });
}

// Why these ticked rows can't go into a commit as they are now, or null: Commit and Amend ask it under the lock.
export async function tickedWhy(root, rows, nowRows) {
  const nested = rows.find((r) => r.kind === "repo");
  if (nested) return `${nested.path} is a repository of its own; git would commit it as a submodule link without .gitmodules`;
  const clash = renameClash(rows, nowRows);
  if (clash) return clash;
  const ticked = new Set(rows.filter((r) => !r.orig).map((r) => r.path));
  for (const r of rows.filter((x) => x.orig && !ticked.has(x.orig))) {
    if (await onDisk(root, r.orig)) return `${r.orig} -> ${r.path} is ticked, and a file is on disk under the old name ${r.orig}: the commit would take it. Move it away, or commit it too`;
  }
  return null;
}

// New ticked files get an intent-to-add entry, so that `commit --only` takes them: {fresh, why}.
export async function intendNew(path, req, lock) {
  const fresh = req.rows.filter((r) => r.untracked).map((r) => r.path);
  if (!fresh.length) return { fresh, why: null };
  const add = await gitw(path, req.root, ["--literal-pathspecs", "add", "--intent-to-add", "--", ...fresh], lock);
  if (add.code !== 0) return { fresh, why: joined(add) };
  progress(req.key, { intent: fresh });
  return { fresh, why: null };
}

// git refused before a commit existed: our intent-to-add entries that nobody has added since go. What stays, as a sentence.
export async function takeBackIntent(path, root, fresh, lock) {
  const undo = await stillIntent(root, fresh);
  if (undo === null) return `\nCouldn't check whether ${fresh.join(", ")} are still marked as new in the index (intent-to-add); a "git commit -a" would take them.`;
  if (!undo.length) return "";
  // rm --cached drops an intent-to-add entry without -f and leaves the file on disk.
  const rm = await gitw(path, root, ["--literal-pathspecs", "rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...undo], lock);
  return rm.code !== 0 ? `\nNot taken back: ${undo.join(", ")} stay marked as new in the index (intent-to-add), and a "git commit -a" would take them. git said: ${joined(rm)}` : "";
}

// The ticked files, whole, as they are on disk: `commit --only` takes exactly those paths and leaves whatever else
// is in the index (an agent's `git add`) staged and out of the commit. New files get an intent-to-add entry first;
// that is the only preparation of ours, and the only thing taken back if git refuses before the commit exists.
// req: {root, common, key, branch, head, stop, message, rows (ticked), push?}
export async function commit(req, lock) {
  const path = await loginPath();
  const now = await snapshot(req.root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  const change = now.error ? `the repository can't be read (${now.error})` : changes(req, now);
  if (change) return { ok: false, moved: true, output: `Not committed: the repository changed since you looked (${change}).` };
  if (now.stop) return { ok: false, output: `Not committed: a ${now.stop} is in progress.` };
  const why = await tickedWhy(req.root, req.rows, now.rows);
  if (why) return { ok: false, output: `Not committed: ${why}.` };
  const picked = partsOf(req);
  if (picked.why) return { ok: false, output: `Not committed: ${picked.why}.` };
  if (picked.parts.length) return commitParts(req, path, now, picked.parts, lock);
  const { fresh, why: notAdded } = await intendNew(path, req, lock);
  if (notAdded) return { ok: false, output: `Not committed: ${notAdded}` };
  const paths = req.rows.flatMap(pathsOf);
  let r = null, error = null;
  try { r = await gitw(path, req.root, ["--literal-pathspecs", "commit", "--only", `--message=${req.message}`, "--", ...paths], lock); }
  catch (e) { error = String(e?.message ?? e); }
  const output = r ? joined(r) : "";
  let made = null;
  try { made = await madeBy(req.root, r, req); }
  catch (e) {
    // The record waits for the tip that fits it (undoable).
    const said = saidBy(r);
    setLastCommit(req.key, req.branch, { sha: null, said, parent: req.head, branch: req.branch, message: req.message, paths, pushed: false, at: Date.now() });
    return { ok: false, state: "unknown", ...(said ? { committed: said } : {}), output: `${unread(said, r, error, String(e?.message ?? e))}. Nothing was undone, nothing was pushed.\n${output}`.trim() };
  }
  if (made) {
    const head = made.sha;
    setLastCommit(req.key, req.branch, { sha: head, parent: made.parent, branch: req.branch, message: req.message, paths, pushed: false, at: Date.now() });
    if (error || r.code !== 0) return { ok: false, state: "unknown", committed: head, output: `The commit ${short(head)} was made, but git reported a problem afterwards (${error ?? `exit ${r.code}`}). Nothing was undone.\n${output}`.trim() };
    return { ok: true, committed: head, subject: req.message.split("\n")[0], output };
  }
  if (error) return { ok: false, state: "unknown", output: `The commit didn't finish (${error}): whether it was made is unknown. Nothing was undone; this is the repository as it is now.` };
  const left = await takeBackIntent(path, req.root, fresh, lock);
  return { ok: false, refused: true, output: `${output || `git commit failed (exit ${r.code})`}${left}` };
}

// ---- Commit of part of a file

// Ticked files with only some blocks picked: [{path, from, to, picked, total}], or {why}. req.parts: {path: {from, to,
// picked: [range], total}} as the view read them; all blocks picked is the whole file.
function partsOf(req) {
  const parts = [];
  for (const r of req.rows) {
    const p = req.parts?.[r.path];
    if (!p || p.picked.length === p.total) continue;
    if (r.orig || r.untracked || r.sub || r.kind !== "modified" || !p.picked.length) return { why: `${r.path} can only go whole` };
    parts.push({ path: r.path, ...p });
  }
  return { parts };
}

const zlist = (s) => s.split("\0").filter(Boolean);
// "mode sha" by path, from `ls-files -s -z` or (tree) `ls-tree -r -z`.
function entriesOf(out, tree = false) {
  const m = new Map();
  for (const e of zlist(out)) {
    const tab = e.indexOf("\t"), f = e.slice(0, tab).split(" ");
    if (tab > 0) m.set(e.slice(tab + 1), `${f[0]} ${tree ? f[2] : f[1]}`);
  }
  return m;
}
const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
// Commands on the temporary index; the user's split index and fsmonitor are for the real one.
const TEMP = ["-c", "core.splitIndex=false", "-c", "core.fsmonitor=false"];

// The ticked files into a temporary index, a copy of the real one reset to HEAD: whole ones by git add, partial ones
// as HEAD plus the picked blocks of the snapshot git add took, built twice (a filtered patch and a splice by line
// numbers) and committed only if both give one blob. git commit runs on that index with the hooks as usual; then the
// real index takes the commit's paths. Temporary files are in the worktree's git dir and stay while a git may run.
async function commitParts(req, path, now, parts, lock) {
  const root = req.root, ticked = req.rows.flatMap(pathsOf), names = parts.map((p) => p.path);
  const base = `${now.gitDir}/herdr-part-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, index = `${base}.index`, files = [index];
  const tmp = (args) => gitw(path, root, [...TEMP, ...args], lock, LOCAL, [`GIT_INDEX_FILE=${index}`]);
  const perl = (argv) => toolw(path, root, ["perl", "-e", ...argv], lock, LOCAL, ["LC_ALL=C"]);
  const no = (why, extra = {}) => ({ ok: false, ...extra, output: `Not committed: ${why}` });
  const failed = (r, what) => no(`${what} failed: ${joined(r) || `exit ${r.code}`}`);
  const changed = (file) => no(`${file} changed since you picked its parts. Pick them again.`, { changed: file });
  let keep = false;
  try {
    // -p: git trusts stat data only for entries older than the index file, a fresh copy would hide same-second edits.
    const cp = await toolw(path, root, ["cp", "-p", "--", `${now.gitDir}/index`, index], lock);
    if (cp.code !== 0) return failed(cp, "Copying the index");
    for (const [args, what] of [[["read-tree", "--reset", req.head], "git read-tree"], [["--literal-pathspecs", "add", "-f", "--", ...ticked], "git add"]]) {
      const r = await tmp(args);
      if (r.code !== 0) return failed(r, what);
    }
    const added = await tmp(["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...names]);
    const inHead = await tmp(["--literal-pathspecs", "ls-tree", "-r", "-z", req.head, "--", ...names]);
    if (added.code !== 0 || inHead.code !== 0) return failed(added.code ? added : inHead, "Reading the snapshot");
    const snap = entriesOf(added.stdout), head = entriesOf(inHead.stdout, true);
    for (const p of parts) {
      const [mode, from] = (head.get(p.path) ?? "").split(" "), [mode2, to] = (snap.get(p.path) ?? "").split(" ");
      if (from !== p.from || to !== p.to || mode !== mode2) return changed(p.path);
    }
    for (const [i, p] of parts.entries()) {
      const diff = `${base}.${i}.diff`, pick = `${base}.${i}.pick`, built = `${base}.${i}.built`, keys = p.picked.map(rangeKey);
      files.push(diff, pick, built);
      const d = await tmp([...PICK_GIT, "diff", "--cached", WHOLE, ...PICK_DIFF, `--output=${diff}`, req.head, "--", p.path]);
      if (d.code !== 0) return failed(d, `git diff of ${p.path}`);
      const f = await perl([FILTER, diff, pick, ...keys]);
      if (f.code === 3 || (f.code === 0 && Number(f.stdout.trim()) !== p.total)) return changed(p.path);
      if (f.code !== 0) return failed(f, `The patch of ${p.path}`);
      const u = await tmp(["update-index", "--cacheinfo", head.get(p.path).split(" ")[0], p.from, p.path]);
      if (u.code !== 0) return failed(u, "git update-index");
      const a = await tmp(["-c", "apply.ignoreWhitespace=no", "apply", "--cached", "--whitespace=nowarn", pick]);
      if (a.code !== 0) return failed(a, `git apply of ${p.path}`);
      const got = await tmp(["--literal-pathspecs", "ls-files", "-s", "-z", "--", p.path]);
      const s = await perl([SPLICE, p.from, p.to, built, ...keys]);
      if (s.code !== 0) return failed(s, `The check build of ${p.path}`);
      const h = await gitw(path, root, ["hash-object", "--no-filters", built], lock);
      const one = entriesOf(got.stdout).get(p.path)?.split(" ")[1] ?? null, two = text(h) || null;
      if (!one || one !== two) return no(`the two builds of ${p.path} differ (${short(one)} and ${short(two)}).`);
      if (one === p.from || one === p.to) return no(`the picked blocks of ${p.path} give ${one === p.from ? "it as in HEAD" : "the whole file"}.`);
    }
    const di = await tmp(["diff-index", "--cached", "-z", "--name-only", "--no-renames", req.head, "--"]);
    if (di.code !== 0) return failed(di, "git diff-index");
    const paths = zlist(di.stdout), want = new Set(ticked);
    const stray = paths.filter((x) => !want.has(x)), lost = names.filter((x) => !paths.includes(x));
    if (stray.length || lost.length) return no(stray.length ? `the index to commit has ${stray.join(", ")}, which isn't ticked.` : `${lost.join(", ")} didn't get into the index to commit.`);
    const wt = await tmp(["write-tree"]), tree = text(wt);
    if (!tree) return failed(wt, "git write-tree");
    const was = await read(root, null, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths]);
    if (was.code !== 0) return failed(was, "Reading the index");
    const real = entriesOf(was.stdout), before = Object.fromEntries(paths.map((x) => [x, real.get(x) ?? ""]));
    const partial = { head: req.head, branch: req.branch, tree, paths, before, message: req.message, files };
    progress(req.key, { partial });
    const tip = await tipNow(root);
    if (tip.head !== req.head || tip.branch !== req.branch) return no(`the repository changed meanwhile (${tip.head !== req.head ? `HEAD ${short(req.head)} -> ${short(tip.head)}` : `branch ${req.branch ?? "(detached)"} -> ${tip.branch ?? "(detached)"}`}).`, { moved: true });
    if (tip.stop) return no(`a ${tip.stop} started meanwhile.`, { moved: true });

    let r = null, error = null, made = null;
    try { r = await tmp(["commit", `--message=${req.message}`]); }
    catch (e) { error = String(e?.message ?? e); keep = true; }
    const output = r ? joined(r) : "", subject = req.message.split("\n")[0];
    const mine = (sha, parent, said) => setLastCommit(req.key, req.branch, { sha, said, parent, branch: req.branch, message: req.message, paths: ticked, pushed: false, at: Date.now(),
      parts: Object.fromEntries(parts.map((p) => [p.path, { from: p.from, to: p.to, picked: p.picked, total: p.total }])) });
    try { made = await madeBy(root, r, req); }
    catch (e) {
      // git commit ended and can't be read back: the record waits for the tip that fits it (undoable), Fix index too.
      const said = saidBy(r), cut = String(e?.message ?? e);
      mine(null, req.head, said);
      return { ok: false, state: "unknown", ...(said ? { committed: said } : {}), subject, partial: { ...partial, said }, indexLeft: paths, output,
        indexNote: `${unread(said, r, error, cut)}${said ? ": the index of its files wasn't brought in order." : ". If it was made, the index of its files wasn't brought in order."} Not pushed. Fix index once git answers here.` };
    }
    if (!made) {
      if (error) return { ok: false, state: "unknown", output: `The commit didn't finish (${error}): whether it was made is unknown. Nothing was undone; the real index wasn't touched.` };
      return { ok: false, refused: true, output: output || `git commit failed (exit ${r.code})` };
    }
    const sha = made.sha;
    mine(sha, made.parent);
    if (made.parent !== req.head) {
      return { ok: false, state: "warning", committed: sha, subject, output: `Committed ${short(sha)}, but on top of ${short(made.parent)}, not ${short(req.head)}: something committed right before it, and this commit may undo its changes. Not pushed, the index wasn't touched: look at the commit, Undo it if it's wrong.\n${output}`.trim() };
    }
    if (made.merge) {
      return { ok: false, state: "warning", committed: sha, subject, output: `Committed ${short(sha)}, but as a merge commit: a merge started right before it, and this commit closed it with the tree built here, without what the merge brings. Not pushed, the index wasn't touched. To go back: git reset --soft ${short(req.head)}, then start the merge again.\n${output}`.trim() };
    }
    const fix = { ...partial, sha };
    if (error) return { ok: false, state: "unknown", committed: sha, subject, partial: fix, indexLeft: paths, indexNote: `The commit ${short(sha)} was made, but git didn't finish (${error}): the index of its files wasn't brought in order. Fix index once nothing runs here.`, output };
    const t = await tidyIndex(path, root, fix, lock);
    return { ...told(sha, t, fix), committed: sha, subject, output: [r.code !== 0 ? `git reported a problem after the commit (exit ${r.code}).` : "", output].filter(Boolean).join("\n") };
  } catch (e) {
    keep = true;
    return no(`a step was cut off (${e?.message ?? e}).`);
  } finally {
    if (!keep) await toolw(path, root, ["rm", "-f", "--", ...files], lock).catch(() => {});
  }
}

// After a commit from a temporary index the real index takes the commit's version of its paths (hook-added ones too),
// so what wasn't picked shows as not staged. Left alone: a path whose entry moved since `before` (someone staged it
// meanwhile) and one the commit dropped against the built tree (the index vanished in a hook). Every try looks again:
// nothing is reset once the commit isn't the tip of its branch or another operation started.
// fix: {sha, head (its parent), branch, tree (built), before}.
// {same (tree as built), left (not reset), kept (left alone), moved (what changed under the commit), error}
async function tidyIndex(path, root, fix, lock) {
  const list = async (args) => {
    const r = await read(root, null, args);
    if (r.code !== 0 || r.stdout.length >= CUT) throw new Error(joined(r) || `git ${args[0]}: exit ${r.code}`);
    return r.stdout;
  };
  let same = null;
  try {
    const tree = text(await read(root, null, ["rev-parse", "--verify", "-q", `${fix.sha}^{tree}`])), dropped = new Set();
    if (!tree) throw new Error(`the tree of ${short(fix.sha)} can't be read`);
    same = tree === fix.tree;
    const made = await list(["diff-tree", "-r", "-z", "--no-renames", "--name-only", fix.head, fix.sha]);
    if (!same) {
      const z = zlist(await list(["diff-tree", "-r", "-z", "--no-renames", "--name-status", fix.tree, tree]));
      for (let i = 0; i + 1 < z.length; i += 2) if (z[i] === "D") dropped.add(z[i + 1]);
    }
    const paths = zlist(made).filter((p) => !dropped.has(p));
    if (!paths.length) return { same, left: [], kept: [] };
    const lit = ["--literal-pathspecs"];
    const first = entriesOf(await list([...lit, "ls-files", "-s", "-z", "--", ...paths]));
    const old = entriesOf(await list([...lit, "ls-tree", "-r", "-z", fix.head, "--", ...paths]), true);
    const want = entriesOf(await list([...lit, "ls-tree", "-r", "-z", fix.sha, "--", ...paths]), true);
    const at = (m, p) => m.get(p) ?? "", guard = (p) => p in fix.before ? fix.before[p] : at(old, p);
    const kept = [];
    let left = paths, now = first, last = null, moved = null;
    for (let i = 0; left.length && i < 5; i++) {
      if (i) {
        await exec("sleep", ["0.4"]).catch(() => {});
        now = entriesOf(await list([...lit, "ls-files", "-s", "-z", "--", ...left]));
      }
      const todo = left.filter((p) => at(now, p) !== at(want, p));
      left = todo.filter((p) => at(now, p) === guard(p));
      kept.push(...todo.filter((p) => !left.includes(p)));
      if (!left.length) break;
      const tip = await tipNow(root);
      moved = tip.head !== fix.sha ? `HEAD moved from ${short(fix.sha)} to ${short(tip.head)}`
        : fix.branch !== undefined && tip.branch !== fix.branch ? `the branch changed from ${fix.branch ?? "(detached)"} to ${tip.branch ?? "(detached)"}`
        : tip.stop ? `a ${tip.stop} started` : null;
      if (moved) break;
      last = await gitw(path, root, [...lit, "reset", "-q", fix.sha, "--", ...left], lock);
      const got = entriesOf(await list([...lit, "ls-files", "-s", "-z", "--", ...left]));
      left = left.filter((p) => at(got, p) !== at(want, p));
    }
    return { same, left, kept, moved, error: left.length && last ? joined(last) || `exit ${last.code}` : null };
  } catch (e) {
    return { same, left: fix.paths, kept: [], error: String(e?.message ?? e) };
  }
}

// The result of a partial commit or a Fix index from tidyIndex's answer.
function told(sha, t, fix) {
  const res = { ok: t.same === true && !t.moved }, notes = [];
  if (t.same === false) { res.state = "warning"; notes.push(`The commit ${short(sha)} isn't what was built: a hook changed the index to commit, or it vanished. Not pushed: look at the commit, Undo it if it's wrong.`); }
  if (t.same == null) { res.state = "warning"; notes.push(`Whether the commit ${short(sha)} is what was built is unknown (${t.error}). Not pushed: look at the commit, Undo it if it's wrong.`); }
  if (t.kept.length) notes.push(`Not reset in the index, staged by something else meanwhile: ${t.kept.join(", ")}.`);
  if (t.left.length && t.moved) {
    res.state ??= "warning";
    Object.assign(res, { indexLeft: t.left, partial: fix,
      indexNote: `The commit ${short(sha)} was made, then ${t.moved}: the index was left as it is for ${t.left.join(", ")}. Not pushed. Fix index works while ${short(sha)} is the tip of its branch and no operation is going.` });
  } else if (t.left.length) {
    res.state ??= "warning";
    Object.assign(res, { indexLeft: t.left, partial: fix,
      indexNote: `The commit ${short(sha)} was made, but the index wasn't updated for ${t.left.join(", ")} (${t.error}): they show their committed blocks as staged to undo. Fix index, or in a terminal: git reset -q ${short(sha)} -- ${t.left.map(quote).join(" ")}` });
  }
  if (notes.length) res.hint = notes.join("\n");
  return res;
}

// Fix index of a partial commit's result: the same bringing in order, again, for the record's commit if it is still the
// tip (after a cut-off: HEAD, if it stands on the record's head and has the sha git named; none named - the message). req: {root, partial}
export async function fixIndex(req, lock) {
  const path = await loginPath(), fix = req.partial, root = req.root;
  const now = await snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) return { ok: false, output: `Not fixed: the repository can't be read (${now.error}).` };
  if (now.stop) return { ok: false, output: `Not fixed: a ${now.stop} is in progress.` };
  const head = text(await read(root, null, ["rev-parse", "--verify", "-q", "HEAD"])) || null;
  let sha = fix.sha ?? null;
  if (!sha && head && head !== fix.head) {
    const log = await read(root, null, ["log", "-1", "--no-show-signature", `--format=%P${SEP}%B`, head, "--"]);
    const [parents = "", message = ""] = log.stdout.split(SEP);
    if (parents.trim() === fix.head && (fix.said ? head.startsWith(fix.said) : tidy(message) === tidy(fix.message))) sha = head;
  }
  if (!sha) return { ok: false, output: `Nothing to fix: the commit wasn't made, HEAD is ${short(head)}.` };
  if (head !== sha) return { ok: false, output: `Not fixed: HEAD moved from ${short(sha)} to ${short(head)} since.` };
  const t = await tidyIndex(path, root, { ...fix, sha }, lock);
  const res = told(sha, t, { ...fix, sha });
  return { ...res, ok: !t.left.length, output: t.left.length ? "" : `The index has the commit's version of ${t.kept.length ? "the rest of " : ""}its files now.` };
}

// Temporary files of partial commits cut off long enough ago that no git of theirs runs.
export const sweepParts = (cx, key, gitDir) => withLock(cx, key, (lock) => held(lock, 30000, () =>
  exec("find", [gitDir, "-maxdepth", "1", "-name", "herdr-part-*", "-type", "f", "-mmin", "+60", "-delete"], { timeout: 30000 }).catch(() => null)));

// A commit that couldn't be read back has no sha in its record: once git answers, the tip is it if it stands on the
// record's parent and has the short sha git named; with none named, the record's message (a hook may have changed it).
async function settled(root, key, snap) {
  const c = lastCommit(key, snap.branch);
  if (!c || c.sha || !c.parent || snap.branch !== c.branch || !snap.head || snap.head === c.parent || (c.said && !snap.head.startsWith(c.said))) return c;
  const log = await read(root, null, ["log", "-1", "--no-show-signature", `--format=%P${SEP}%B`, snap.head, "--"]).catch(() => null);
  const [parents = "", message = ""] = log?.code === 0 ? log.stdout.split(SEP) : [];
  if (parents.trim() !== c.parent || (!c.said && tidy(message) !== tidy(c.message))) return c;
  const full = { ...c, sha: snap.head };
  setLastCommit(key, snap.branch, full);
  return full;
}

// The old Undo of the result: this tab made the commit, it is still the tip of the same branch, it has a parent, and
// it isn't on a server. server: serverWhy's answer for the tip when the caller has it.
export async function undoable(root, key, snap, server = undefined) {
  const c = await settled(root, key, snap);
  if (!c?.sha || !c.parent || c.pushed || snap.branch !== c.branch || snap.head !== c.sha) return null;
  return (server !== undefined ? server : await serverWhy(root, key, c.branch, c.sha)) ? null : c;
}

// ---- What may be on a server

// The tips of a branch a push from here started with, newest first: {branch, tips: [sha, ...]}. However the push ended, a cut
// one included, those commits may be on the server. Rename and Restore of the branch carry it, as the reset mark.
const pushKey = (key) => key.replace("workflowGit.op.", "workflowGit.pushed.");
// shared holds a list of {branch, tips}: a branch name is never a key, it may be "__proto__".
const pushesOf = (key) => {
  const v = shared(pushKey(key));
  if (!v) return [];
  return Array.isArray(v) ? v : Object.entries(v).map(([branch, tips]) => ({ branch, tips }));
};
export const pushRecord = (key, branch) => (branch ? pushesOf(key).find((r) => r.branch === branch)?.tips ?? null : null);
export function markPushed(key, branch, tips) {
  const all = pushesOf(key).filter((r) => r.branch !== branch);
  if (tips?.length) all.unshift({ branch, tips });
  setShared(pushKey(key), all.length ? all : null);
}

// Any push of the branch, however it ends, takes the old Undo away: a cut push can publish the commit anyway.
function pushing(key, branch, tip) {
  const c = lastCommit(key, branch);
  if (c && !c.pushed) setLastCommit(key, branch, { ...c, pushed: true });
  if (branch && tip) markPushed(key, branch, [tip, ...(pushRecord(key, branch) ?? []).filter((x) => x !== tip)].slice(0, 10));
}

// Why the commit may be on a server, or null: a server branch here has it, a push of the branch from here started
// when it was in it, or a push may have left no copy here (the branch follows a server branch git doesn't keep, or a
// remote's fetch keeps only some branches: a single-branch or shallow clone).
export async function serverWhy(root, key, branch, sha) {
  const r = await read(root, null, ["for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)", "refs/remotes"]);
  if (r.code !== 0) return `git can't tell whether it is on a server (${joined(r) || `exit ${r.code}`})`;
  if (r.stdout.trim()) return `it is on the server already (${r.stdout.trim().replace(/^refs\/remotes\//, "")}): changing it needs a force push`;
  // The tab's own commit marked pushed counts too: a push from before the record by branch existed.
  const pushes = [...(pushRecord(key, branch) ?? []).map((tip) => [tip, branch]), ...lastCommits(key).filter((c) => c.pushed && c.sha).map((c) => [c.sha, c.branch ?? branch])];
  for (const [tip, b] of pushes) {
    if ((await read(root, null, ["merge-base", "--is-ancestor", sha, tip])).code === 0) return `a push of ${b} was started from here after it was made: it may be on the server`;
  }
  const up = await read(root, null, ["for-each-ref", `--format=%(refname)${SEP}%(upstream)`, `refs/heads/${branch}`]);
  const [, upstream = ""] = lines(up.stdout).map((l) => l.split(SEP)).find((f) => f[0] === `refs/heads/${branch}`) ?? [];
  if (!upstream) {
    const merge = text(await read(root, null, ["config", "--get", `branch.${branch}.merge`])), remote = text(await read(root, null, ["config", "--get", `branch.${branch}.remote`]));
    if (merge && remote && remote !== ".") return `can't tell: ${branch} follows ${merge.replace(/^refs\/heads\//, "")} on ${remote}, and there is no copy of that server branch here (a single-branch or shallow clone?), so it may be there`;
    for (const rm of lines((await read(root, null, ["remote"])).stdout)) {
      if (!await standardFetch(root, null, rm)) return `can't tell: a fetch from ${rm} keeps only some branches here, so a push of ${branch} there leaves no copy to look at (a single-branch or shallow clone?), and it may be there`;
    }
  }
  return null;
}

// ---- Push, publish, pull, fetch

export async function outgoing(root, snap, limit = 50) {
  const t = snap.sync.target, not = t.sha ? [t.sha] : [`--remotes=${t.remote}`];
  const r = await read(root, null, ["log", "--no-show-signature", `--format=%h${SEP}%an${SEP}%s`, "-n", String(limit + 1), snap.head, "--not", ...not, "--"]);
  const rows = lines(r.stdout).map((l) => { const [sha, author, subject] = l.split(SEP); return { sha, author, subject }; });
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

const REJECTED = /^!\t[^\t]*\t\[rejected\] \((non-fast-forward|fetch first)\)/m;

// The confirmed commit into its target, one ref, no tags or submodules along, by sha: a commit made after the
// confirmation stays here. req: snapshot + {key}
export async function push(req, lock) {
  const path = await loginPath();
  pushing(req.key, req.branch, req.head);
  const now = await snapshot(req.root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  const change = now.error ? `the repository can't be read (${now.error})` : changes(req, now, { push: true });
  if (change) return { ok: false, moved: true, output: `Not pushed: the repository changed since you looked (${change}).` };
  if (now.url?.error) return { ok: false, output: `Not pushed: ${now.url.error}` };
  const t = req.sync.target;
  const r = await netw(path, req.root, ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--end-of-options", t.remote, `${req.head}:${t.ref}`], lock);
  const output = joined(r);
  if (r.code !== 0) {
    const hint = REJECTED.test(r.stdout) ? `${t.remote}/${t.name} has commits you don't have here: Fetch, then Pull, or Force push if you rewrote ${req.branch} on purpose.` : null;
    return { ok: false, state: r.code === 124 ? "unknown" : "failed", hint, output };
  }
  if (t.setUpstream) {
    const up = await gitw(path, req.root, ["branch", `--set-upstream-to=${t.remote}/${t.name}`, req.branch], lock);
    if (up.code !== 0) { pushedBranch(req.key, req.branch); return { ok: true, output: `${output}\nPushed, but the upstream wasn't set: ${joined(up)}` }; }
  }
  pushedBranch(req.key, req.branch);
  return { ok: true, output };
}

// The commit, then the push confirmed with it: the commits shown plus the new one, to the target shown. Anything
// that moved meanwhile (the server branch, the address) leaves the commit here, unpushed.
export async function commitAndPush(req, lock) {
  const c = await commit(req, lock);
  if (!c.ok) return c;
  const now = await snapshot(req.root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  const change = now.error ? `the repository can't be read (${now.error})` : changes({ ...req, head: c.committed }, now, { push: true });
  const kept = (why) => ({ ...c, state: "warning", output: `Committed ${short(c.committed)}, not pushed: ${why}.\n${c.output}`.trim() });
  if (change) return kept(`the repository changed (${change})`);
  if (now.sync.state !== "push" && now.sync.state !== "publish") return kept(now.sync.state === "force" ? "the server branch has commits this one doesn't, it needs a force push" : now.sync.why ?? "there is nothing to push");
  const p = await push({ ...now, key: req.key }, lock);
  const index = c.indexLeft ? { indexLeft: c.indexLeft, indexNote: c.indexNote, partial: c.partial, state: p.ok ? "warning" : p.state } : {};
  const hint = [c.hint, p.hint].filter(Boolean).join("\n") || null;
  return { ...p, ...index, hint, committed: c.committed, subject: c.subject, output: [c.output, p.output].filter(Boolean).join("\n") };
}

// Fast-forward to the server branch as it was shown (the last fetch): no merge commit, no stash, no network.
export async function pull(req, lock) {
  const path = await loginPath();
  const now = await snapshot(req.root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  const change = now.error ? `the repository can't be read (${now.error})` : changes(req, now, { pull: true });
  if (change) return { ok: false, moved: true, output: `Not pulled: the repository changed since you looked (${change}).` };
  const r = await gitw(path, req.root, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-edit", req.sync.target.sha], lock);
  const way = r.code !== 0 ? inTheWay(r.stderr) : null;
  return { ok: r.code === 0, output: joined(r), hint: way ? `${way[0].toUpperCase()}${way.slice(1)}. git changed nothing.` : null };
}

// git's "would be overwritten" has two causes that need different hands; the files are listed under each.
// there: where the files are tracked ("on the server", "in <branch>").
export function inTheWay(out, there = "on the server") {
  const listed = (re) => {
    const at = (out ?? "").search(re);
    if (at < 0) return null;
    const files = [];
    for (const l of out.slice(at).split("\n").slice(1)) { if (!/^\s/.test(l) || !l.trim()) break; files.push(l.trim()); }
    return files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
  };
  const mine = listed(/Your local changes to the following files would be overwritten/), stray = listed(/untracked working tree files would be (overwritten|removed)/);
  const parts = [];
  if (mine !== null) parts.push(`uncommitted changes are in the way (${mine}): commit or stash them first${hasLazygit() ? " (lazygit)" : ""}`);
  if (stray !== null) parts.push(`files untracked or ignored here are tracked ${there} (${stray}): move or delete them`);
  return parts.length ? parts.join("; ") : null;
}

export async function fetch(req, lock) {
  const path = await loginPath();
  const unsafe = await unsafeFetch(req.root, null);
  if (unsafe) return { ok: false, output: `Not fetched: ${unsafe}` };
  const remote = req.sync.target?.remote;
  const r = await netw(path, req.root, ["fetch", ...(remote ? ["--end-of-options", remote] : ["--all"])], lock);
  return { ok: r.code === 0, output: joined(r) || "Fetched" };
}

// Every remote of the repository; local branches stay as they are.
export async function fetchAll(req, lock) {
  const path = await loginPath();
  const unsafe = await unsafeFetch(req.root, null);
  if (unsafe) return { ok: false, output: `Not fetched: ${unsafe}` };
  const r = await netw(path, req.root, ["fetch", "--all"], lock);
  return { ok: r.code === 0, state: r.code === 124 ? "unknown" : undefined, output: joined(r) || "Fetched every remote" };
}

// ---- Force push: guard.mjs plans it and runs it, the mod only shows the plan

export const guardJson = (r) => { try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return null; } };

// Whether a force push can be offered here, without asking the server; guard.mjs's answer is cached per state,
// a failure to ask it isn't.
const offered = new Map();
export async function forceOffered(root, snap) {
  const t = snap.sync.target;
  // guard.mjs force pushes only to the upstream: without one it has no target, whatever has the same name.
  if (t?.setUpstream) return `${snap.branch} has no upstream, and ${t.remote}/${t.name} has commits it doesn't. To replace them: set ${t.remote}/${t.name} as the upstream ${upstreamHow()}, then Force push here. To keep them: pull or rebase in ${elsewhere()}`;
  const id = JSON.stringify([root, snap.branch, snap.head, t?.sha]);
  if (offered.has(id)) return offered.get(id);
  const path = await loginPath().catch(() => null);
  if (!path) return "Your login shell gave no PATH: try again";
  const r = await guardw(path, root, ["plan", "--offline"], null).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  const j = guardJson(r);
  if (!j) return `The check before a force push failed: ${joined(r) || `exit ${r.code}`}`;
  const value = j.ok ? null : j.why;
  offered.set(id, value);
  return value;
}

// The plan to confirm: what disappears from the server, asked of the server now.
export async function forcePlan(root) {
  const path = await loginPath();
  const r = await guardw(path, root, ["plan"], null);
  const j = guardJson(r);
  if (!j) throw new Error(`guard.mjs gave no plan: ${joined(r) || `exit ${r.code}`}`);
  return j;
}

// req: {root, key, branch, plan}
export async function force(req, lock) {
  const path = await loginPath(), g = await guardNode(path);
  if (g.why) return { ok: false, output: `Not pushed: ${g.why}` };
  pushing(req.key, req.branch, req.plan?.head ?? (text(await read(req.root, null, ["rev-parse", "--verify", "-q", `refs/heads/${req.branch}`])) || null));
  let r;
  try { r = await guardRun(path, req.root, g.node, ["run", JSON.stringify(req.plan)], lock); }
  catch (e) { return { ok: false, state: "unknown", output: `guard.mjs didn't finish (${e?.message ?? e}): whether the push went through is unknown.` }; }
  const j = guardJson(r);
  if (!j) return { ok: false, state: "unknown", output: `guard.mjs gave no answer: ${joined(r)}` };
  const output = plain(j.output ?? "");
  if (j.ok || j.mismatch) pushedBranch(req.key, req.branch);
  if (j.mismatch) return { ok: true, state: "warning", replaced: j.replaced, output: `Pushed, but careful: ${j.why}\n\n${output}`.trim() };
  if (j.ok) return { ok: true, output };
  if (j.stage === "check") return { ok: false, moved: true, output: `Not pushed: ${j.why}` };
  return { ok: false, state: j.unknown ? "unknown" : "failed", refused: j.refused ?? null, output: `${j.why}\n\n${output}`.trim(),
    hint: j.refused ? `The server has commits that were never in your branch. ${hasLazygit() ? "Look at them in lazygit: pull or rebase them in" : "Look at them in the Log view and pull or rebase in a terminal"}, then force push again.` : null };
}

// ---- Update all

const PLAIN_SKIP = [
  [/checked out at|refusing to fetch into/, "checked out in another worktree"],
  [/non-fast-forward|Not possible to fast-forward|rejected/, "diverged (it moved meanwhile)"],
];
const why = (r) => inTheWay(r.stderr + r.stdout) ?? PLAIN_SKIP.find(([re]) => re.test(r.stderr + r.stdout))?.[1] ?? (joined(r) || `exit ${r.code}`);

// Fetch, then fast-forward every local branch that has a server branch and only fell behind. git refuses everything
// else itself: the current branch moves with its files only by fast-forward (no merge, no autostash), the others through
// `fetch .`, which refuses anything but a fast-forward and any branch checked out in a worktree.
// repos: [{root, key}]; force: roots whose current branch moves even with an agent working there; onlyCurrent: that
// branch only, no fetch; branch: that branch only, after a fetch of its remote.
export async function updateRepo({ root, key }, task, { force = false, path, onlyCurrent = false, branch = null } = {}) {
  const res = { root, updated: [], skipped: [], error: null };
  const lock = take(key, task);
  if (!lock) { res.error = "another git write is running in this repository"; return res; }
  try {
    const unsafe = await unsafeFetch(root, null);
    if (unsafe) { res.error = `skipped: ${unsafe}`; return res; }
    await pruneResetMarks(root, key).catch(() => {});
    if (!onlyCurrent) {
      let from = ["--all"];
      if (branch) {
        const up = await read(root, null, ["for-each-ref", `--format=%(refname)${SEP}%(upstream)${SEP}%(upstream:remotename)`, `refs/heads/${branch}`]);
        const [, upstream, remote] = lines(up.stdout).map((l) => l.split(SEP)).find((f) => f[0] === `refs/heads/${branch}`) ?? [];
        if (!upstream?.startsWith("refs/remotes/") || !remote) { res.error = `${branch} has no branch on a server to update from`; return res; }
        from = ["--end-of-options", remote];
      }
      const f = await netw(path, root, ["fetch", ...from], lock);
      if (f.code !== 0) { res.error = joined(f) || `git fetch failed (exit ${f.code})`; return res; }
    }
    const { stop } = await repoState(root, null);
    // Not symbolic-ref --short: a branch named like a tag comes out as "heads/<name>".
    const current = text(await read(root, null, ["branch", "--show-current"])) || null;
    const refs = await read(root, null, ["for-each-ref", `--format=%(refname)${SEP}%(upstream)${SEP}%(upstream:track)`, "refs/heads"]);
    for (const [ref, upstream, track] of lines(refs.stdout).map((l) => l.split(SEP))) {
      const name = ref.slice("refs/heads/".length);
      // Only branches that follow a server branch; one following a local branch isn't updated from the server.
      if (!upstream?.startsWith("refs/remotes/") || (onlyCurrent && name !== current) || (branch && name !== branch)) continue;
      if (/gone/.test(track)) { res.skipped.push({ name, reason: "its branch on the server is gone" }); continue; }
      const counts = await read(root, null, ["rev-list", "--left-right", "--count", `${upstream}...${ref}`]);
      if (counts.code !== 0) { res.skipped.push({ name, reason: joined(counts) }); continue; }
      const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
      if (!behind) continue;
      if (unsentReset(key, name, text(await read(root, null, ["rev-parse", "--verify", "-q", ref])))) {
        res.skipped.push({ name, reason: "reset in the Git tab and not sent yet: a fast-forward would bring back what the reset replaced. Reset again there" });
        continue;
      }
      if (ahead) { res.skipped.push({ name, reason: `diverged: ${ahead} to push, ${behind} to pull` }); continue; }
      if (name === current) {
        if (stop) { res.skipped.push({ name, reason: `a ${stop} is in progress` }); continue; }
        const working = force ? [] : await agentsIn(root);
        if (working.length) { res.skipped.push({ name, agent: true, reason: `an agent is working here: ${working.map((a) => a.tab).join(", ")}` }); continue; }
        const r = await gitw(path, root, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-edit", upstream], lock);
        if (r.code === 0) res.updated.push({ name, count: behind }); else res.skipped.push({ name, reason: why(r) });
      } else {
        const r = await gitw(path, root, ["fetch", "--no-write-fetch-head", "--no-recurse-submodules", "--no-prune", "--no-tags", ".", `${upstream}:${ref}`], lock);
        if (r.code === 0) res.updated.push({ name, count: behind }); else res.skipped.push({ name, reason: why(r) });
      }
    }
  } catch (e) { res.error = String(e?.message ?? e); }
  finally { release(key, lock); }
  return res;
}

const updateKey = (space) => `workflowGit.updateAll.${space}`;
const updating = globalThis[Symbol.for("herdr.workflowGit.updating")] ??= new Map();
export const updateRecord = (space) => shared(updateKey(space));
export function updateInterrupted(space) {
  const task = updating.get(space);
  return updateRecord(space)?.state === "running" && (!task || task.is_done());
}

// One Update all per space at a time; its table stays in shared until it is closed. Update anyway (force) and the
// Update of one branch (branch, one repository) replace only their repository's row.
export function startUpdateAll(cx, space, repos, { force = null, branch = null } = {}) {
  const was = updating.get(space);
  if (was && !was.is_done()) return false;
  const started = Date.now(), prior = updateRecord(space), one = force ?? (branch ? repos[0]?.root : null);
  const keep = one && prior?.repos ? prior.repos.filter((r) => r.root !== one) : [];
  const title = branch ? `Update ${branch}` : force ? prior?.title ?? "Update all" : "Update all";
  setShared(updateKey(space), { state: "running", title, started, repos: keep, pending: repos.map((r) => r.root) });
  const task = cx.spawn(async () => {
    const done = [...keep];
    let path = null, error = null;
    try { path = await loginPath(); } catch (e) { error = String(e?.message ?? e); }
    for (const repo of repos) {
      const res = error ? { root: repo.root, updated: [], skipped: [], error } : await updateRepo(repo, task, { path, force: force === repo.root, onlyCurrent: force === repo.root, branch });
      done.push(res);
      setShared(updateKey(space), { state: "running", title, started, repos: done, pending: repos.slice(done.length - keep.length).map((r) => r.root) });
    }
    setShared(updateKey(space), { state: "done", title, started, finished: Date.now(), repos: done, pending: [] });
  }, { owner: null });
  updating.set(space, task);
  return true;
}
export const closeUpdateAll = (space) => setShared(updateKey(space), null);
