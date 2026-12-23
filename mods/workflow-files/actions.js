// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// What the Files menu does on this computer: names are checked, nothing existing is overwritten, removal goes to the Trash.
import { exec, writeTextFile, shared, panes } from "herdr";
import { unsavedInEditors } from "./editor-tab.js";

export const TRASH = "/usr/bin/trash";
export const join = (folder, name) => (folder ? `${folder}/${name}` : name);
export const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
export const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);
export const full = (root, path) => (path ? `${root.endsWith("/") ? root.slice(0, -1) : root}/${path}` : root);

// A file's history for the Diff tab: workflow-diff takes the checkout's top folder as git prints it and the path under it, also
// when the tree's root is a folder around the checkout. null: not in a Git repository.
export async function historyAsk(file, on = null) {
  const r = await exec("git", ["rev-parse", "--show-toplevel", "--show-prefix"], { cwd: parentOf(file) || "/", on }).catch(() => null);
  const [top, prefix = ""] = r?.code === 0 ? r.stdout.split(/\r?\n/) : [];
  return top ? { root: top, on, source: { kind: "history", path: prefix + file.slice(file.lastIndexOf("/") + 1) } } : null;
}
export const insideGit = (path) => path.split("/").some((s) => s.toLowerCase() === ".git");
const relTo = (root, path) => {
  const r = root.endsWith("/") ? root : root + "/";
  return path.startsWith(r) ? path.slice(r.length) : null;
};
const GIT = "Git keeps its own data in .git: nothing here touches it";

// Why a typed name can't be used, or null. A new name may hold folders (notes/todo.md); a rename is the name alone.
export function nameWhy(name, { folders = true } = {}) {
  if (!name) return "Type a name";
  if (name.startsWith("/")) return "A name inside this folder, not a full path";
  if (!folders && name.includes("/")) return "Only a new name: renaming doesn't move it to another folder";
  const segs = name.split("/");
  for (const [i, seg] of segs.entries()) {
    if (!seg) return i === segs.length - 1 ? "Nothing after the last slash" : "An empty name between slashes";
    if (seg === "." || seg === "..") return `"${seg}" can't be a name`;
    if (seg !== seg.trim()) return `No spaces at the start or end of "${seg.trim()}"`;
    if (seg.toLowerCase() === ".git") return GIT;
  }
  return null;
}

// Where a new name lands and which folders open so it shows.
export function newPlan(folder, name) {
  const path = join(folder, name), open = [];
  for (let p = parentOf(path); p; p = parentOf(p)) open.unshift(p);
  return { path, parent: parentOf(path), open };
}

// A rename stays in its folder; a change of letter case alone goes through a temporary name.
export function renamePlan(path, name) {
  const to = join(parentOf(path), name);
  return { from: path, to, same: to === path, caseOnly: to !== path && to.toLowerCase() === path.toLowerCase() };
}

// A click as in Finder: Cmd adds or drops the row, Shift takes the visible rows from the last clicked one, a plain click keeps it alone.
export function pick({ sel, anchor }, path, mods, visible) {
  if (mods?.platform) {
    const next = new Set(sel);
    if (next.has(path)) next.delete(path); else next.add(path);
    return { sel: next, anchor: path };
  }
  if (mods?.shift && anchor != null) {
    const a = visible.indexOf(anchor), b = visible.indexOf(path);
    if (a >= 0 && b >= 0) return { sel: new Set(visible.slice(Math.min(a, b), Math.max(a, b) + 1)), anchor };
  }
  return { sel: new Set([path]), anchor: path };
}

// The paths to move (a pick inside a picked folder goes with it) and why each one can't go.
// facts: path -> { kind: "d" | "f", link } or null when gone; shown: path -> shown as a folder; unsaved: absolute files;
// real: path -> the disk's spelling of it (realView); editor: those of unsaved that are in an editor, both spellings.
export function trashPlan(root, picked, { facts, shown, unsaved = [], real = null, editor = [] }) {
  const all = [...new Set(picked)];
  const paths = all.filter((p) => !all.some((q) => q !== p && (q === "" || p.startsWith(q + "/"))));
  const refused = [];
  for (const path of paths) {
    const why = trashWhy(root, path, facts.get(path), shown?.get(path), unsaved, real?.get(path), editor);
    if (why) refused.push({ path, why });
  }
  return { paths, refused };
}

function trashWhy(root, path, fact, dir, unsaved, real, editor) {
  if (!path) return "The tree's own folder stays: pick what's inside it";
  const abs = full(root, path);
  if (insideGit(abs) || (real && insideGit(real))) return GIT;
  if (!fact) return "It's gone already";
  if (dir !== undefined && (fact.kind === "d") !== dir) return dir ? "It's a file now, not the folder shown" : "It's a folder now, not the file shown";
  const open = unsavedIn(abs, unsaved, real);
  return open ? unsavedWhy(open, editor) : null;
}

