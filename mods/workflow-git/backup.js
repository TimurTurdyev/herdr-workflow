// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Snapshots of the files before a write that drops work: commits under refs/herdr/backup/, the newest 100 a repository kept.
import { shared, setShared, exec } from "herdr";
import * as ops from "./gitops.js";
import * as stash from "./stash.js";

const { read, text, lines, short, joined } = ops;
export const REFS = "refs/herdr/backup/";
const KEEP = 100;

const must = async (run, args) => {
  const r = await run(args);
  if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-"))}: ${joined(r) || `exit ${r.code}`}`);
  return r;
};

const chunks = (list, n = 300) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

const SAME = `git --no-optional-locks cat-file --filters --path="$2" "$1" | cmp -s - "$2"`;

// Of the regular files at `paths` in the scratch index g, those the filters and line endings wouldn't give back from their blob:
// their bytes go in as they are on disk instead, [{path, exec}].
async function keepBytes(root, g, paths) {
  const raw = [];
  for (const b of chunks(paths)) {
    const all = (await must(g, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...b])).stdout.split("\0")
      .map((e) => /^(100644|100755) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(e)).filter((m) => m && b.includes(m[3])).map(([, mode, blob, path]) => ({ mode, blob, path }));
    if (!all.length) continue;
    const disk = lines((await must(g, ["hash-object", "--no-filters", "--", ...all.map((e) => e.path)])).stdout);
    for (const [i, e] of all.entries()) {
      if (disk[i] === e.blob || (await exec("sh", ["-c", SAME, "same", e.blob, e.path], { cwd: root, timeout: 30000 })).code === 0) continue;
      await must(g, ["update-index", "--cacheinfo", `${e.mode},${text(await must(g, ["hash-object", "-w", "--no-filters", "--", e.path]))},${e.path}`]);
      raw.push({ path: e.path, exec: e.mode === "100755" });
    }
  }
  return raw;
}

// The files now as a tree: index paths from disk, plus untracked `loose` ones; with `index` also the index itself: {tree, index, raw}.
// Of `bytes`, a file the filters wouldn't give back as it is goes in byte for byte: raw lists those, as filesOnHead gives it.
// git: (env, args) => result, a write of the repository (the objects go into it).
export async function filesTree(root, gitDir, git, { loose = [], index = false, unmerged = [], bytes = [] } = {}) {
  return stash.scratch(root, `${gitDir}/index`, async (g) => {
    let staged = null;
    if (index) {
      for (const b of chunks(unmerged)) await must(g, ["--literal-pathspecs", "add", "-u", "--", ...b]);
      staged = text(await must(g, ["write-tree"]));
    }
    await must(g, ["add", "-u"]);
    for (const b of chunks(loose)) await must(g, ["--literal-pathspecs", "add", "-f", "--", ...b]);
    const raw = await keepBytes(root, g, bytes);
    return { tree: text(await must(g, ["write-tree"])), index: staged, raw };
  }, git);
}

