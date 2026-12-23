// "The branch was merged: make it a fresh copy of the server's default branch, here and on the server."
// prepare() asks the server, fetches and works out what would happen and what would be lost; describe() turns that into
// the confirmation; run() does it after the confirmation, one step at a time, each step recorded as it ends.
// Nothing here moves a branch past a file git would have to overwrite: the stash keeps tracked changes, the move and
// the catch-up refuse on untracked and ignored files, the push goes through the tab's own push or guard.mjs.
import { exec } from "herdr";
import * as ops from "./gitops.js";
import { hasLazygit, upstreamHow } from "./git.js";

const { read, text, lines, short, SEP } = ops;
const LIST = 200;

const sha = async (root, rev) => text(await read(root, null, ["rev-parse", "--verify", "-q", `${rev}^{commit}`])) || null;
// true, false, or null when git couldn't tell.
async function ancestor(root, a, b) {
  const r = await read(root, null, ["merge-base", "--is-ancestor", a, b]);
  return r.code === 0 ? true : r.code === 1 ? false : null;
}
const stashName = (p) => `Herdr: ${p.branch} before reset to ${p.remote}/${p.def}`;

// ---- What is in the way

// Files git hides from itself (assume-unchanged, skip-worktree): a stash wouldn't keep their edits. paths: only those.
export async function hidden(root, paths = null) {
  if (paths && !paths.length) return [];
  const r = await read(root, null, ["--literal-pathspecs", "ls-files", "-v", "-z", ...(paths ? ["--", ...paths] : [])]);
  return r.stdout.split("\0").filter((e) => /^([a-z]|S) /.test(e)).map((e) => e.slice(2));
}