const within = (abs, files) => abs ? files.find((f) => f === abs || f.startsWith(abs + "/")) ?? null : null;
export const unsavedIn = (abs, files, real = null) => within(abs, files) ?? within(real, files);

// Files with unsaved text in a viewer tab that's still open (the workflow-git viewer keeps them in shared), or in an
// editor pane still open (editor-tab.js). A rename refuses only the viewer's: the editor moves its text along.
export function viewerFiles() {
  const editing = shared("workflowGit.editing") ?? {};
  return Object.entries(editing)
    .filter(([tab, e]) => !e?.on && e?.file && panes().some((p) => p.mod === "workflow-git" && p.tab === tab))
    .map(([, e]) => e.file);
}
export const editorFiles = () => unsavedInEditors().filter((f) => !f.on).map((f) => f.path);
export const unsavedFiles = () => [...viewerFiles(), ...editorFiles()];
// What a refusal says: whose the unsaved text is. editor: the files in an editor, as unsavedIn() names them.
export const unsavedWhy = (open, editor = editorFiles()) => `Unsaved text in the ${editor.includes(open) ? "Editor" : "viewer"}: save or discard it first (${open})`;

// The viewer keeps the path it was opened with (the Git tab's is a real path, this panel's a cwd as it is), so both sides
// are compared as written and as the disk spells them. real: the disk's spelling of each of paths; viewer and editor:
// whose the unsaved files are, both spellings.
export async function realView(paths) {
  const views = viewerFiles(), edits = editorFiles(), real = await realPaths([...paths, ...views, ...edits]), spelled = real.slice(paths.length);
  const both = (list, from) => [...new Set(list.flatMap((f, i) => [f, spelled[from + i]]))];
  const viewer = both(views, 0), editor = both(edits, views.length);
  return { real: real.slice(0, paths.length), unsaved: [...new Set([...viewer, ...editor])], viewer, editor };
}

// The viewer request after from was renamed to (absolute paths), or null when it shows something else.
export function followRename(shown, from, to) {
  if (shown?.kind !== "file" || shown.on || !shown.root || !shown.path) return null;
  const move = (p) => (typeof p !== "string" ? p : p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p);
  const was = full(shown.root, shown.path), root = move(shown.root), now = move(was);
  if (now === was && root === shown.root) return null;
  const path = relTo(root, now);
  if (path === null) return null;
  const files = Array.isArray(shown.files) ? shown.files.map((f) => relTo(root, move(full(shown.root, f))) ?? f) : shown.files;
  return { ...shown, root, path, files, home: move(shown.home) };
}

// ---- On disk

const LOOK = 'for p; do if [ -d "$p" ]; then k=d; elif [ -e "$p" ] || [ -L "$p" ]; then k=f; else k=-; fi; if [ -L "$p" ]; then k="${k}l"; fi; printf "%s\\0" "$k"; done';

// Absolute paths as the disk spells them: links on the way resolved, letter case as stored. A link keeps its own name,
// a missing path its last part; if that can't be read, the path as given.
const REAL = 'for p; do n=${p##*/}; d=$(realpath "${p%/*}/" 2>/dev/null) || d=; if [ -z "$d" ]; then r=$p; elif [ -L "$p" ] || [ ! -e "$p" ]; then r=${d%/}/$n; else r=$(realpath "$p" 2>/dev/null) || r=${d%/}/$n; fi; printf "%s\\0" "$r"; done';
export async function realPaths(paths) {
  if (!paths.length) return [];
  const r = await exec("sh", ["-c", REAL, "real", ...paths]).catch(() => null);
  const out = r?.code === 0 ? r.stdout.split("\0") : [];
  return paths.map((p, i) => out[i] || p);
}

// The typed path as the disk spells it, when only the letter case differs (Notes/x.md typed, notes/ there).
export async function diskPath(root, path) {
  const [base, real] = await realPaths([root, full(root, path)]);
  const rel = real.startsWith(base.endsWith("/") ? base : base + "/") ? real.slice(base.length + (base.endsWith("/") ? 0 : 1)) : null;
  return rel && rel !== path && rel.toLowerCase() === path.toLowerCase() ? rel : path;
}

// What each absolute path is now: { kind, link } with a link's kind being its target's, or null.
export async function look(paths) {
  if (!paths.length) return [];
  const r = await exec("sh", ["-c", LOOK, "look", ...paths]);
  const out = r.stdout.split("\0");
  if (r.code !== 0 || out.length < paths.length) throw new Error(r.stderr.trim() || "Cannot look at the files");
  return paths.map((_, i) => (out[i] === "-" ? null : { kind: out[i][0], link: out[i].endsWith("l") }));
}

