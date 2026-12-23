// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Tabs this mod opens over the whole window: the viewer and the Git tab (one each per space), lazygit and micro.
// Each remembers the tab it was opened from (workflow-tabs goes back there when it closes) and the place the Files
// and Git panels and the Git button keep showing while it is the active tab. Diffs open in the Diff tab (editor-tab.js).
import { hc, spaces, panes, exec, shared, setShared, run } from "herdr";
import { editorPlace, openInDiff } from "./editor-tab.js";

// Each tab of ours: {space, from, place, kind, active, seen, at}, kind "viewer" or "git" for the mod's own tabs;
// workflow-files and workflow-tabs read the place too.
const OPENED = "workflowGit.tabs";
// What the viewer tab of a space is asked to show: {kind: worktree|commit|stash|file, root, on, home, path, files, sha?, subject?, line?, from, at};
// a stash also has base, untracked (its third parent) and untrackedFiles.
export const viewerKey = (space) => `workflowGit.viewer.${space}`;
const OPENING = (space) => `workflowGit.viewerOpening.${space}`;

function find(id) {
  for (const space of spaces()) {
    const tab = space.tabs.find((t) => t.id === id);
    if (tab) return { space, tab };
  }
  return null;
}

// Where it was opened from (unless from itself) and what the panels show meanwhile.
export function remember(tab, { space, from, place, kind }) {
  const opened = shared(OPENED) ?? {}, was = opened[tab];
  const next = { space, from: from && from !== tab ? from : was?.from ?? null, place: place !== undefined ? place : was?.place ?? null,
    kind: kind ?? was?.kind ?? null, active: was?.active ?? false, seen: was?.seen ?? false, at: was?.at ?? Date.now() };
  if (JSON.stringify(was) !== JSON.stringify(next)) setShared(OPENED, { ...opened, [tab]: next });
}

export const openedFrom = (tab) => (shared(OPENED) ?? {})[tab]?.from ?? null;
// {cwd, on} of the tab it was opened from; the Editor tab's is its last request's (editor-tab.js).
export const placeOf = (tab) => editorPlace(tab) ?? (shared(OPENED) ?? {})[tab]?.place ?? null;

// A tab of ours shown again by a click elsewhere goes back there when it closes.
export function selectTab(tab, space, from) {
  remember(tab, { space, from });
  run("tab.select", { id: tab });
}

// Our tabs go last in the row: Herdr puts a new tab right after the shown one.
export function moveLast(tab, space) {
  const count = spaces().find((s) => s.id === space)?.tabs.length;
  if (count) run("tab.move", { id: tab, index: count });
}

// The viewer tab of this space was asked for a moment ago, so a viewer starting now is that new tab.
export const justOpened = (space) => Date.now() - (shared(OPENING(space)) ?? 0) < 10000;

// Tabs of a space whose only pane is this mod: the viewer or the Git tab. Their panes look the same from outside
// (props aren't listed), so each says what it is in the list; the Git tab is made with the name "Git" and says so
// at its first frame.
function ownTabs(space) {
  const s = spaces().find((x) => x.id === space);
  if (!s) return [];
  const ours = new Set(panes().filter((p) => p.mod === "workflow-git").map((p) => p.tab)), opened = shared(OPENED) ?? {};
  return s.tabs.filter((t) => t.panes === 1 && ours.has(t.id))
    .map((t) => ({ id: t.id, git: opened[t.id]?.kind === "git" || (opened[t.id]?.kind !== "viewer" && t.name === "Git") }));
}

export const viewerTab = (space) => ownTabs(space).find((t) => !t.git)?.id ?? null;
export const gitTab = (space) => ownTabs(space).find((t) => t.git)?.id ?? null;

const GIT_OPENING = (space) => `workflowGit.gitOpening.${space}`;
// Where the Git tab was asked for from, while it is being made.
export const gitOpening = (space) => shared(GIT_OPENING(space));

const BRANCHES = (space) => `workflowGit.gitBranches.${space}`;
// The branch menu of one repository of the place, asked for by a click on its branch in Changes: {root, cwd, at}.
export const branchesAsked = (space) => shared(BRANCHES(space));
// Taken by the Git tab: a tab opened later doesn't take it again. A newer click stays.
export function branchesTaken(space, ask) {
  const now = shared(BRANCHES(space));
  if (now?.at === ask.at && now.root === ask.root) setShared(BRANCHES(space), null);
}

