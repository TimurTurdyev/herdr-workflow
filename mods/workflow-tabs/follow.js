// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The workflow-git mod opens tabs of its own (viewer, Git tab, lazygit, micro) and lists them in shared("workflowGit.tabs"):
// {space, from, place, kind, active, seen, at}. Watched here, in the tab strip: it runs from the start, while the Git panel
// starts only once it is shown. The Git button opens that mod's Git tab: made and found as workflow-git' tabs.js does
// (a mod can't import another).
import { spaces, panes, shared, setShared, run } from "herdr";
import { editorTab, diffTab, asked, diffAsked, openInEditor } from "./editor-tab.js";

const OPENED = "workflowGit.tabs";
const GIT_OPENING = (space) => `workflowGit.gitOpening.${space}`;

function find(id) {
  for (const space of spaces()) {
    const tab = space.tabs.find((t) => t.id === id);
    if (tab) return { space, tab };
  }
  return null;
}

// The tab each space showed at the last look: the one a Git tab shown since came from.
const before = new Map();

// Called often: a tab of ours that closed while its space was shown hands the space back to the tab it came from.
export function followTabs() {
  const opened = shared(OPENED) ?? {}, next = { ...opened }, handed = new Set();
  let changed = false;
  // The Editor and Diff tabs (editor-tab.js) are ours from when their panes name them; made a moment ago, they go last.
  for (const s of spaces()) {
    for (const [kind, tab, a] of [["editor", editorTab(s.id), asked(s.id)], ["diff", diffTab(s.id), diffAsked(s.id)]]) {
      const fresh = Date.now() - (a?.made ?? 0) < 10000;
      if (!tab || next[tab]) continue;
      next[tab] = { space: s.id, from: fresh ? a?.from ?? null : null, place: null, kind, active: false, seen: false, at: Date.now() };
      changed = true;
      if (fresh) run("tab.move", { id: tab, index: s.tabs.length });
    }
  }
  const named = { editor: editorTab, diff: diffTab };
  for (const [id, r] of Object.entries(opened)) {
    const here = find(id);
    // A tab its editor or diff left (closed in it, the tab kept for a shell beside) is no longer the Editor or Diff tab.
    if (here && named[r.kind] && named[r.kind](r.space) !== id) { delete next[id]; changed = true; continue; }
    if (here) {
      // The Git, Editor or Diff tab just shown, whichever way (the button, a key, a click on it in the row): back is the tab shown before.
      const prev = (r.kind === "git" || named[r.kind]) && here.tab.active && !r.active ? before.get(here.space.id) : null;
      const from = prev && prev !== id && here.space.tabs.some((t) => t.id === prev) ? prev : r.from;
      if (!r.seen || r.active !== here.tab.active || from !== r.from) { next[id] = { ...r, from, seen: true, active: here.tab.active }; changed = true; }
      continue;
    }
    // Not listed yet: a tab just asked for.
    if (!r.seen && Date.now() - r.at < 10000) continue;
    const space = spaces().find((s) => s.id === r.space);
    if (r.seen && r.active && space?.active && r.from && space.tabs.some((t) => t.id === r.from && !t.active)) { run("tab.select", { id: r.from }); handed.add(space.id); }
    delete next[id];
    changed = true;
  }
  if (changed) setShared(OPENED, next);
  // A space handed back is going back, not showing a tab anew: the tab Herdr picked for a moment isn't where it came from.
  for (const s of spaces()) if (!handed.has(s.id)) before.set(s.id, s.tabs.find((t) => t.active)?.id ?? null);
}

// ---- The Git tab, as workflow-git' tabs.js makes and finds it

function remember(tab, { space, from, place, kind }) {
  const opened = shared(OPENED) ?? {}, was = opened[tab];
  const next = { space, from: from && from !== tab ? from : was?.from ?? null, place: place !== undefined ? place : was?.place ?? null,
    kind: kind ?? was?.kind ?? null, active: was?.active ?? false, seen: was?.seen ?? false, at: was?.at ?? Date.now() };
  if (JSON.stringify(was) !== JSON.stringify(next)) setShared(OPENED, { ...opened, [tab]: next });
}

// The tab of a space whose only pane is workflow-git and that is listed as the Git tab, or named Git and not the viewer.
export function gitTab(space) {
  const s = spaces().find((x) => x.id === space);
  if (!s) return null;
  const ours = new Set(panes().filter((p) => p.mod === "workflow-git").map((p) => p.tab)), opened = shared(OPENED) ?? {};
  return s.tabs.find((t) => t.panes === 1 && ours.has(t.id) && (opened[t.id]?.kind === "git" || (opened[t.id]?.kind !== "viewer" && t.name === "Git")))?.id ?? null;
}

// Made at the first click; another click from elsewhere points it at that place.
function showGit(space, from, place) {
  const tab = gitTab(space);
  if (tab) { remember(tab, { space, from, place, kind: "git" }); if (tab !== from) run("tab.select", { id: tab }); return; }
  if (Date.now() - (shared(GIT_OPENING(space))?.at ?? 0) < 3000) return;
  setShared(GIT_OPENING(space), { from, place, at: Date.now() });
  run("tab.new", { space, mod: "workflow-git", props: { git: true, space }, name: "Git", focus: true });
}

// Where the Git tab hands its space back: the tab shown right before it, else its left neighbour as after a close.
export function backFrom(tab, space) {
  const tabs = spaces().find((s) => s.id === space)?.tabs ?? [], from = (shared(OPENED) ?? {})[tab]?.from;
  if (from && from !== tab && tabs.some((t) => t.id === from)) return from;
  const i = tabs.findIndex((t) => t.id === tab);
  return i < 0 ? null : tabs[i - 1]?.id ?? tabs[i + 1]?.id ?? null;
}

// Cmd+Shift+E: the Editor tab, made with the files it had when there is none; while it is shown, back.
export function editorClick(space, place) {
  const s = spaces().find((x) => x.id === space), shown = s?.tabs.find((t) => t.active)?.id ?? null, tab = editorTab(space);
  if (!s) return;
  if (tab && tab === shown) {
    const back = backFrom(tab, space);
    if (back) run("tab.select", { id: back });
    return;
  }
  openInEditor(space, { from: shown, place: tab ? null : place });
}

// The Git button: the Git tab pointed at the place of the shown tab; while it is shown, back.
export function gitClick(space, place) {
  const s = spaces().find((x) => x.id === space), shown = s?.tabs.find((t) => t.active)?.id ?? null, tab = gitTab(space);
  if (!s) return;
  if (tab && tab === shown) {
    const back = backFrom(tab, space);
    if (back) run("tab.select", { id: back });
    return;
  }
  showGit(space, shown, place);
}
