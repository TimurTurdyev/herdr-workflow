// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The code tools of the editor (workflow-editor) in the Editor tab: it asks, this answers, as the viewer does for
// itself. Where a name is declared and used (lookup.js), back and forward, the syntax check of the saved file
// (check.js), Open in an IDE, Zed or micro. A copy with props { code: true } in a block of no size answers: it is
// always shown, the panels are not. The list of places is this mod again, as a window (props { places }).
// What the editor asks and is told (its header says the same):
//   workflow-editor.code-ask  [{ at, tab, what, path, on, line, start, end, text, dirty, opened }]  oldest first; what:
//                         usages, back, forward, open:<id>; line from 1, null from a preview or a picture; start and
//                         end: the selection in that line; text: the line; opened: the last workflow-editor.open it took
//   workflow-editor.code      { [tab]: { path, on, check: { line, message } | null, open: [{ id, label }], back, ahead } }
//   workflow-editor.shown     { [tab]: { path, on, saved } }  the file each editor shows; saved: when it was saved last
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { spaces, shared, setShared, theme, settings, openOverlay, closeOverlay, notify, readTextFile, checking } from "herdr";
import { nameAt, classify, langOf, findPlaces, wordIn, SECONDS } from "./lookup.js";
import { checkFile } from "./check.js";
import { IDES, ideFor, openIn } from "./ide.js";
import { launch, microFor } from "./launch.js";
import { openInEditor, asked, unsavedInEditors } from "./editor-tab.js";

const ASK = "workflow-editor.code-ask", TOLD = "workflow-editor.code", SHOWN = "workflow-editor.shown", OPEN = "workflow-editor.open";
// Back and forward per space: { [space]: { back: [place], ahead: [place], sent } }, place { path, on, line, start, end };
// sent: where the editor was sent last, { tab, place, openAt (the at of that workflow-editor.open), time }.
const HISTORY = "workflowGit.codeHistory";
// An ask made this soon after the editor was sent to a place, in the same file, is from before it got there; in
// another file it may still be reading it.
const SETTLE = 500, READING = 3000;
// An ask older than FRESH was left by a window closed before it was answered. KEEP places back and ahead at most.
const FRESH = 10000, KEEP = 50;
// The IDE a project goes to is looked up again after this: it may have been opened in another one meanwhile.
const IDE_FOR = 60000;
export const DIRTY_FOR_MICRO = "Save or drop the edits in the Editor first: micro opens the file as it is on disk.";
const NO_NAME = "Put the cursor on a name: a function, a class, a variable";
const NOT_HERE = "Usages: only for files on this computer";

const spaceOf = (tab) => spaces().find((s) => s.tabs.some((t) => t.id === tab))?.id ?? null;
const dirOf = (path) => path.replace(/\/[^/]*$/, "") || "/";

// The name the cursor is on in the asked line, and whether that line declares it; null with no name there.
export function nameOf(a) {
  const text = typeof a.text === "string" ? a.text : "", lang = langOf(a.path ?? "");
  const fits = Number.isInteger(a.start) && Number.isInteger(a.end) && a.start >= 0 && a.start <= a.end && a.end <= text.length;
  const name = fits ? nameAt(text, { start: a.start, end: a.end }, lang) : null;
  return name ? { name, lang, onDeclaration: classify(text, name, lang) === "decl" } : null;
}

// Where the editor is, to come back to: its cursor, or the place it was just sent to and hasn't shown yet (keys
// pressed faster than it opens files).
export function hereOf(a, sent = null) {
  const on = a.on ?? null, p = sent?.place;
  const away = p && (p.path !== a.path || (p.on ?? null) !== on), late = a.at - (sent?.time ?? 0) < (away ? READING : SETTLE);
  if (p && sent.tab === a.tab && (a.opened ?? 0) <= sent.openAt && late) return p;
  return { path: a.path, on, line: a.line ?? null, start: a.start ?? null, end: a.start ?? null };
}

// From a use whose name has one declaration elsewhere: that declaration; otherwise null, for the list.
export function straightTo(found, from, onDeclaration) {
  const decls = found.places.filter((x) => x.kind === "decl"), only = decls.length === 1 ? decls[0] : null;
  const itself = only && `${found.root}/${only.path}` === from.path && only.line === from.line;
  return !onDeclaration && only && !itself ? only : null;
}

// A place of the list as the editor opens it: the name selected on its line.
export function placeIn(root, place, name) {
  const at = wordIn(place.text, name, langOf(place.path));
  return { path: `${root}/${place.path}`, on: null, line: place.line, start: Math.max(0, at), end: at >= 0 ? at + name.length : 0 };
}

