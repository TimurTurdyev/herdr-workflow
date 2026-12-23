import { exec } from "herdr";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const SEP = "\x1f";
const git = (root, on, args, timeout) => exec("git", [...READ, ...args], { cwd: root, on, timeout });

export const SCOPES = [
  { id: "head", label: "Current", args: ["HEAD"] },
  { id: "local", label: "Local", args: ["--branches", "HEAD"] },
  // refs/stash stays out: --all would draw every stash as a branch.
  { id: "all", label: "All", args: ["--branches", "--remotes", "--tags", "HEAD"] },
];

// Any ref move (commit, checkout, fetch, rebase) changes this, a plain file edit does not.
export async function refsSignature(root, on) {
  const r = await git(root, on, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
  const head = await git(root, on, ["rev-parse", "HEAD"]);
  // Two branches on one commit: only the symbolic HEAD tells a checkout between them.
  const branch = await git(root, on, ["symbolic-ref", "-q", "HEAD"]);
  return `${branch.stdout.trim()} ${head.stdout.trim()}\n${r.stdout}`;
}

// git's own lane colors: 31-36 normal, 1;3x and 9x bright.
function ansiIndex(code) {
  if (!code) return null;
  const parts = code.split(";").map(Number);
  const bold = parts.includes(1);
  for (const n of parts.reverse()) {
    if (n >= 30 && n <= 37) return n - 30 + (bold ? 8 : 0);
    if (n >= 90 && n <= 97) return n - 90 + 8;
  }
  return null;
}

// One cell per graph character: {ch, color}.
function cells(text) {
  const out = [];
  let color = null, last = 0;
  const push = (s) => { for (const ch of s) out.push({ ch, color }); };
  for (const m of text.matchAll(/\x1b\[([\d;]*)m/g)) {
    push(text.slice(last, m.index));
    color = ansiIndex(m[1]);
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  while (out.length && out[out.length - 1].ch === " ") out.pop();
  return out;
}

// git leaves commit marks uncolored: take the lane's color from the rows around.
function colorCommits(rows) {
  const fill = (from, to, step) => {
    for (let i = from; i !== to; i += step) {
      const near = rows[i - step]?.graph;
      if (!near) continue;
      for (const [c, cell] of rows[i].graph.entries()) {
        if (cell.ch === "*" && cell.color === null && near[c]?.color != null) cell.color = near[c].color;
      }
    }
  };
  fill(0, rows.length, 1);
  fill(rows.length - 1, -1, -1);
}

// Full names ("HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1") -> badges,
// so a branch and a tag of one name stay apart; a local branch hides its pushed twin.
export function parseRefs(decoration, remotes) {
  const names = decoration ? decoration.split(", ").filter(Boolean) : [];
  const refs = [];
  for (let raw of names) {
    if (raw === "HEAD") { refs.push({ name: "HEAD", kind: "head", ref: "HEAD" }); continue; }
    const head = raw.startsWith("HEAD -> ");
    if (head) raw = raw.slice(8);
    if (raw.startsWith("tag: ")) raw = raw.slice(5);
    if (raw.startsWith("refs/heads/")) refs.push({ name: raw.slice(11), kind: "local", head, ref: raw });
    else if (raw.startsWith("refs/tags/")) refs.push({ name: raw.slice(10), kind: "tag", ref: raw });
    else if (raw.startsWith("refs/remotes/")) {
      // The longest configured remote that fits: "a/b" before "a".
      const name = raw.slice(13), remote = remotes.filter((r) => name.startsWith(r + "/")).sort((a, b) => b.length - a.length)[0];
      if (!remote || name.endsWith("/HEAD")) continue;
      refs.push({ name, kind: "remote", branch: name.slice(remote.length + 1), ref: raw });
    }
  }
  for (const local of refs.filter(r => r.kind === "local")) {
    const twin = refs.find(r => r.kind === "remote" && r.branch === local.name);
    if (twin) { local.pushed = twin.name; refs.splice(refs.indexOf(twin), 1); }
  }
  return refs.sort((a, b) => Number(Boolean(b.head)) - Number(Boolean(a.head)));
}

// A full ref name as people say it.
export const refLabel = (ref) => ref.replace(/^refs\/(heads|remotes|tags)\//, "");

// grep: commits whose message has this text in any case, without the graph (git would simplify it); flat: no graph.
// remotes: the remote names when the caller has them.
export async function readLog(root, on, { scope, ref, limit, grep = null, flat = false, remotes = null }) {
  remotes ??= (await git(root, on, ["remote"])).stdout.split("\n").filter(Boolean);
  const revs = ref ? ["--end-of-options", ref] : (SCOPES.find(s => s.id === scope) ?? SCOPES[1]).args;
  const shape = grep || flat ? ["--fixed-strings", "--regexp-ignore-case", ...(grep ? [`--grep=${grep}`] : [])] : ["--graph", "--date-order", "--color=always"];
  const args = ["log", ...shape, "--no-show-signature", "--decorate=full",
    `--format=${SEP}%H${SEP}%P${SEP}%D${SEP}%an${SEP}%at${SEP}%s`, "-n", String(limit), ...revs, "--"];
  // Without a UTF-8 locale -i folds only ASCII, and Herdr started from the Dock has none.
  const r = grep ? await exec("env", ["LC_ALL=en_US.UTF-8", "git", ...READ, ...args], { cwd: root, on, timeout: 60000 }) : await git(root, on, args, 60000);
  if (r.code !== 0) {
    const empty = /does not have any commits|unknown revision|bad revision/.test(r.stderr);
    if (empty && !ref) return { rows: [], commits: 0, more: false, unpushed: new Set(), remotes };
    throw new Error(r.stderr.trim() || "git log failed");
  }
  // Commits on no remote at all: what nobody else has seen yet.
  let unpushed = new Set();
  if (remotes.length) {
    const u = await git(root, on, ["rev-list", "--branches", "--not", "--remotes", "-n", "2000"]);
    if (u.code === 0) unpushed = new Set(u.stdout.split("\n").filter(Boolean));
  }
  const rows = [];
  let commits = 0;
  for (const line of r.stdout.split("\n")) {
    if (!line) continue;
    const at = line.indexOf(SEP);
    const graph = cells(at < 0 ? line : line.slice(0, at));
    if (at < 0) { rows.push({ graph }); continue; }
    const [sha, parents, decoration, author, time, ...subject] = line.slice(at + 1).split(SEP);
    commits++;
    rows.push({
      graph, joins: [], sha, parents: parents ? parents.split(" ") : [], refs: parseRefs(decoration, remotes),
      author, time: Number(time) * 1000, subject: subject.join(SEP), unpushed: unpushed.has(sha),
    });
  }
  colorCommits(rows);
  // The join lines between two commits go with the commit above them: one row a commit.
  const out = [];
  for (const row of rows) if (row.sha) out.push(row); else out.at(-1)?.joins.push(row.graph);
  return { rows: out, commits, more: commits >= limit, remotes };
}

// A merge shows what it brought into its first parent, the way a PR shows it.
const SHOW = ["show", "--no-show-signature", "--diff-merges=first-parent", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

export async function readCommit(root, on, sha) {
  const info = await git(root, on, ["show", "-s", "--no-show-signature", "--decorate=full", `--format=%H${SEP}%P${SEP}%D${SEP}%an${SEP}%ae${SEP}%at${SEP}%cn${SEP}%ct${SEP}%B`, sha]);
  if (info.code !== 0) throw new Error(info.stderr.trim());
  const [full, parents, decoration, author, email, time, committer, ctime, ...body] = info.stdout.split(SEP);
  const message = body.join(SEP).replace(/\s+$/, "");
  const nl = message.indexOf("\n");
  const names = await git(root, on, [...SHOW, "--format=", "--name-status", "-z", sha]);
  const stats = await git(root, on, [...SHOW, "--format=", "--numstat", "-z", sha]);
  if (names.code !== 0) throw new Error(names.stderr.trim());
  const numbers = {};
  for (const entry of stats.stdout.split("\0")) {
    const [a, d, ...path] = entry.split("\t");
    if (path.length) numbers[path.join("\t")] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  }
  const files = [];
  const parts = names.stdout.split("\0").filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i][0], path = parts[i + 1];
    files.push({ path, status: s === "A" || s === "D" || s === "U" ? s : "M", ...(numbers[path] ?? { add: 0, del: 0 }) });
  }
  const remotes = (await git(root, on, ["remote"])).stdout.split("\n").filter(Boolean);
  return {
    sha: full, parents: parents ? parents.split(" ") : [], refs: parseRefs(decoration, remotes),
    author, email, time: Number(time) * 1000, committer, ctime: Number(ctime) * 1000,
    subject: nl < 0 ? message : message.slice(0, nl), body: nl < 0 ? "" : message.slice(nl + 1).trim(),
    files: files.slice(0, 1000), limited: files.length > 1000,
  };
}

export async function readCommitDiff(root, on, sha, path, binary) {
  const r = await git(root, on, [...SHOW, "--format=", sha, "--", path]);
  if (r.code !== 0) throw new Error(r.stderr.trim());
  const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex(l => l.startsWith("@@"));
  return first < 0 ? [binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
}

export function ago(time) {
  const s = Math.max(0, (Date.now() - time) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 60) return `${Math.floor(s / 604800)}w`;
  const d = new Date(time);
  return d.getFullYear() === new Date().getFullYear() ? `${d.getDate()} ${MONTHS[d.getMonth()]}` : `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function stamp(time) {
  const d = new Date(time), p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// The branch and how far it is from its upstream, as of the last fetch.
export async function readSync(root, on) {
  const branch = (await git(root, on, ["branch", "--show-current"])).stdout.trim();
  const head = branch || (await git(root, on, ["rev-parse", "--short", "HEAD"])).stdout.trim();
  const up = await git(root, on, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const sync = { root, on: on ?? null, branch: head, detached: !branch, upstream: null, ahead: 0, behind: 0 };
  if (up.code !== 0) return sync;
  const [behind, ahead] = (await git(root, on, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"])).stdout.trim().split(/\s+/).map(Number);
  return { ...sync, upstream: up.stdout.trim(), ahead: ahead || 0, behind: behind || 0 };
}
