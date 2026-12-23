#!/opt/homebrew/bin/node
// Force push for lazygit and for the Git tab in Herdr, and the check Herdr runs before it opens lazygit in a repository.
//   guard.mjs check             why lazygit must not open here (no bin/git, a config that undoes this one); exit 3 if there is a reason
//   guard.mjs force-push        force push of the current branch, after a list of what disappears and a typed confirmation
//   guard.mjs plan [--offline]  what a force push would do, as JSON; --offline asks no server and only says whether it can be offered
//   guard.mjs run <plan JSON>   the force push of that plan; refused if the repository or the server differ from it now
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, accessSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

const SEP = "\x1f";
const PROTECTED = ["main", "master"];
const FLAGS = ["--force-with-lease", "--force-if-includes", "--no-follow-tags", "--recurse-submodules=no"];
const LIST = 200;
// Tests shorten the network limits.
const LIMIT = Number(process.env.HERDR_GUARD_TIMEOUT_MS) || 0;
// force-push runs in lazygit's terminal: it prints, asks, and lets git ask for a password there.
let human = false;

function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 512 << 20, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const text = (args) => { const r = git(args); return r.code === 0 ? r.stdout.trim() : ""; };
const lines = (s) => s.split("\n").filter(Boolean);
const short = (sha) => sha ? sha.slice(0, 8) : "none";
const exists = (path) => { try { lstatSync(path); return true; } catch { return false; } };
const key = (k) => human ? ` (${k})` : "";

// A server that stays silent or waits for input ends within the limit. Without a terminal the whole process group goes,
// so a remote helper or ssh started by git doesn't stay behind.
function net(args, timeout, { live = false } = {}) {
  return new Promise((resolve) => {
    const env = human ? process.env : { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const p = spawn("git", args, { env, detached: !human, stdio: [human ? "inherit" : "ignore", "pipe", live ? "inherit" : "pipe"] });
    let stdout = "", stderr = "", timedOut = false, done = false, grace = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(grace);
      resolve({ code: timedOut ? -1 : code, stdout, stderr, timedOut });
    };
    const kill = (signal) => { try { if (human) p.kill(signal); else process.kill(-p.pid, signal); } catch {} };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 3000).unref();
      finish(-1);
    }, timeout);
    p.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; if (live) process.stdout.write(d); });
    p.stderr?.setEncoding("utf8").on("data", (d) => { stderr += d; });
    p.on("error", (e) => { stderr += String(e?.message ?? e); finish(-1); });
    // Something git started can keep the pipes open after git is gone (an ssh master): don't wait for it.
    p.on("exit", (code) => { grace = setTimeout(() => finish(code ?? -1), 500); });
    p.on("close", (code) => finish(code ?? -1));
  });
}

// Repo-level lazygit config replaces the global one (it can bring back hook skipping and force push), and a
// "+" push refspec or mirror makes a plain push forced. Files are looked up as lazygit 0.66.2 does (pkg/gui/gui.go).
export function overrides(cwd = process.cwd()) {
  const r = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--show-superproject-working-tree"], { cwd });
  if (r.code !== 0) return [r.stderr.trim() || "not a git repository"];
  const [worktree, gitDir, common, superproject] = r.stdout.split("\n");
  const repoPath = gitDir === common || superproject ? worktree : dirname(common);
  const files = [join(common, "lazygit.yml")];
  for (let prev = repoPath, dir = dirname(repoPath); dir !== prev; prev = dir, dir = dirname(dir)) files.push(join(dir, ".lazygit.yml"));
  const found = files.filter(exists).map((f) => `${f}: a lazygit config for this repository, it overrides the global one`);
  const config = (args) => {
    const c = git(["-C", worktree, "config", ...args]);
    if (c.code > 1) found.push(`git config can't be read: ${c.stderr.trim()}`);
    return c.code === 0 ? lines(c.stdout).map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)]) : [];
  };
  for (const [key, value] of config(["--get-regexp", "^remote\\..*\\.push$"])) {
    if (value.trim().startsWith("+")) found.push(`${key} = ${value}: a plain push would be a force push`);
  }
  for (const [key, value] of config(["--type=bool", "--get-regexp", "^remote\\..*\\.mirror$"])) {
    if (value === "true") found.push(`${key} = true: a plain push would force every ref`);
  }
  return found;
}