// How many things are inside, links not followed; stops counting after 1000.
export async function countInside(paths) {
  const r = await exec("sh", ["-c", 'for p; do find "$p" -mindepth 1 2>/dev/null; done | head -n 1001 | wc -l', "count", ...paths]);
  return Math.min(1001, parseInt(r.stdout.trim(), 10) || 0);
}
export const countText = (n) => (n > 1000 ? "1000+" : String(n));

export async function trashReady() {
  const r = await exec("sh", ["-c", '[ -x "$1" ]', "ready", TRASH]).catch(() => null);
  return r?.code === 0;
}

// A new empty file or folder; missing folders on the way are made, an existing path is never touched.
export async function create(root, folder, name, dir) {
  const why = nameWhy(name);
  if (why) return { why };
  const plan = newPlan(folder, name), abs = full(root, plan.path);
  if (insideGit(abs)) return { why: GIT };
  const [here, there] = await look([full(root, folder), abs]);
  if (here?.kind !== "d") return { why: folder ? `${folder} is gone` : "This folder is gone" };
  if (there) return { why: `${plan.path} already exists` };
  if (plan.parent !== folder) {
    const r = await exec("mkdir", ["-p", full(root, plan.parent)]);
    if (r.code !== 0) return { why: r.stderr.trim() || `Cannot make ${plan.parent}` };
  }
  if (dir) {
    const r = await exec("mkdir", [abs]);
    if (r.code !== 0) return { why: r.stderr.trim() || `Cannot make ${plan.path}` };
  } else {
    try { await writeTextFile(abs, "", null); }
    catch (e) { return { why: (await look([abs]))[0] ? `${plan.path} already exists` : String(e?.message ?? e) }; }
  }
  const [made] = await look([abs]);
  if (made?.kind !== (dir ? "d" : "f")) return { why: `${plan.path} wasn't made` };
  return { done: plan };
}

// mv -n says nothing when the target is there, and moves into a folder that appeared there: the inode tells where it went.
const MOVE = 'i=$(stat -f %i "$1") || exit 3; mv -n "$1" "$2" || exit 4; if [ -e "$1" ] || [ -L "$1" ]; then exit 5; fi; [ "$(stat -f %i "$2" 2>/dev/null)" = "$i" ] || exit 6';
async function moveTo(from, to) {
  const r = await exec("sh", ["-c", MOVE, "move", from, to]);
  if (r.code === 0) return null;
  if (r.code === 5) return `${baseName(to)} appeared meanwhile: nothing renamed`;
  if (r.code === 6) return `A folder ${baseName(to)} appeared meanwhile: ${baseName(from)} went into it`;
  return r.stderr.trim() || "Not renamed";
}

export async function rename(root, path, name, wasDir) {
  const why = nameWhy(name, { folders: false });
  if (why) return { why };
  const plan = renamePlan(path, name);
  if (plan.same) return { done: plan };
  const from = full(root, plan.from), to = full(root, plan.to);
  if (insideGit(from)) return { why: GIT };
  const [src, dst] = await look([from, to]);
  if (!src) return { why: `${plan.from} is gone` };
  if (wasDir !== undefined && (src.kind === "d") !== wasDir) return { why: wasDir ? "It's a file now, not the folder shown" : "It's a folder now, not the file shown" };
  if (!dst) {
    const failed = await moveTo(from, to);
    return failed ? { why: failed } : { done: plan };
  }
  const same = plan.caseOnly && (await exec("sh", ["-c", '[ "$1" -ef "$2" ]', "same", from, to])).code === 0;
  if (!same) return { why: `${name} is taken in this folder` };
  // On a disk that ignores case the new name is the old one, so mv -n would refuse it.
  const tmp = full(root, join(parentOf(path), `.${baseName(path)}.renaming-${Date.now()}`));
  if ((await look([tmp]))[0]) return { why: "Try again" };
  const first = await moveTo(from, tmp);
  if (first) return { why: first };
  const second = await moveTo(tmp, to);
  if (!second) return { done: plan };
  const back = await moveTo(tmp, from);
  return { why: back ? `${second}; it's left as ${baseName(tmp)}` : second };
}

// One trash call for all of them, stopping at the first failure; what went and what's left is read from the disk.
export async function toTrash(root, paths) {
  const abs = paths.map((p) => full(root, p));
  let error = null;
  try {
    const r = await exec(TRASH, ["-s", ...abs], { timeout: 600000 });
    if (r.code !== 0) error = (r.stderr || r.stdout).trim() || `trash stopped with code ${r.code}`;
  } catch (e) { error = String(e?.message ?? e); }
  const after = await look(abs);
  const gone = paths.filter((_, i) => !after[i]), left = paths.filter((_, i) => after[i]);
  if (!error && left.length) error = "Some stayed where they were";
  return { gone, left, error };
}
