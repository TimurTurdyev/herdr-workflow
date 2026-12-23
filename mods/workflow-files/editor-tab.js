// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The Editor tab: workflow-editor on a tab of its own, one a space, with props { space } (the layout option `editor_tab`).
// The Diff tab: workflow-diff the same way, for the diffs the layout's panels open.
// This file is the same in every mod that opens files or diffs there or reads what they show: a mod can't import another.
// What it keeps in shared state, for each of the two (<mod> is workflow-editor or workflow-diff):
//   <mod>.tabs           { [space]: tab }  each space's tab, named by its pane once drawn
//   <mod>.asked          { [space]: { at, made, from, place } }  the last request: when, when it asked for a new tab,
//                        the tab shown before, the place ({ cwd, on }) the panels show while that tab is shown
//   workflow-editor.unsaved  { [tab]: [{ path, on }] }  the files with the user's unsaved text, per editor pane
import { spaces, panes, focused, shared, setShared, run } from "herdr";

export const EDITOR = "workflow-editor";
export const TITLE = "Editor";
export const DIFF = "workflow-diff";
export const DIFF_TITLE = "Diff";
const TITLES = { [EDITOR]: TITLE, [DIFF]: DIFF_TITLE };
const OPEN = `${EDITOR}.open`, DIFF_OPEN = `${DIFF}.open`, UNSAVED = `${EDITOR}.unsaved`;
const TABS = (mod) => `${mod}.tabs`, ASKED = (mod) => `${mod}.asked`;
// A tab asked for less than MAKING ago is still being made: a request meanwhile goes to it. Until FRESH it stands
// for the place it was asked from, before its pane has named it.
const MAKING = 3000, FRESH = 10000;

const spaceOf = (id) => spaces().find((s) => s.id === id) ?? null;
const holds = (mod, tab) => panes().some((p) => p.mod === mod && p.tab === tab);

// The space's tab of the mod: the one its pane named, while that tab is there and still has the pane in it.
function namedTab(mod, space) {
  const tab = (shared(TABS(mod)) ?? {})[space];
  return tab && spaceOf(space)?.tabs.some((t) => t.id === tab) && holds(mod, tab) ? tab : null;
}

const askedOf = (mod, space) => (shared(ASKED(mod)) ?? {})[space] ?? null;

export const editorTab = (space) => namedTab(EDITOR, space);
export const diffTab = (space) => namedTab(DIFF, space);
export const asked = (space) => askedOf(EDITOR, space);
export const diffAsked = (space) => askedOf(DIFF, space);

// Records a request for the mod's tab: { tab, make }, the tab there or whether to make it.
function ask(mod, space, from, place) {
  const now = Date.now(), tab = namedTab(mod, space), was = askedOf(mod, space);
  const make = !tab && now - (was?.made ?? 0) >= MAKING;
  // Asked again from the tab being made, which has no id yet: the first request's tab stays the one to go back to.
  const back = make || (tab && from !== tab) ? from : was?.from ?? null;
  setShared(ASKED(mod), { ...(shared(ASKED(mod)) ?? {}), [space]: { at: now, made: make ? now : was?.made ?? 0, from: back, place: place ?? was?.place ?? null } });
  return { tab, make };
}

function show(mod, space, from, { tab, make }) {
  if (tab) { if (tab !== from) run("tab.select", { id: tab }); }
  else if (make) run("tab.new", { space, mod, props: { space }, name: TITLES[mod], focus: true });
}

// A pane takes a request once per at: two in the same millisecond (a click, then a double click) both count.
const stamp = (key) => Math.max(Date.now(), (shared(key)?.at ?? 0) + 1);

// Opens a file ({ path, on, select?, temporary?, aside? }; none: just the tab) in the space's Editor tab, made at
// the first request. from: the tab shown when asked; place: where the request came from, the last one's kept.
export function openInEditor(space, { from = null, place = null, file = null } = {}) {
  const at = ask(EDITOR, space, from, place);
  if (file) setShared(OPEN, { ...file, space, tab: at.tab, at: stamp(OPEN) });
  show(EDITOR, space, from, at);
}