// The Git tab of this space, made at the first click; another click from elsewhere points it at that place.
// branchesOf: a repository of the place whose branch menu it opens; any other click drops such a request not yet taken.
export function showGit(space, from, place, branchesOf = null) {
  const ask = branchesOf ? { root: branchesOf, cwd: place?.cwd ?? null, at: Date.now() } : null;
  if (ask || shared(BRANCHES(space))) setShared(BRANCHES(space), ask);
  const tab = gitTab(space);
  if (tab) { remember(tab, { space, from, place, kind: "git" }); if (tab !== from) run("tab.select", { id: tab }); return; }
  if (Date.now() - (gitOpening(space)?.at ?? 0) < 3000) return;
  setShared(GIT_OPENING(space), { from, place, at: Date.now() });
  run("tab.new", { space, mod: "workflow-git", props: { git: true, space }, name: "Git", focus: true });
}

export function tabTitle(request) {
  const name = (request?.path ?? "").split("/").pop() || "File";
  return request?.kind === "commit" ? `${name} @ ${(request.sha ?? "").slice(0, 7)}` : request?.kind === "stash" ? `${name} @ stash`
    : request?.kind === "worktree" ? `${name} (diff)` : name;
}

// Shows a file or a diff in the viewer tab of this space, made at the first request.
export function showInViewer(space, from, request) {
  setShared(viewerKey(space), { ...request, from, at: Date.now() });
  const tab = viewerTab(space);
  if (tab) { if (tab !== from) run("tab.select", { id: tab }); return; }
  // Until the new tab is listed, a second request goes to it rather than making another.
  if (Date.now() - (shared(OPENING(space)) ?? 0) < 3000) return;
  setShared(OPENING(space), Date.now());
  run("tab.new", { space, mod: "workflow-git", props: { viewer: true, space }, name: tabTitle(request), focus: true });
}

// ---- Diffs: in the space's Diff tab, workflow-diff (editor-tab.js)

const tops = new Map(), known = new Map();
// workflow-diff takes a checkout by the folder git names for it: on macOS /private/tmp/x for /tmp/x.
// The question is kept, not its answer: clicks while git answers get their answers in the order made.
export function topOf(root, on = null) {
  const key = JSON.stringify([on, root]);
  let asked = tops.get(key);
  if (!asked) {
    asked = exec("git", ["rev-parse", "--show-toplevel"], { cwd: root, on }).then((r) => (r?.code === 0 && r.stdout.trim()) || null, () => null);
    tops.set(key, asked);
    asked.then((top) => { if (top) known.set(key, top); else if (tops.get(key) === asked) tops.delete(key); });
  }
  return asked.then((top) => top ?? root);
}

// What workflow-diff is asked to show for a file listed here (root as this mod has it): what is not committed (kind work),
// a commit's file ({ sha, parents, subject }), a stash entry's ({ sha, name }, untracked: one of its untracked files).
// files: the paths in the order the list shows them, the order the Diff tab goes through them.
export function diffRequest({ root, on = null, kind, path, files = [], sha = null, parents = [], subject = "", name = "", untracked = false }) {
  const source = kind === "work" ? { kind: "work" }
    : kind === "commit" ? { kind: "commit", sha, parent: parents[0] ?? null, title: subject, sub: sha?.slice(0, 7) ?? "" }
    : { kind: "stash", sha, title: name, sub: "stash" };
  return { root, on, source, path, group: kind === "work" ? null : untracked ? "untracked" : "files", order: files };
}

// A file's history, path under its checkout's top folder.
export const historyRequest = (root, on, path) => ({ root, on, source: { kind: "history", path } });

// Shows it in the space's Diff tab, made at the first request. from: the tab shown at the click; place: what the
// panels keep showing while the Diff tab is shown.
export async function showDiff(space, from, place, request) {
  const root = await topOf(request.root, request.on ?? null);
  openInDiff(space, { from, place, request: { ...request, root } });
}

// What the space's Diff tab shows ({ root, on, kind, sha, path, group }), if it is of this checkout.
export function shownDiff(space, root, on = null) {
  const s = space ? shared("workflow-diff.shown")?.[space] : null;
  return s && (s.on ?? null) === (on ?? null) && (s.root === root || known.get(JSON.stringify([on, root])) === s.root) ? s : null;
}

const newId = () => "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

// A core terminal labeled with a tab id Herdr doesn't know yet shows up as that tab, and its program exiting closes it.
// "opened", or why not.
export async function openTab({ space, from, place, name, dir, argv, sleep }) {
  const id = newId();
  remember(id, { space, from, place });
  const r = await hc(["run", "--bg", "--json", "--no-parent", "--keep", "--cwd", dir,
    "--label", `herdr.space=${space}`, "--label", `herdr.tab=${id}`, "--", ...argv])
    .catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code !== 0) return `It didn't start: ${(r.stderr || r.stdout).trim() || `exit code ${r.code}`}`;
  for (let waited = 0; waited < 5000 && !find(id); waited += 50) await sleep(50);
  if (find(id)) { run("tab.rename", { id, name }); moveLast(id, space); run("tab.select", { id }); }
  return "opened";
}