const histories = () => shared(HISTORY) ?? {};
export function historyOf(space) {
  const h = histories()[space];
  return { back: Array.isArray(h?.back) ? [...h.back] : [], ahead: Array.isArray(h?.ahead) ? [...h.ahead] : [], sent: h?.sent ?? null };
}
const keepHistory = (space, h) => setShared(HISTORY, { ...histories(), [space]: { back: h.back.slice(-KEEP), ahead: h.ahead.slice(-KEEP), sent: h.sent ?? null } });

// The place opened in the space's Editor tab (a place with no line: just the file); what was sent, for hereOf.
function show(space, tab, to) {
  const select = Number.isInteger(to.line) ? { line: to.line, start: to.start ?? 0, end: to.end ?? to.start ?? 0 } : undefined;
  openInEditor(space, { from: tab, file: { path: to.path, on: to.on ?? null, select } });
  return { tab, place: to, openAt: shared(OPEN)?.at ?? 0, time: Date.now() };
}

// A jump: the place in the space's Editor tab, where it came from kept for Back.
export function go(space, tab, to, from) {
  const h = historyOf(space);
  h.back.push(from); h.ahead = [];
  h.sent = show(space, tab, to);
  keepHistory(space, h);
}

// Back or forward from where the editor is; false when there is nowhere to go.
export function move(space, a, back) {
  const h = historyOf(space), to = (back ? h.back : h.ahead).pop();
  if (!to) return false;
  (back ? h.ahead : h.back).push(hereOf(a, h.sent));
  h.sent = show(space, a.tab, to);
  keepHistory(space, h);
  return true;
}

// The copy that answers: an ask at a time, and what the editors show checked once opened and after each save.
export class CodeNav {
  init(_p, cx) {
    this.told = new Map(); // tab -> { key, check, open }
    this.ides = new Map(); // folder -> { at, found }
    this.search = null;
    if (checking()) return;
    cx.timer.every(150, (cx) => this.tick(cx));
  }

  render() { return div(); }

  tick(cx) {
    const q = shared(ASK);
    // Taken at once: a second window's copy finds nothing left to answer. In order: each Back starts where the one
    // before it went.
    if (q) {
      setShared(ASK, null);
      for (const a of Array.isArray(q) ? q : [q]) if (a && Date.now() - (a.at ?? 0) < FRESH) this.answer(a, cx);
    }
    this.tell(cx);
  }

  answer(a, cx) {
    const space = spaceOf(a.tab);
    if (!space || typeof a.path !== "string" || typeof a.what !== "string") return;
    if (a.what === "usages") return this.usages(space, a, cx);
    if (a.what === "back" || a.what === "forward") return void move(space, a, a.what === "back");
    if (a.what.startsWith("open:")) return this.open(space, a, a.what.slice(5), cx);
  }

  // The name under the cursor: from a use with one declaration straight to it, otherwise the list of places.
  usages(space, a, cx) {
    if (a.on) return void notify({ title: NOT_HERE, level: "info" });
    const asked = nameOf(a);
    if (!asked) return void notify({ title: NO_NAME, level: "info" });
    const { name, onDeclaration } = asked, from = hereOf(a, historyOf(space).sent), token = this.search = {};
    cx.spawn(async (cx) => {
      // The saved text: the search goes by the files on disk, and this one too when it is outside any repository.
      const text = (await readTextFile(a.path).catch(() => null)) ?? "";
      const found = await search(a.path, name, text, false, cx, () => this.search !== token);
      if (!found) return;
      const to = found.error ? null : straightTo(found, from, onDeclaration);
      if (to) return go(space, a.tab, placeIn(found.root, to, name), from);
      // A window: it stays while the places are gone through; a new search takes its place.
      openOverlay({ mod: "workflow-git", kind: "window", key: "code-places", width: 760, height: 460, props: { places: { name, onDeclaration, space, tab: a.tab, from, found, at: Date.now() } } });
    });
  }

  open(space, a, id, cx) {
    if (a.on) return;
    if (id === "micro") return this.micro(space, a, cx);
    cx.spawn(async () => {
      const dir = dirOf(a.path);
      let ide = await this.ide(dir);
      // The item may be older than the look-up: the project may be in another IDE now, or in none.
      if (id !== "zed" && id !== ide?.app) { this.ides.delete(dir); ide = await this.ide(dir); this.relist(dir, ide); }
      const app = id === "zed" ? id : ide?.app ?? null;
      if (!app) return void notify({ title: `No IDE has this project now: ${dir}`, body: "Open it in Zed or micro.", level: "info" });
      const r = await openIn(app, ide?.project ?? dir, a.path, a.line ?? 1).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
      if (r?.code !== 0) notify({ title: `Couldn't open it in ${IDES[app] ?? (app === "zed" ? "Zed" : app)}`, body: (r?.stderr ?? "").trim(), level: "error" });
    });
  }