// Untracked or ignored files where one of the trees puts a file: the same path, a folder with such files where the tree
// has a file, a file where the tree needs a folder; names that differ only in case on a case-insensitive disk.
async function inTheWay(root, trees) {
  const paths = [];
  for (const tree of trees) paths.push(...(await read(root, null, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", tree])).stdout.split("\0").filter(Boolean));
  return inTheWayOf(root, paths);
}

// The same for the paths where something puts files.
export async function inTheWayOf(root, paths) {
  if (!paths.length) return [];
  const fold = text(await read(root, null, ["config", "--type=bool", "--get", "core.ignorecase"])) === "true";
  const k = (p) => fold ? p.toLowerCase() : p;
  const tracked = new Set((await read(root, null, ["ls-files", "-z"])).stdout.split("\0").filter(Boolean).map(k));
  // Without exclude options ls-files lists ignored files too; --directory folds a wholly untracked folder into "dir/".
  const loose = (await read(root, null, ["ls-files", "-z", "--others", "--directory"])).stdout.split("\0").filter(Boolean);
  const entries = new Map(), under = new Map();
  for (const e of loose) {
    const key = k(e.replace(/\/$/, ""));
    entries.set(key, e);
    for (let i = key.indexOf("/"); i > 0; i = key.indexOf("/", i + 1)) if (!under.has(key.slice(0, i))) under.set(key.slice(0, i), e);
  }
  const hits = new Set(), probe = [];
  for (const p of paths) {
    const kp = k(p);
    if (tracked.has(kp)) continue;
    if (entries.has(kp)) { hits.add(entries.get(kp)); continue; }
    if (under.has(kp)) { hits.add(under.get(kp)); continue; }
    for (let i = kp.lastIndexOf("/"); i > 0; i = kp.lastIndexOf("/", i - 1)) {
      const e = entries.get(kp.slice(0, i));
      if (!e) continue;
      if (e.endsWith("/")) probe.push(p); else hits.add(e);
      break;
    }
  }
  // Inside a folder git folded: whether the file itself is there.
  for (let i = 0; i < probe.length; i += 200) {
    const specs = probe.slice(i, i + 200).map((p) => `:(literal${fold ? ",icase" : ""})${p}`);
    const r = await read(root, null, ["ls-files", "-z", "--others", "--", ...specs]);
    for (const f of r.stdout.split("\0").filter(Boolean)) hits.add(f);
  }
  return [...hits].sort();
}

// Something on disk where the stash puts a deleted tracked file back: the path itself, or a file or link where its
// folder goes. The stash would delete it without a word.
export const onDeleted = (root, rows) => somethingAt(root, rows.flatMap((r) => r.kind === "deleted" ? [r.path] : r.orig ? [r.orig] : []));

// Paths where something is on disk already: the path itself, or a file or link where one of its folders goes.
export async function somethingAt(root, paths) {
  const script = `for p; do
  if [ -e "$p" ] || [ -L "$p" ]; then printf '%s\\0' "$p"; continue; fi
  rest=$p; pre=
  while :; do
    case $rest in */*) ;; *) break ;; esac
    pre=\${pre:+$pre/}\${rest%%/*}; rest=\${rest#*/}
    if [ -L "$pre" ] || { [ -e "$pre" ] && [ ! -d "$pre" ]; }; then printf '%s\\0' "$pre"; break; fi
  done
done`;
  const hits = new Set();
  for (let i = 0; i < paths.length; i += 500) {
    const r = await exec("sh", ["-c", script, "sh", ...paths.slice(i, i + 500)], { cwd: root });
    for (const f of r.stdout.split("\0").filter(Boolean)) hits.add(f);
  }
  return [...hits].sort();
}

// What blocks the reset before anything changes, or null.
async function blockers(root, rows, trees) {
  const ita = rows.filter((r) => r.xy === ".A").map((r) => r.path);
  if (ita.length) return { why: `files marked as new in the index without content (intent-to-add): the stash refuses them. "git rm --cached <file>" takes the mark back and keeps the file`, list: ita };
  const hide = await hidden(root);
  if (hide.length) return { why: "git is told to ignore changes to these tracked files (assume-unchanged or skip-worktree): the stash would lose their edits without a word", list: hide };
  const back = await onDeleted(root, rows);
  if (back.length) return { why: "untracked or ignored files are where the stash would put deleted tracked files back: move them away first", list: back };
  const way = await inTheWay(root, trees);
  if (way.length) return { why: "untracked or ignored files are where the new tree puts files: move them away first", list: way };
  return null;
}

// Tracked changes, index and files, as one id: what the stash would take.
async function dirtyId(root) {
  const diff = "git --no-optional-locks -c core.fsmonitor=false diff --no-ext-diff --no-textconv --binary";
  const r = await exec("sh", ["-c", `set -o pipefail 2>/dev/null; { ${diff} --cached HEAD -- && echo @@ && ${diff} --; } | git hash-object --stdin`], { cwd: root });
  return r.code === 0 ? r.stdout.trim() : `unreadable: ${r.stderr.trim()}`;
}

// ---- Is it in the default branch already

// Everything in tip is in target when merging tip into target changes nothing: true for merge, squash and rebase alike.
// Merge drivers would decide for themselves, so every configured one fails here (a conflict, never a false "all in"),
// and attributes come from an empty tree; a merge attribute in .git/info/attributes can't be switched off: can't tell.
async function verdict(root, target, tip) {
  if (tip === target || await ancestor(root, tip, target)) return { in: true };
  const info = text(await read(root, null, ["rev-parse", "--git-path", "info/attributes"]));
  const attrs = info ? await exec("cat", [info], { cwd: root }).catch(() => null) : null;
  if (attrs?.code === 0 && /(^|\s)[-!]?merge(\s|=|$)/m.test(attrs.stdout)) return { in: false, cant: `${info} sets merge attributes` };
  const drivers = lines((await read(root, null, ["config", "--get-regexp", "^merge\\..*\\.driver$"])).stdout).map((l) => l.split(" ")[0]);
  const empty = text(await read(root, null, ["hash-object", "-t", "tree", "/dev/null"]));
  const r = await exec("/usr/bin/env", ["GIT_ATTR_NOSYSTEM=1", "git", "--no-optional-locks", ...drivers.flatMap((d) => ["-c", `${d}=false`]),
    "-c", "merge.default=text", "-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`, "merge-tree", "--write-tree", "--name-only", "--no-messages", target, tip], { cwd: root });
  const out = r.stdout.split("\n");
  if (r.code === 1) return { in: false, conflict: true, files: out.slice(1, out.indexOf("", 1) < 0 ? undefined : out.indexOf("", 1)).filter(Boolean) };
  if (r.code !== 0) return { in: false, cant: r.stderr.trim().split("\n").pop() || `exit ${r.code}` };
  const tree = out[0].trim(), want = text(await read(root, null, ["rev-parse", `${target}^{tree}`]));
  if (tree === want) return { in: true };
  return { in: false, files: lines((await read(root, null, ["diff-tree", "-r", "--name-only", "--no-renames", want, tree])).stdout) };
}

// ---- Before the confirmation

// The local default branch: where it is against the target and whether a worktree holds it (checked out, or in a
// rebase or bisect there).
async function localDefault(root, def, target) {
  const d = await sha(root, `refs/heads/${def}`);
  if (!d) return { name: def, sha: null, mode: "absent" };
  const held = await exec("sh", ["-c", `git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r w; do
  g=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || continue
  for f in "$g/rebase-merge/head-name" "$g/rebase-apply/head-name" "$g/BISECT_START"; do [ -f "$f" ] && printf '%s\\t%s\\n' "$w" "$(cat "$f")"; done
  printf '%s\\t%s\\n' "$w" "$(git -C "$w" symbolic-ref -q HEAD)"
done`], { cwd: root }).catch(() => null);
  const where = lines(held?.stdout ?? "").map((l) => l.split("\t")).find(([, b]) => b === `refs/heads/${def}` || b === def)?.[0];
  if (where) return { name: def, sha: d, mode: "busy", where };
  if (d === target) return { name: def, sha: d, mode: "equal" };
  if (await ancestor(root, d, target)) return { name: def, sha: d, mode: "ff", count: Number(text(await read(root, null, ["rev-list", "--count", `${d}..${target}`]))) || 0 };
  const own = lines((await read(root, null, ["log", "--no-show-signature", `--format=%h${SEP}%s`, "-n", "5", d, "--not", target, "--"])).stdout).map((l) => l.split(SEP).join("  "));
  return { name: def, sha: d, mode: "own", count: Number(text(await read(root, null, ["rev-list", "--count", d, "--not", target]))) || 0, own };
}

// Server commits never in the local branch's reflog (newest 200 entries): git's if-includes check lets a force push
// replace the server tip only if one of those entries has it. git looks at fewer entries: a forecast, git decides.
async function neverHere(root, branch, server, head) {
  const log = lines((await read(root, null, ["reflog", "show", "--format=%H", "-n", "200", `refs/heads/${branch}`, "--"])).stdout);
  const r = await read(root, null, ["log", "--no-show-signature", `--format=%h${SEP}%an${SEP}%s`, "-n", "20", server, "--not", head, ...log, "--"]);
  return lines(r.stdout).map((l) => l.split(SEP).join("  "));
}

// Everything the confirmation shows and run() checks again: {ok: true, plan} or {ok: false, why, list?}.
// snap: the tab's snapshot with key; lock: the repository's, held by the caller.
export async function prepare(snap, lock) {
  const no = (why, list) => ({ ok: false, why, list });
  const root = snap.root, t0 = snap.sync?.target;
  if (!snap.branch) return no("HEAD isn't on a branch");
  if (snap.stop) return no(`a ${snap.stop} is in progress`);
  if (snap.rows.some((r) => r.kind === "conflict")) return no("there are unmerged files");
  if (!t0) return no(snap.sync?.why ?? "this branch has no place on a server");
  for (const name of new Set([snap.branch, t0.name])) if (ops.PROTECTED.includes(name)) return no(`${name} is a main branch: it isn't reset to anything`);
  const path = await ops.loginPath();
  const unsafe = await ops.unsafeFetch(root, null);
  if (unsafe) return no(unsafe);
  const url = await ops.pushUrl(root, null, t0.remote);
  if (url.error) return no(url.error);

  // One question to the server: its default branch and where this branch is there.
  const ls = await ops.netw(path, root, ["ls-remote", "--symref", "--end-of-options", url.url, "HEAD", t0.ref], lock);
  if (ls.code === 124) return no(`${url.url} didn't answer: no reset without the fresh ${t0.remote} default branch`);
  if (ls.code !== 0) return no(`can't ask ${url.url}: ${ops.joined(ls) || `exit ${ls.code}`}`);
  const def = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(ls.stdout)?.[1] ?? null;
  const rows = lines(ls.stdout).map((l) => l.split("\t"));
  const defSha = rows.find((f) => f[1] === "HEAD" && !f[0].startsWith("ref:"))?.[0] ?? null;
  const serverSha = rows.find((f) => f[1] === t0.ref)?.[0] ?? null;
  if (!def || !defSha) return no(`${url.url} doesn't say which branch is its default`);
  if (def === snap.branch || def === t0.name) return no(`${def} is the default branch of ${t0.remote}: it isn't reset to itself`);

  const f = await ops.netw(path, root, ["fetch", "--end-of-options", t0.remote], lock);
  if (f.code !== 0) return no(`fetch from ${t0.remote} failed: ${ops.joined(f) || `exit ${f.code}`}`);
  const target = await sha(root, `refs/remotes/${t0.remote}/${def}`);
  if (target !== defSha) return no(`${t0.remote}/${def} here is ${short(target)}, the server said ${short(defSha)}: it moved meanwhile, try again`);
  // fetch makes a missing origin/HEAD but never moves a stale one; guard.mjs and the tab read it offline.
  const headWas = text(await read(root, null, ["symbolic-ref", "-q", `refs/remotes/${t0.remote}/HEAD`])) || null;
  if (headWas !== `refs/remotes/${t0.remote}/${def}`) {
    const h = await ops.gitw(path, root, ["symbolic-ref", "-m", "Herdr Git tab: the server's default branch", `refs/remotes/${t0.remote}/HEAD`, `refs/remotes/${t0.remote}/${def}`], lock);
    if (h.code !== 0) return no(`${t0.remote}/HEAD couldn't be set to ${def}: ${ops.joined(h)}`);
  }
  let tracked = await sha(root, t0.tracking), removed = false;
  if (!serverSha && tracked) {
    // Deleted on the server after the merge: the stale copy here would make guard.mjs and the push wait for a fetch.
    const d = await ops.gitw(path, root, ["update-ref", "-d", t0.tracking, tracked], lock);
    if (d.code !== 0) return no(`${t0.tracking} is gone on the server and couldn't be removed here: ${ops.joined(d)}`);
    tracked = null; removed = true;
  }
  if ((serverSha ?? null) !== tracked) return no(`${t0.remote}/${t0.name} here is ${short(tracked)}, the server said ${short(serverSha)}: it moved meanwhile, try again`);

  const now = await ops.snapshot(root, null);
  if (now.branch !== snap.branch) return no(`the branch changed: ${snap.branch} -> ${now.branch ?? "(detached)"}`);
  if (now.stop) return no(`a ${now.stop} is in progress`);
  const t = now.sync.target, head = now.head, server = serverSha;
  if (!t || t.remote !== t0.remote || t.ref !== t0.ref) return no("where this branch pushes changed: look again");

  const send = !server ? (t.setUpstream && !removed && !t0.gone ? "none" : "publish")
    : server === target ? "nothing" : await ancestor(root, server, target) ? "push" : "force";
  if (head === target && (send === "nothing" || send === "none")) return no(`${snap.branch} is already ${t0.remote}/${def} (${short(target)})`);
  // Catching up lets the safe force push replace server commits never here; at the target already, only if there are any.
  const catchUp = send === "force" && head !== server && await ancestor(root, head, server)
    && (head !== target || (await neverHere(root, snap.branch, server, head)).length) ? server : null;

  if (send === "force") {
    if (t.setUpstream) return no(`${snap.branch} has no upstream, and ${t.remote}/${t.name} needs replacing: set it as the upstream ${upstreamHow()}, then reset here`);
    const gr = await ops.guardw(path, root, ["plan", "--offline"], lock), g = ops.guardJson(gr);
    if (!g) return no(`the check before a force push failed: ${ops.joined(gr) || `exit ${gr.code}`}`);
    if (!g.ok) return no(`a force push isn't available here: ${g.why}`);
    if (!catchUp && !await ancestor(root, server, head)) {
      const never = await neverHere(root, snap.branch, server, head);
      if (never.length) return no(`${t.remote}/${t.name} has commits that were never in ${snap.branch} here, and a safe force push won't replace them: look at them in ${hasLazygit() ? "lazygit" : "the Log view"} first`, never);
    }
  }

  // Already at the target with nothing to catch up: only the send is left, the files stay as they are.
  const move = Boolean(catchUp) || head !== target;
  // Without a reflog the old tip can't be checked after the move, and isn't kept anywhere.
  if (move && (await read(root, null, ["reflog", "exists", `refs/heads/${snap.branch}`])).code !== 0
    && text(await read(root, null, ["config", "--type=bool", "--get", "core.logAllRefUpdates"])) === "false") {
    return no(`${snap.branch} has no reflog (core.logAllRefUpdates is false): its old tip couldn't be checked after the move or found again. Turn it on: git config core.logAllRefUpdates true`);
  }
  const changed = move ? now.rows.filter((r) => !r.untracked) : [];
  const block = move ? await blockers(root, now.rows, catchUp ? [target, catchUp] : [target]) : null;
  if (block) return no(block.why, block.list);

  const tips = [{ who: "here", sha: catchUp ?? head }];
  if (server && !await ancestor(root, server, catchUp ?? head)) tips.push({ who: "server", sha: server });
  for (const tip of tips) Object.assign(tip, await verdict(root, target, tip.sha));

  const ends = [head, server].filter(Boolean);
  const me = text(await read(root, null, ["config", "--get", "user.email"])).toLowerCase();
  const here = new Set(lines((await read(root, null, ["rev-list", head, "--not", target])).stdout));
  const there = server ? new Set(lines((await read(root, null, ["rev-list", server, "--not", target])).stdout)) : new Set();
  const total = Number(text(await read(root, null, ["rev-list", "--count", ...ends, "--not", target]))) || 0;
  const list = lines((await read(root, null, ["log", "--no-show-signature", `--format=%H${SEP}%h${SEP}%an${SEP}%ae${SEP}%s`, "-n", String(LIST), ...ends, "--not", target, "--"])).stdout)
    .map((l) => { const [full, abbrev, author, email, subject] = l.split(SEP); return { sha: full, short: abbrev, author, subject, other: Boolean(me) && email.toLowerCase() !== me, where: here.has(full) && there.has(full) ? "both" : here.has(full) ? "here" : "server" }; });
  const [subject, date, author] = (await read(root, null, ["log", "-1", "--no-show-signature", `--format=%s${SEP}%ad${SEP}%an`, "--date=format:%Y-%m-%d %H:%M", target, "--"])).stdout.trim().split(SEP);
  const catchInfo = catchUp ? lines((await read(root, null, ["log", "--no-show-signature", `--format=%an`, `${head}..${catchUp}`, "--"])).stdout) : [];
  const fetchUrl = text(await read(root, null, ["remote", "get-url", "--", t.remote]));

  return { ok: true, plan: {
    root, key: snap.key, common: now.common, branch: snap.branch, head, stop: null, move,
    headWas: headWas === `refs/remotes/${t.remote}/${def}` ? null : headWas ? headWas.replace(/^refs\/remotes\//, "") : "none",
    remote: t.remote, def, target, targetInfo: { subject, date, author }, url: url.url, fetchUrl,
    server: { name: t.name, ref: t.ref, tracking: t.tracking, sha: server, removed, setUpstream: t.setUpstream },
    send, catchUp, catchUpBy: catchInfo,
    forceShas: send === "force" ? lines((await read(root, null, ["log", "--no-show-signature", "--format=%H", "-n", String(LIST), server, "--not", target, "--"])).stdout) : [],
    forceTotal: send === "force" ? Number(text(await read(root, null, ["rev-list", "--count", server, "--not", target]))) || 0 : 0,
    tips, lost: { total, others: list.filter((c) => c.other).length, list },
    dirty: { files: changed.map((r) => r.orig ? `${r.orig} -> ${r.path}` : r.path), id: changed.length ? await dirtyId(root) : null },
    local: await localDefault(root, def, target),
  } };
}

// The confirmation: {title, ok, danger, lines: [string | {text, warn, good}], listTitle, list, more, tick}.
export function describe(p, repoName) {
  const at = `${p.remote}/${p.def}`, mine = `${p.remote}/${p.server.name}`;
  const tipName = (tip) => tip.who === "server" ? mine : p.branch;
  const files = (list) => list.length > 8 ? `${list.slice(0, 8).join(", ")} and ${list.length - 8} more` : list.join(", ");
  const verdict = (tip) => tip.in ? { good: true, text: `Everything in ${tipName(tip)} is already in ${p.def}.` }
    : tip.cant ? { warn: true, text: `${tipName(tip)}: can't tell whether it is in ${p.def} (${tip.cant}). Take it as not in.` }
    : tip.conflict ? { warn: true, text: `${tipName(tip)} is not in ${p.def}: it conflicts with it in ${files(tip.files)}.` }
    : { warn: true, text: `${tipName(tip)} is not in ${p.def}: it would still change ${files(tip.files)}.` };
  const send = {
    none: `${p.branch} was never published: it stays local, nothing is sent.`,
    publish: `${mine} is gone on the server: it is created again at ${short(p.target)}.`,
    nothing: `${mine} is already ${short(p.target)}: nothing to send.`,
    push: `${mine} moves forward to ${short(p.target)}: a plain push.`,
    force: { warn: true, text: `${mine} is replaced by a force push: ${p.forceTotal} commit(s) disappear from it (in the list).` },
  }[p.send];
  const l = p.local, local = {
    absent: null,
    equal: `Local ${l.name} is already ${short(p.target)}.`,
    ff: `Local ${l.name} fast-forwards by ${l.count} commit(s).`,
    busy: `Local ${l.name} is checked out (or being rebased) in ${l.where}: it is not touched.`,
    own: { warn: true, text: `Local ${l.name} has ${l.count} commit(s) of its own (${(l.own ?? []).join("; ")}${l.count > (l.own?.length ?? 0) ? "; ..." : ""}): it stays as is unless ticked below. It is never pushed.` },
  }[l.mode];
  const out = [
    `${p.branch} becomes ${at}: ${short(p.target)}  ${p.targetInfo.subject} (${p.targetInfo.date}, ${p.targetInfo.author}).`,
    p.fetchUrl && p.fetchUrl !== p.url ? `Fetched from ${p.fetchUrl}, pushed to ${p.url}.` : `Server: ${p.url}.`,
    p.headWas ? `${p.remote}/HEAD here said ${p.headWas}: set to ${p.def}, as the server says.` : null,
    p.catchUp ? `First ${p.branch} fast-forwards to ${mine} (${short(p.catchUp)}): ${p.catchUpBy.length} commit(s) by ${[...new Set(p.catchUpBy)].join(", ")}. Then the force push replaces only what you have here.` : null,
    ...p.tips.map(verdict),
    p.dirty.files.length ? `Uncommitted changes go to the stash as "${stashName(p)}" with the date, not deleted: ${files(p.dirty.files)}. Untracked and ignored files stay.` : null,
    send,
    local,
  ].filter(Boolean);
  const where = { here: "here  ", server: "server", both: "both  " };
  return {
    title: `${repoName}: reset ${p.branch} to ${at}`,
    ok: p.send === "force" ? "Reset and force push" : p.send === "push" || p.send === "publish" ? "Reset and push" : "Reset",
    danger: p.tips.some((t) => !t.in),
    lines: out,
    listTitle: p.lost.total ? `${p.lost.total} commit(s) leave ${p.branch}${p.lost.others ? `, ${p.lost.others} not yours` : ""}:` : null,
    list: p.lost.list.map((c) => ({ text: `${c.short}  ${where[c.where]}  ${c.author}  ${c.subject}`, other: c.other })),
    more: p.lost.total - p.lost.list.length,
    tick: l.mode === "own" ? { label: `Also reset local ${l.name} to ${at} (its ${l.count} commit(s) stay only in its reflog)`, on: false } : null,
  };
}

// ---- After the confirmation

const PRE_PUSH = /pre-push hook declined|PUSH BLOCKED/;

// req: {root, key, plan, anyway (agents warned and confirmed), resetLocal (the tick)}
export async function run(req, lock) {
  const p = req.plan, root = p.root, at = `${p.remote}/${p.def}`, mine = `${p.remote}/${p.server.name}`;
  const path = await ops.loginPath();
  const done = [];
  const step = (s) => { done.push(s); ops.progress(req.key, { steps: [...done] }); };
  const finish = (ok, state, extra = {}) => ({ ok, state, steps: done, resetTo: p.target, output: done.join("\n"), ...extra });
  const stashNote = () => done.some((s) => s.startsWith("Stashed")) ? ` Your uncommitted changes are in the stash "${stashName(p)}": Log view, Stash group, Apply or Pop it there.` : "";

  // The last look: everything shown still holds.
  const moved = [];
  const now = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
  if (now.error) moved.push(`the repository can't be read (${now.error})`);
  else {
    const c = ops.changes(p, now);
    if (c) moved.push(c);
    if (await sha(root, `refs/remotes/${at}`) !== p.target) moved.push(`${at} moved (a fetch?)`);
    if (await sha(root, p.server.tracking) !== p.server.sha) moved.push(`${mine} moved (a fetch?)`);
    if ((now.url?.url ?? null) !== p.url) moved.push(`push address ${p.url} -> ${now.url?.url ?? now.url?.error}`);
    if (!sameTarget(now, p)) moved.push(`where ${p.branch} pushes: ${mine} -> ${now.sync?.target ? `${now.sync.target.remote}/${now.sync.target.name}` : "nowhere"}`);
    if (await sha(root, `refs/heads/${p.def}`) !== p.local.sha) moved.push(`local ${p.def} moved`);
    const id = p.move && now.rows.some((r) => !r.untracked) ? await dirtyId(root) : null;
    if (id !== p.dirty.id) moved.push("the uncommitted changes changed");
    if (!req.anyway) {
      const agents = await ops.agentsIn(root);
      if (agents.length) moved.push(`an agent started working here: ${agents.map((a) => a.tab).join(", ")}`);
    }
    if (!moved.length && p.move) {
      const block = await blockers(root, now.rows, p.catchUp ? [p.target, p.catchUp] : [p.target]);
      if (block) moved.push(`${block.why}: ${block.list.join(", ")}`);
    }
  }
  if (moved.length) return { ok: false, moved: true, output: `Nothing done: ${moved.join("; ")}. Look again.` };

  if (p.dirty.id) {
    const before = await sha(root, "refs/stash");
    const when = new Date(), pad = (n) => String(n).padStart(2, "0");
    const name = `${stashName(p)} ${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
    const r = await ops.gitw(path, root, ["stash", "push", `--message=${name}`], lock);
    const after = await sha(root, "refs/stash");
    if (after && after !== before) step(`Stashed: "${name}" (${short(after)}).`);
    if (r.code !== 0) return finish(false, "failed", { output: [...done, `Not done: the stash failed, nothing else was changed.${stashNote()}`, ops.joined(r)].join("\n") });
  }

  if (p.catchUp) {
    const r = await ops.gitw(path, root, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-edit", p.catchUp], lock);
    const head = await sha(root, "HEAD");
    if (r.code !== 0 || head !== p.catchUp) return finish(false, "failed", { output: [...done, `Stopped at the catch-up to ${mine} (${short(p.catchUp)}): ${p.branch} is ${short(head)}, nothing else was changed.${stashNote()}`, ops.joined(r)].join("\n") });
    step(`Fast-forwarded ${p.branch} to ${mine} (${short(p.catchUp)}) first.`);
  }

  const was = p.catchUp ?? p.head;
  // Marked before the move: a reload right after it must not leave the branch moved and unmarked.
  const sent = (value) => ops.markReset(req.key, p.branch, value === true ? null : { branch: p.branch, target: p.target, sent: value });
  const markWas = ops.resetMark(req.key, p.branch);
  sent(false);
  const move = p.move ? await ops.gitw(path, root, ["checkout", "--no-overwrite-ignore", "-B", p.branch, p.target], lock) : null;
  if (!move) step(`${p.branch} is already ${short(p.target)}: not moved.`);
  else if (move.code !== 0) {
    const h = await sha(root, "HEAD");
    if (h !== p.target) ops.markReset(req.key, p.branch, markWas);
    return finish(false, "failed", { output: [...done, `Stopped at the move to ${at}: git ended with an error, ${p.branch} is at ${short(h)}.${stashNote()}`, ops.joined(move)].join("\n") });
  }
  const prev = move ? await beforeMove(root, p.branch, p.target) : was;
  if (move && !prev) {
    return finish(false, "warning", { output: [...done, `${p.branch} is ${short(p.target)} now, but its reflog has no entry for the move: whether a commit left the branch at the last moment can't be checked. It was at ${was} when shown. Nothing was sent.${stashNote()}`].join("\n") });
  }
  if (move) step(`${p.branch}: ${short(prev)} -> ${short(p.target)}. The old tip stays in the reflog: git branch <name> ${prev}`);
  if (prev !== was) {
    return finish(false, "warning", { output: [...done, `Careful: ${p.branch} was at ${prev}, not at ${short(was)} as shown: a commit made at the last moment left the branch. Get it back with git branch <name> ${prev}. Nothing was sent.${stashNote()}`].join("\n") });
  }

  if (p.send === "push" || p.send === "publish" || p.send === "force") {
    const notSent = (why, extra = "") => finish(false, "failed", { hint: PRE_PUSH.test(extra) ? hookHint(p) : null,
      output: [...done, `Not sent: ${why}. Here ${p.branch} is already ${at}; ${mine} on the server is as it was.${stashNote()}`, extra].filter(Boolean).join("\n") });
    // The push ran out of time or its answer was lost: it may have gone through.
    const unknown = (extra) => { sent(null); return finish(false, "unknown", {
      output: [...done, `Sent, but whether it went through is unknown. Here ${p.branch} is already ${at}; Fetch and look at ${mine} before doing it again.${stashNote()}`, extra].filter(Boolean).join("\n") }); };
    const fresh = await ops.snapshot(root, null).catch((e) => ({ error: String(e?.message ?? e) }));
    if (fresh.error) return notSent(`the repository can't be read (${fresh.error})`);
    if (fresh.head !== p.target || fresh.branch !== p.branch) {
      const extra = fresh.head ? text(await read(root, null, ["log", "-1", "--no-show-signature", "--format=%h %an: %s", fresh.head, "--"])) : "";
      return notSent(`${fresh.branch ?? "HEAD"} is ${short(fresh.head)}, not ${short(p.target)}: a commit was made after the reset (${extra}), and it isn't sent`);
    }
    if (await sha(root, p.server.tracking) !== p.server.sha) return notSent(`${mine} moved (a fetch?)`);
    if ((fresh.url?.url ?? null) !== p.url) return notSent(`the push address changed to ${fresh.url?.url ?? fresh.url?.error}`);
    if (!sameTarget(fresh, p)) return notSent(`${p.branch} pushes to ${fresh.sync?.target ? `${fresh.sync.target.remote}/${fresh.sync.target.name}` : "nowhere"} now, not ${mine}`);
    sent(null);
    if (p.send === "force") {
      const gr = await ops.guardw(path, root, ["plan"], lock), g = ops.guardJson(gr);
      if (!g || !g.ok) { sent(false); return notSent(g ? `guard.mjs: ${g.why}` : `guard.mjs gave no plan: ${ops.joined(gr) || `exit ${gr.code}`}`); }
      const off = [];
      if (g.plan.head !== p.target) off.push(`HEAD ${short(g.plan.head)}`);
      if (g.plan.serverSha !== p.server.sha) off.push(`${mine} on the server ${short(g.plan.serverSha)}`);
      if (g.plan.def !== p.def) off.push(`default branch ${g.plan.def}`);
      if (g.total !== p.forceTotal || g.lost.map((c) => c.sha).join() !== p.forceShas.join()) off.push(`${g.total} commit(s) to replace, not the ${p.forceTotal} shown`);
      if (off.length) { sent(false); return notSent(`the force push differs from what was shown (${off.join("; ")})`); }
      const r = await ops.force({ root, key: req.key, branch: p.branch, plan: g.plan }, lock);
      if (!r.ok && r.state === "unknown") return unknown(r.output);
      if (!r.ok) { sent(false); return notSent(r.output.split("\n")[0], r.output); }
      step(`Force pushed: ${mine} is ${short(p.target)}.${r.state === "warning" ? ` ${r.output.split("\n")[0]}` : ""}`);
    } else {
      const r = await ops.push({ ...fresh, key: req.key }, lock);
      if (!r.ok && r.state === "unknown") return unknown(r.output);
      if (!r.ok) { sent(false); return notSent(r.moved ? "the repository changed right before the push" : "the server or a hook refused", r.output); }
      step(`${p.send === "publish" ? "Created" : "Pushed"}: ${mine} is ${short(p.target)}.${r.output.includes("upstream wasn't set") ? " The upstream wasn't set." : ""}`);
    }
  } else step(p.send === "none" ? `${p.branch} was never published: nothing sent.` : `${mine} was already ${short(p.target)}: nothing sent.`);
  sent(true);

  const l = p.local;
  if (l.mode === "ff") {
    const r = await ops.gitw(path, root, ["fetch", "--no-write-fetch-head", "--no-recurse-submodules", "--no-prune", "--no-tags", ".", `${p.target}:refs/heads/${l.name}`], lock);
    step(r.code === 0 ? `Local ${l.name}: ${short(l.sha)} -> ${short(p.target)}.` : `Local ${l.name} not moved: ${ops.joined(r)}`);
  } else if (l.mode === "own" && req.resetLocal) {
    const r = await sha(root, `refs/heads/${l.name}`) !== l.sha ? { code: 1, stdout: "", stderr: "it moved meanwhile" }
      : await ops.gitw(path, root, ["branch", "-f", "--end-of-options", l.name, p.target], lock);
    step(r.code === 0 ? `Local ${l.name}: ${short(l.sha)} -> ${short(p.target)}; its own commits stay in its reflog: git branch <name> ${l.sha}` : `Local ${l.name} not reset: ${ops.joined(r)}`);
  } else if (l.mode === "own") step(`Local ${l.name} not touched: it has ${l.count} commit(s) of its own.`);
  else if (l.mode === "busy") step(`Local ${l.name} not touched: checked out in ${l.where}.`);
  return finish(true, "ok");
}

const sameTarget = (snap, p) => { const t = snap.sync?.target; return Boolean(t) && t.remote === p.remote && t.ref === p.server.ref && t.tracking === p.server.tracking; };

// The branch's value right before "checkout -B" moved it: the entry after the move's own in the reflog (newer entries,
// an agent's commit right after the move, don't count).
async function beforeMove(root, branch, target) {
  const log = lines((await read(root, null, ["reflog", "show", `--format=%H${SEP}%gs`, "-n", "50", `refs/heads/${branch}`, "--"])).stdout).map((l) => l.split(SEP));
  const i = log.findIndex(([h, gs]) => h === target && gs === `branch: Reset to ${target}`);
  return i >= 0 ? log[i + 1]?.[0] ?? null : null;
}

const hookHint = (p) => `Your pre-push hook refused it. For a branch that exists on the server it checks every commit new to it, here every new commit of ${p.def}, others' included; Push or Force push from here hits the same hook.`;