// url.*.insteadOf rewrites the URL again in ls-remote: the server asked would not be the one pushed to.
function rewrites() {
  const r = git(["config", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"]);
  if (r.code > 1) return [`git config can't be read: ${r.stderr.trim()}`];
  return lines(r.stdout).map((l) => `${l}: git rewrites remote URLs, the server can't be checked before the push`);
}

// lazygit from Herdr runs git through bin/git next to this script, which refuses hook skipping.
function wrapper() {
  const path = join(dirname(fileURLToPath(import.meta.url)), "bin", "git");
  try { accessSync(path, constants.X_OK); return []; } catch { return [`${path} is missing: lazygit would be able to skip your hooks`]; }
}

function snapshot() {
  const ids = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (ids.code !== 0) throw new Error(ids.stderr.trim() || "not a git repository");
  const [repo, common] = ids.stdout.split("\n");
  const sym = text(["symbolic-ref", "-q", "HEAD"]);
  return { repo, common, head: text(["rev-parse", "--verify", "-q", "HEAD"]) || null, branch: sym.startsWith("refs/heads/") ? sym.slice(11) : null };
}

// Where a push of this branch goes (@{push}, so pushRemote and push.default count), as one branch on one remote.
function pushTarget(branch) {
  if (text(["config", "--get", "push.default"]) === "nothing") return { why: "push.default is \"nothing\": git has no push target" };
  const refs = git(["for-each-ref", `--format=%(refname)${SEP}%(upstream)${SEP}%(push)${SEP}%(push:remotename)`, `refs/heads/${branch}`]);
  const [, upstream, tracking, remote] = refs.stdout.split("\n").map((l) => l.split(SEP)).find((f) => f[0] === `refs/heads/${branch}`) ?? [];
  if (!tracking || !remote) {
    if (!upstream) return { why: `${branch} has no branch on a remote yet: use Push` };
    const r = git(["rev-parse", "--symbolic-full-name", "@{push}"]);
    return { why: r.stderr.trim().replace(/^fatal: /, "") || "git can't tell where this branch pushes" };
  }
  const prefix = `refs/remotes/${remote}/`;
  const fetch = lines(git(["config", "--get-all", `remote.${remote}.fetch`]).stdout);
  if (!tracking.startsWith(prefix) || !fetch.some((f) => f.replace(/^\+/, "") === `refs/heads/*:${prefix}*`)) {
    return { why: `can't tell which branch on ${remote} ${tracking} stands for (unusual fetch refspec)` };
  }
  const name = tracking.slice(prefix.length);
  return { remote, name, ref: `refs/heads/${name}`, tracking, sha: text(["rev-parse", "--verify", "-q", tracking]) || null };
}

const display = (t) => `${t.remote}/${t.name}`;

function pushUrl(remote) {
  const r = git(["remote", "get-url", "--push", "--all", remote]), list = lines(r.stdout);
  if (r.code !== 0 || !list.length) return { error: r.stderr.trim() || `${remote} has no push URL` };
  if (list.length > 1) return { error: `${remote} pushes to ${list.length} URLs: one push can't be checked against all of them` };
  return { url: list[0] };
}

// The push server's own default branch and its copy of the target, asked now: a local origin/HEAD can be stale or absent.
async function server(url, ref) {
  const timeout = LIMIT || (human ? 120000 : 30000);
  const r = await net(["ls-remote", "--symref", "--end-of-options", url, "HEAD", ref], timeout);
  if (r.timedOut) return { error: `no answer in ${timeout / 1000} s` };
  if (r.code !== 0) return { error: (r.stderr || r.stdout).trim() || "ls-remote failed" };
  const def = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout)?.[1] ?? null;
  const sha = lines(r.stdout).map((l) => l.split("\t")).find((f) => f[1] === ref)?.[0] ?? null;
  if (!def) return { error: `${url} doesn't say which branch is its default` };
  return { def, sha };
}

// The default branch as of the last fetch: enough to not offer a force push, the server decides at the push.
function localDefault(remote) {
  const name = text(["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]);
  return name.startsWith(`${remote}/`) ? name.slice(remote.length + 1) : null;
}

function blocked(branch, t, def) {
  for (const name of new Set([branch, t.name])) {
    if (PROTECTED.includes(name)) return `force push isn't available for ${name}`;
    if (name === def) return `force push isn't available: ${name} is the default branch of ${t.remote}`;
  }
  return null;
}

// --force-if-includes reads the reflog of the local branch named like the server branch, not of the one pushed
// (git 2.54): under another name it refuses always or checks some other branch.
function renamed(branch, t) {
  if (branch === t.name) return null;
  return `force push isn't available: ${branch} pushes to ${display(t)} under another name, and git checks for commits you never had only when the names match`;
}

// Everything a force push depends on, or why it can't be done. Offline: only what the repository itself can tell.
async function makePlan({ offline = false } = {}) {
  const no = (why) => ({ ok: false, why });
  const found = [...overrides(), ...rewrites()];
  if (found.length) return no(`this repository changes what lazygit and push do:\n  ${found.join("\n  ")}`);
  const snap = snapshot();
  if (!snap.branch) return no("detached HEAD, no branch to push");
  if (!snap.head) return no("no commits yet");
  const t = pushTarget(snap.branch);
  if (t.why) return no(t.why);
  const local = blocked(snap.branch, t, offline ? localDefault(t.remote) : null);
  if (local) return no(local);
  if (!t.sha) return no(`${display(t)} isn't here (as of the last fetch): fetch, or use Push`);
  const dest = pushUrl(t.remote);
  if (dest.error) return no(dest.error);
  if (offline) return renamed(snap.branch, t) ? no(renamed(snap.branch, t)) : { ok: true, offline: true };
  if (human) console.log(`Asking ${dest.url} ...`);
  const there = await server(dest.url, t.ref);
  if (there.error) return no(`can't learn ${t.remote}'s default branch (${there.error})`);
  const late = blocked(snap.branch, t, there.def) ?? renamed(snap.branch, t);
  if (late) return no(late);
  if (there.sha !== t.sha) return no(`${dest.url} has ${t.name} at ${short(there.sha)}, ${display(t)} here is ${short(t.sha)}: fetch first${key("f")}, then look at what changed`);
  if (git(["cat-file", "-e", `${there.sha}^{commit}`]).code !== 0) return no(`${short(there.sha)} isn't here: fetch first${key("f")}`);

  const log = git(["log", "--no-show-signature", `--format=%H${SEP}%h${SEP}%an${SEP}%ae${SEP}%s`, there.sha, "--not", snap.head, "--"]);
  if (log.code !== 0) return no(log.stderr.trim());
  const me = text(["config", "--get", "user.email"]).toLowerCase();
  const lost = lines(log.stdout).map((l) => {
    const [sha, abbrev, author, email, subject] = l.split(SEP);
    return { sha, short: abbrev, author, email, subject, other: Boolean(me) && email.toLowerCase() !== me };
  });
  if (!lost.length) return no(`force push isn't needed: nothing on ${display(t)} would be lost, use Push${key("P")}`);
  const plan = { repo: snap.repo, common: snap.common, branch: snap.branch, head: snap.head, remote: t.remote, name: t.name, ref: t.ref,
    tracking: t.tracking, trackingSha: t.sha, url: dest.url, def: there.def, serverSha: there.sha };
  return { ok: true, plan, total: lost.length, others: lost.filter((c) => c.other).length, me: me || null, lost: lost.slice(0, LIST) };
}

function differences(a, b) {
  const out = [];
  if (b.common !== a.common || b.repo !== a.repo) out.push("another repository is at this path");
  if (b.branch !== a.branch) out.push(`branch ${a.branch} -> ${b.branch ?? "(detached)"}`);
  if (b.head !== a.head) out.push(`HEAD ${short(a.head)} -> ${short(b.head)}`);
  if (b.remote !== a.remote || b.ref !== a.ref || b.tracking !== a.tracking) out.push(`push target ${display(a)} -> ${b.remote ? display(b) : "none"}`);
  else if (b.trackingSha !== a.trackingSha) out.push(`${display(a)} ${short(a.trackingSha)} -> ${short(b.trackingSha)} (a fetch?)`);
  if (b.url !== a.url) out.push(`push URL ${a.url} -> ${b.url}`);
  if ("def" in b && b.def !== a.def) out.push(`default branch ${a.def} -> ${b.def}`);
  if ("serverSha" in b && b.serverSha !== a.serverSha) out.push(`${a.name} on the server ${short(a.serverSha)} -> ${short(b.serverSha)}`);
  return out;
}

const PLAIN = { "stale info": "the server branch moved since your last fetch", "remote ref updated since checkout": "the server has commits this branch never had (fetched, but not merged or rebased in)" };

// The push of a confirmed plan. The network goes first, so the last look at the repository stands right before the push.
// The planned HEAD goes by sha, so a commit made meanwhile stays here; the lease takes its value from the tracking ref,
// as an explicit one would switch --force-if-includes off.
async function runPlan(expected) {
  const fresh = await makePlan();
  if (!fresh.ok) return { ok: false, stage: "check", why: `checked again before the push: ${fresh.why}` };
  const changed = differences(expected, fresh.plan);
  const found = [...overrides(), ...rewrites()];
  const now = snapshot(), nt = now.branch ? pushTarget(now.branch) : { why: "detached" }, nd = pushUrl(expected.remote);
  changed.push(...found, ...differences(expected, { ...now, remote: nt.remote, name: nt.name, ref: nt.ref, tracking: nt.tracking, trackingSha: nt.sha, url: nd.url ?? nd.error }));
  if (changed.length) return { ok: false, stage: "check", why: `the repository changed since the list (${[...new Set(changed)].join("; ")}). Look again and retry.` };

  const timeout = LIMIT || 300000, spec = `${expected.head}:${expected.ref}`;
  const r = await net(["-c", "core.abbrev=no", "push", "--porcelain", ...FLAGS, "--end-of-options", expected.remote, spec], timeout, { live: human });
  const output = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
  if (r.timedOut) return { ok: false, stage: "push", unknown: true, why: `the push didn't finish in ${timeout / 1000} s: whether it went through is unknown`, output };
  const row = lines(r.stdout).map((l) => l.split("\t")).find((f) => f.length >= 3 && f[1] === spec);
  if (r.code !== 0 || !row || !/^[+ ]$/.test(row[0])) {
    const reason = row?.[0] === "!" ? /\(([^)]*)\)\s*$/.exec(row[2])?.[1] ?? null : null;
    return { ok: false, stage: "push", refused: reason, why: reason ? `git refused: ${PLAIN[reason] ?? reason}` : `the push failed (exit ${r.code})`, output };
  }
  const replaced = row[2].split(/\.{2,3}/)[0].trim();
  if (replaced !== expected.serverSha) {
    return { ok: true, mismatch: true, replaced, expected: expected.serverSha, output,
      why: `the server had ${replaced}, not ${expected.serverSha} from the list, and it was replaced. Its commits are still here: git log ${replaced}` };
  }
  return { ok: true, replaced, output };
}

async function forcePush() {
  const stop = (why) => { console.log(`\nNot pushed: ${why}`); return 1; };
  const p = await makePlan();
  if (!p.ok) return stop(p.why);
  const { plan, lost } = p, t = plan;
  console.log(`\nForce push ${plan.branch} -> ${display(t)} (${plan.url})`);
  console.log(`git push ${FLAGS.join(" ")} ${plan.remote} ${short(plan.head)}:${plan.ref}`);
  console.log("Refused if the branch moved on the server since your last fetch, or has commits you never had here.");
  console.log("It doesn't protect commits you saw and dropped: check the list.\n");
  console.log(`${p.total} commit(s) disappear from ${display(t)}${p.others ? `, ${p.others} not yours (!)` : ""}${p.me ? "" : " (no user.email: can't tell whose)"}:`);
  for (const c of lost) console.log(`${c.other ? "! " : "  "}${c.short}  ${c.author}  ${c.subject}`);
  if (p.total > lost.length) console.log(`  ... and ${p.total - lost.length} more`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`\nType ${t.name} to force push it, anything else cancels: `)).trim();
  rl.close();
  if (answer !== t.name) return stop("cancelled");
  const r = await runPlan(plan);
  if (r.stage === "check") return stop(r.why);
  if (!r.ok) { console.log(`\nForce push failed: ${r.why}`); return 1; }
  if (r.mismatch) { console.log(`\nPushed, but careful: ${r.why}`); return 4; }
  console.log(`\nDone: ${display(t)} is now ${short(plan.head)}`);
  return 0;
}

const [command, arg] = process.argv.slice(2);
const json = (r, code) => { console.log(JSON.stringify(r)); process.exitCode = code; };
try {
  if (command === "check") {
    const found = [...wrapper(), ...overrides()];
    for (const f of found) console.log(f);
    process.exitCode = found.length ? 3 : 0;
  } else if (command === "force-push") {
    human = true;
    const code = await forcePush();
    // In lazygit's terminal the outcome stays until Enter; a nonzero exit would only add lazygit's own error popup.
    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      await rl.question("\nPress Enter to return");
      rl.close();
    }
    process.exitCode = process.stdin.isTTY ? 0 : code;
  } else if (command === "plan") {
    const r = await makePlan({ offline: arg === "--offline" });
    json(r, r.ok ? 0 : 1);
  } else if (command === "run") {
    let expected = null;
    try { expected = JSON.parse(arg ?? ""); } catch {}
    const fields = ["repo", "common", "branch", "head", "remote", "name", "ref", "tracking", "trackingSha", "url", "def", "serverSha"];
    if (!expected || fields.some((f) => typeof expected[f] !== "string")) json({ ok: false, stage: "check", why: "no plan given: run takes the plan JSON from guard.mjs plan" }, 2);
    else { const r = await runPlan(expected); json(r, r.ok ? (r.mismatch ? 4 : 0) : 1); }
  } else {
    console.error("usage: guard.mjs check | force-push | plan [--offline] | run <plan JSON>");
    process.exitCode = 2;
  }
} catch (e) {
  if (command === "plan" || command === "run") json({ ok: false, stage: "check", why: String(e?.message ?? e) }, 1);
  else { console.log(`\nNot pushed: ${e?.message ?? e}`); process.exitCode = 1; }
}