  // In micro, in a tab of its own; not over unsaved text: micro would open the file as it is on disk.
  micro(space, a, cx) {
    const unsaved = () => a.dirty === true || unsavedInEditors().some((f) => f.path === a.path && !f.on) ? DIRTY_FOR_MICRO : null;
    if (unsaved()) return void notify({ title: DIRTY_FOR_MICRO, level: "info" });
    cx.spawn(async (cx) => {
      const where = await microFor(a.path);
      const result = where ? await launch("micro", { space, from: a.tab, place: asked(space)?.place ?? { cwd: where.dir, on: null }, dir: where.dir, target: where.path,
        args: [String(a.line)], name: `micro: ${where.path.split("/").pop()}`, sleep: (ms) => cx.sleep(ms), ready: unsaved })
        : "The file isn't on disk";
      if (result !== "focused" && result !== "opened" && result !== "starting") notify({ title: result, level: "info" });
    });
  }

  ide(dir) {
    const was = this.ides.get(dir);
    if (was && Date.now() - was.at < IDE_FOR) return was.found;
    const found = ideFor(dir).catch(() => null);
    this.ides.set(dir, { at: Date.now(), found });
    return found;
  }

  // What each editor shows: checked when it opens and after each save, its Open in items, back and forward.
  tell(cx) {
    const shown = shared(SHOWN) ?? {}, all = histories(), next = {};
    for (const [tab, s] of Object.entries(shown)) {
      if (typeof s?.path !== "string") continue;
      const on = s.on ?? null, key = JSON.stringify([s.path, on, s.saved ?? null]);
      let t = this.told.get(tab);
      if (t?.key !== key) {
        const was = t;
        t = { key, check: null, open: [] };
        // The same file saved again: its Open in items stay while it is checked again.
        const [wasPath, wasOn] = was ? JSON.parse(was.key) : [];
        if (was && wasPath === s.path && wasOn === on) t.open = was.open;
        this.told.set(tab, t);
        if (!on) this.look(tab, t, s.path, cx);
      }
      const h = all[spaceOf(tab)];
      next[tab] = { path: s.path, on, check: t.check, open: t.open, back: h?.back?.length ?? 0, ahead: h?.ahead?.length ?? 0 };
    }
    for (const tab of [...this.told.keys()]) if (!(tab in shown)) this.told.delete(tab);
    const text = JSON.stringify(next);
    if (text !== this.published) { this.published = text; setShared(TOLD, next); }
  }

  look(tab, t, path, cx) {
    cx.spawn(async () => {
      const [check, ide] = await Promise.all([checkFile(path, readTextFile).catch(() => null), this.ide(dirOf(path))]);
      if (this.told.get(tab) !== t) return;
      t.check = check ? { line: check.line, message: check.message } : null;
      t.open = openItems(ide);
    });
  }

  // The Open in items of the files shown in this folder, after its IDE was looked up again.
  relist(dir, ide) {
    for (const t of this.told.values()) {
      const [path, on] = JSON.parse(t.key);
      if (!on && dirOf(path) === dir && t.open.length) t.open = openItems(ide);
    }
  }
}

const openItems = (ide) => [...(ide?.app ? [{ id: ide.app, label: IDES[ide.app] ?? ide.app }] : []), { id: "zed", label: "Zed" }, { id: "micro", label: "micro" }];

// The classifying goes in slices with the window drawn between them.
function search(file, name, text, ignored, cx, stale) {
  return findPlaces({ file, name, text, ignored, pause: () => cx.sleep(1), stale })
    .catch((e) => ({ root: dirOf(file), outside: false, incomplete: null, error: String(e?.message ?? e), places: [], more: 0, total: 0 }));
}