// A few files as they are on disk, on HEAD's tree: the copy before a write over them, {tree, raw}.
// A regular file goes in byte for byte, past the clean filter and the line endings: raw lists those, [{path, exec}].
export async function filesOnHead(root, git, head, paths) {
  return stash.scratch(root, null, async (g) => {
    if (head) await must(g, ["read-tree", head]);
    const raw = [];
    for (const b of chunks(paths)) {
      await must(g, ["--literal-pathspecs", "add", "-f", "--", ...b]);
      for (const e of (await must(g, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...b])).stdout.split("\0")) {
        const [, mode, path] = /^(100644|100755) [0-9a-f]+ 0\t([\s\S]+)$/.exec(e) ?? [];
        if (!mode || !b.includes(path)) continue;
        const blob = text(await must(g, ["hash-object", "-w", "--no-filters", "--", path]));
        await must(g, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`]);
        raw.push({ path, exec: mode === "100755" });
      }
    }
    return { tree: text(await must(g, ["write-tree"])), raw };
  }, git);
}

// zsh expands a word that starts with "=", so it is quoted too.
const quote = (p) => /^[A-Za-z0-9._\/@%+:,-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
// The command that puts back `paths` on disk and `staged` in the index (from the commit under the snapshot), from any folder.
// Paths with pattern characters are taken as they are written only with --literal-pathspecs.
// raw, as filesOnHead gives it: those come back from the blob itself, git restore would smudge them and convert the line endings.
export function restoreCommand(root, sha, paths, staged = [], raw = []) {
  const git = `git -C ${quote(root)}`;
  const one = (source, where, list) => `${git}${list.some((p) => /[*?[\\]|^:/.test(p)) ? " --literal-pathspecs" : ""} restore --source=${source} --${where} -- ${list.map(quote).join(" ")}`;
  // The blob is checked first, so a copy that is gone doesn't cost the file; rm, so a link there is replaced and not written through.
  // A folder of the path that is a link stops it: the file behind it may be outside the repository.
  const bytes = ({ path, exec }) => {
    const blob = quote(`${short(sha)}:${path}`), file = quote(`${root}/${path}`);
    const dirs = path.split("/").slice(0, -1).map((_, i, all) => `${root}/${all.slice(0, i + 1).join("/")}`);
    const real = dirs.map((d) => `{ [ ! -L ${quote(d)} ] || ! echo ${quote(`${d} is a link: nothing is written through it`)} >&2; } && `).join("");
    return `${git} cat-file -e ${blob} && ${real}${dirs.length ? `mkdir -p ${quote(dirs.at(-1))} && ` : ""}rm -f ${file} && ${git} cat-file blob ${blob} > ${file}${exec ? ` && chmod +x ${file}` : ""}`;
  };
  const whole = raw.filter((x) => paths.includes(x.path)), rest = paths.filter((p) => !whole.some((x) => x.path === p));
  return [staged.length ? one(`${short(sha)}~1`, "staged", staged) : null, rest.length ? one(short(sha), "worktree", rest) : null, ...whole.map(bytes)].filter(Boolean).join(" && ");
}

const two = (n) => String(n).padStart(2, "0");
const stamp = (d) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

// The tree as a commit on HEAD (on the index's commit with `index`) under a ref of its own, and its line in the list: {ref, sha, at, what, restore, paths, staged}.
// at: {common, gitDir, id} of the operation; git as in filesTree; raw as filesOnHead gives it.
export async function save(root, git, { tree, index = null, head, message, what, paths, staged = [], raw = [], at }) {
  const run = (args) => git([], args);
  const commit = async (t, parent, m) => {
    const c = text(await must(run, ["commit-tree", t, ...(parent ? ["-p", parent] : []), "-m", m]));
    if (!/^[0-9a-f]{40,64}$/.test(c)) throw new Error(`git commit-tree gave no commit: ${c}`);
    return c;
  };
  const sha = await commit(tree, index ? await commit(index, head, `${message} (the index)`) : head, message);
  const now = new Date(), ref = `${REFS}${stamp(now)}-${short(sha)}`;
  const u = await run(["update-ref", "-m", message, ref, sha, ""]);
  // The same files on the same HEAD within a second make the same commit: its ref is there already.
  if (u.code !== 0 && text(await read(root, null, ["rev-parse", "--verify", "-q", ref])) !== sha) throw new Error(`git update-ref: ${joined(u) || `exit ${u.code}`}`);
  const item = { ref, sha, at: now.getTime(), what, restore: restoreCommand(root, sha, paths, staged, raw), paths: [...new Set([...paths, ...staged])].sort(), staged };
  remember(at, item);
  await prune(root, run, at.common).catch(() => {});
  return item;
}

const listKey = (common) => `workflowGit.backups.${common}`;

// The snapshots made while this operation of the worktree goes on, oldest first.
export function listOf(snap, id) {
  const mine = snap?.common && id ? shared(listKey(snap.common))?.[snap.gitDir] : null;
  return mine && mine.op === id ? mine.items : [];
}

function remember({ common, gitDir, id }, item) {
  const all = { ...(shared(listKey(common)) ?? {}) }, was = all[gitDir]?.op === id ? all[gitDir].items : [];
  all[gitDir] = { op: id, items: [...was.filter((x) => x.ref !== item.ref), item] };
  setShared(listKey(common), all);
}

// The list of an operation that is over goes; its refs stay until newer ones push them out.
export function pruneList(snap, id) {
  const all = snap?.common ? shared(listKey(snap.common)) : null, mine = all?.[snap.gitDir];
  if (!mine || mine.op === id) return;
  const rest = { ...all };
  delete rest[snap.gitDir];
  setShared(listKey(snap.common), Object.keys(rest).length ? rest : null);
}

// Refs past the newest 100 go, except those in the list of an operation still going.
async function prune(root, run, common) {
  const r = await read(root, null, ["for-each-ref", "--sort=-refname", "--sort=-committerdate", "--format=%(refname) %(objectname)", REFS]);
  if (r.code !== 0) return;
  const held = new Set(Object.values(shared(listKey(common)) ?? {}).flatMap((x) => x.items.map((i) => i.ref)));
  for (const l of lines(r.stdout).slice(KEEP)) {
    const [ref, sha] = l.split(" ");
    if (!held.has(ref)) await run(["update-ref", "-d", ref, sha]);
  }
}