// Shows a diff in the space's Diff tab, the same way: request is what workflow-diff takes ({ root, on, source, path,
// group }, root as `git rev-parse --show-toplevel` prints it), with order, the paths in the order they were listed.
export function openInDiff(space, { from = null, place = null, request = null } = {}) {
  const at = ask(DIFF, space, from, place);
  if (request) setShared(DIFF_OPEN, { ...request, space, tab: at.tab, at: stamp(DIFF_OPEN) });
  show(DIFF, space, from, at);
}

// The tab the space's pane of the mod is on: the one named for the space, else (the first time) the space's tab with
// that pane alone in it and the tab's name.
export function ownTab(space, mod = EDITOR) {
  return namedTab(mod, space) ?? spaceOf(space)?.tabs.find((t) => t.name === TITLES[mod] && t.panes === 1 && holds(mod, t.id))?.id ?? null;
}

export function nameTab(space, tab, mod = EDITOR) {
  const all = shared(TABS(mod)) ?? {};
  if (space && tab && all[space] !== tab) setShared(TABS(mod), { ...all, [space]: tab });
}

function placeFor(mod, tab, space) {
  const a = askedOf(mod, space.id);
  if (!a?.place || !holds(mod, tab)) return null;
  const named = namedTab(mod, space.id);
  if (named) return named === tab ? a.place : null;
  return space.tabs.find((t) => t.id === tab).panes === 1 && Date.now() - (a.made ?? 0) < FRESH ? a.place : null;
}

// The place a tab stands for while it is a space's Editor or Diff tab, also while it is being made; else null.
export function editorPlace(tab) {
  const space = tab ? spaces().find((s) => s.tabs.some((t) => t.id === tab)) : null;
  return space ? placeFor(EDITOR, tab, space) ?? placeFor(DIFF, tab, space) : null;
}

// Where a panel that follows the shown tab's terminals stays on a tab without one: on the Editor or Diff tab (also while
// it is being made and its pane hasn't named it), and on a tab with no terminal once it followed one in the space. There
// it keeps where it was in that space, else where that tab was asked from, else the space's folder. A terminal with
// the keyboard leads, in a split Editor tab too. held: space -> the place followed last.
export function heldOnEditor(held, follow) {
  const space = spaces().find((s) => s.active), tab = space?.tabs.find((t) => t.active)?.id;
  if (!space || !tab) return follow();
  const here = panes().filter((p) => p.tab === tab), f = focused();
  if (!here.some((p) => p.terminal && p.pane === f?.pane)) {
    const terminals = here.some((p) => p.terminal), now = Date.now();
    const ours = [EDITOR, DIFF].map((mod) => ({ named: namedTab(mod, space.id), a: askedOf(mod, space.id) }));
    const mine = ours.find((o) => o.named === tab) ?? ours.filter((o) => !o.named && !terminals && now - (o.a?.made ?? 0) < FRESH)
      .sort((x, y) => (y.a.made ?? 0) - (x.a.made ?? 0))[0];
    if (mine || (!terminals && held.has(space.id))) {
      return held.get(space.id) ?? mine?.a?.place ?? ours[0].a?.place ?? { cwd: space.folder ?? null, on: space.machine ?? null };
    }
  }
  const at = follow();
  held.set(space.id, at);
  return at;
}

// What an editor pane says it has unsaved: [{ path, on }], none to forget it.
export function tellUnsaved(tab, files) {
  const all = { ...(shared(UNSAVED) ?? {}) };
  if (files.length) all[tab] = files; else delete all[tab];
  setShared(UNSAVED, all);
}

// The files with the user's unsaved text in an editor pane still open: [{ path, on, tab }].
export function unsavedInEditors() {
  return Object.entries(shared(UNSAVED) ?? {}).filter(([tab, files]) => Array.isArray(files) && holds(EDITOR, tab))
    .flatMap(([tab, files]) => files.filter((f) => typeof f?.path === "string").map((f) => ({ path: f.path, on: f.on ?? null, tab })));
}