// The list of places, as a window: a row opens its place in the Editor tab and the list stays, the row marked, for
// the next one. Esc or its button closes it.
export class Places {
  init(p, cx) {
    const q = p.places ?? {};
    this.q = q; this.overlay = p.overlay ?? null;
    this.list = { ...(q.found ?? { places: [], more: 0, total: 0 }), loading: false, ignored: false };
    this.at = -1; this.picked = -1; this.since = q.at ?? Date.now();
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  // The rows: the way to look further first when there is no declaration, then the groups.
  items() {
    const p = this.list, items = [];
    if (!p.loading && !p.outside && !p.ignored && !p.error && !p.places.some((x) => x.kind === "decl")) items.push({ ignored: true });
    for (const [kind, label] of [["decl", "Declarations"], ["call", "Uses"], ["other", "Other mentions"]]) {
      const rows = p.places.map((x, i) => ({ x, i })).filter(({ x }) => x.kind === kind);
      if (!rows.length) continue;
      items.push({ head: `${label} (${rows.length})` });
      for (const r of rows) items.push({ place: r.x, i: r.i });
    }
    if (p.more) items.push({ head: `${p.more} more not shown` });
    return items;
  }

  // Back goes through the places picked here in turn, then to where the list was asked: a jump starts where the
  // last one from here (or Back, Forward) went.
  pick(item, cx) {
    const q = this.q;
    if (item?.ignored) return this.again(cx);
    if (!item?.place || !q.space) return;
    const sent = historyOf(q.space).sent;
    go(q.space, q.tab, placeIn(this.list.root, item.place, q.name), sent && sent.time >= this.since ? sent.place : q.from);
    this.picked = item.i;
    this.handle.focus();
    cx.notify();
  }

  again(cx) {
    const q = this.q, p = this.list = { ...this.list, loading: true, ignored: true, places: [], more: 0, total: 0 };
    this.at = -1; this.picked = -1;
    cx.spawn(async (cx) => {
      const text = (await readTextFile(q.from.path).catch(() => null)) ?? "";
      const found = await search(q.from.path, q.name, text, true, cx, () => this.list !== p);
      if (!found || this.list !== p) return;
      Object.assign(p, found, { loading: false });
      cx.notify();
    });
    cx.notify();
  }

  key(e, cx) {
    const items = this.items(), can = (i) => Boolean(items[i]?.place || items[i]?.ignored);
    if (e.key === "enter") this.pick(items[this.at], cx);
    else if (e.key === "escape") closeOverlay(this.overlay);
    else if (e.key === "up" || e.key === "down") {
      const by = e.key === "up" ? -1 : 1;
      let i = this.at;
      do { i += by; } while (i >= 0 && i < items.length && !can(i));
      if (i >= 0 && i < items.length) this.at = i;
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  render(cx) {
    const t = theme(), p = this.list, q = this.q, items = this.items(), height = 24;
    const status = p.loading ? "Searching..." : p.error ? p.error
      : `${p.total} ${p.total === 1 ? "place" : "places"}${p.more ? `, the first ${p.places.length} shown` : ""}${p.outside ? " in this file (it isn't in a git repository)" : ""}${p.ignored ? ", ignored folders too" : ""}`;
    const cut = p.incomplete === "time" ? `incomplete: the search stopped after ${SECONDS} s` : p.incomplete === "lines" ? "incomplete: too many lines matched" : "";
    // The search reads the files on disk: in one with unsaved text the lines may have moved.
    const unsaved = new Set(unsavedInEditors().filter((f) => !f.on).map((f) => f.path));
    const moved = p.places.some((x) => unsaved.has(`${p.root}/${x.path}`));
    return v_flex().id("code-places").size_full().bg(t.background).text_color(t.foreground).text_size(12)
      .track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().flex_none().h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_medium().child(q.name ?? ""))
        .child(div().flex_none().text_color(p.error ? t.ansi1 : t.dim).child(status))
        .child(div().flex_1().min_w(0).truncate().text_color(t.ansi3).child(cut))
        // A press the window doesn't stop drags it: the header does, its button and the list don't.
        .child(div().id("code-places-close").flex_none().p(4).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Close (Esc)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => closeOverlay(this.overlay))
          .child(svg("mods/workflow-git/close.svg").size(12).text_color(t.dim))))
      .when(moved, (e) => e.child(div().flex_none().px(12).py(4).border_b(1).border_color(t.border).text_color(t.dim)
        .child("Unsaved text in a file below: its places are as saved, the lines may have moved")))
      .child(div().flex_1().min_h(0).relative().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(v_virtual_list("code-places-list", items.length, height, (i) => String(i), (range) => {
          const out = [];
          for (let k = range.start; k < range.end; k++) out.push(this.row(items[k], k, t, height, unsaved));
          return out;
        }).size_full().on_item_click((key, cx) => { this.at = Number(key); this.pick(items[this.at], cx); }))
        .child(Scrollbar.vertical("code-places-list").viewport_from_layout().absolute().inset_0()));
  }

  row(item, k, t, height, unsaved) {
    const row = h_flex().w_full().h(height).flex_none().px(12).gap(10).items_center();
    if (item.head) return row.text_size(11).text_color(t.dim).font_medium().child(item.head);
    const on = k === this.at;
    if (item.ignored) return row.cursor_pointer().text_color(t.accent).hover((s) => s.bg(t.hover)).when(on, (e) => e.bg(t.selected))
      .child("No declaration here: search ignored folders too (vendor, node_modules)");
    const x = item.place;
    return row.cursor_pointer().hover((s) => s.bg(t.hover)).when(on, (e) => e.bg(t.selected))
      .when(item.i === this.picked, (e) => e.border_l(2).border_color(t.accent).font_medium())
      .child(div().flex_none().max_w(320).truncate().text_color(t.muted).child(`${x.path}:${x.line}`))
      .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family ?? "JetBrains Mono").child(x.text.trim()))
      .when(unsaved.has(`${this.list.root}/${x.path}`), (e) => e.child(div().flex_none().text_color(t.dim).child("unsaved")));
  }
}
