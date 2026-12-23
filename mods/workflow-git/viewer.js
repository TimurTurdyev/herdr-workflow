// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, Editor, EditorState, Input, InputState } from "gpui-base";
import { shared, setShared, theme, settings, run, panes, spaces, window, readTextFile, writeTextFile } from "herdr";
import { diffState, rowHeight, charWidth, readWorktreeDiff, readCommitDiff, readTreeDiff } from "./diff.js";
import { stamp } from "./history.js";
import { launch, microFor } from "./launch.js";
import { viewerKey, viewerTab, tabTitle, remember, openedFrom, moveLast, justOpened } from "./tabs.js";
import { compile, findAll, nearest, step, current, replacement, replaceAll, LIMIT } from "./search.js";
import { checkFile, interpreterOf } from "./check.js";
import { nameAt, classify, langOf, findPlaces, wordIn, SECONDS } from "./lookup.js";
import { IDES, ideFor, openIn } from "./ide.js";
import { snapshot, clearSnapshot, closeDraft, keep, offered, take, finishClosedSave, releaseViewer, recoverSaved, forgetMatchingHistory } from "./drafts.js";
// Viewer tabs with unsaved edits, so the Git panel can warn before lazygit switches the tree under them.
const EDITING = "workflowGit.editing";

// The diff of one file, or the file itself for editing, in a tab of its own; the Git and Files panels decide which.
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
// Extensions the editor's highlighter (syntect's default set) knows by itself.
const KNOWN = new Set(["js", "json", "html", "htm", "xml", "css", "md", "markdown", "yaml", "yml", "py", "rb", "php", "go", "rs", "c", "h", "cc", "cpp", "hpp",
  "java", "lua", "sql", "sh", "bash", "zsh", "fish", "pl", "pm", "diff", "patch", "txt", "tex", "scala", "hs", "ml", "erl", "clj", "r", "m", "cs", "d", "groovy", "tcl", "bat", "cmd"]);
// A script without a known extension goes by the program in its first line.
const SCRIPTS = { bash: "bash", sh: "bash", zsh: "bash", dash: "bash", ksh: "bash", ash: "bash", node: "js", deno: "js", bun: "js", php: "php", ruby: "rb", perl: "pl" };

export function languageOf(path, text) {
  const name = path.split("/").pop(), ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (ext && (KNOWN.has(ext) || ext in LANG)) return LANG[ext] ?? ext;
  const program = interpreterOf(text.split("\n", 1)[0]);
  return (program && (SCRIPTS[program] ?? (/^python[\d.]*$/.test(program) ? "py" : null))) || ext || "txt";
}

// Long lines wrap unless switched off. One choice for every viewer: localStorage would be one per space (props).
const WRAP = "workflowGit.wrap";
const wrapping = () => shared(WRAP) !== false;

const DIRTY_FOR_MICRO = "Save or drop the edits here first: micro opens the file as it is on disk.";
// While typing, the matches are counted again at most this often: a full pass over a big file takes tens of ms.
const FIND_EVERY = 100;

export default class Viewer {
  init(p, cx) {
    this.handle = cx.focus_handle();
    // Places visited by going to a declaration or a use, for back and forward; for the life of the tab.
    this.back = []; this.ahead = []; this.places = null;
    this.space = p.space ?? null; this.tabId = null; this.diff = diffState([]); this.shown = null; this.text = null; this.selected = null;
    // A pane of the version that opened beside the terminal: files open in a tab of their own now.
    if (!this.space) {
      const old = panes().find((x) => x.mod === "workflow-git" && x.tab === p.tab);
      if (old) cx.spawn(async (cx) => { await cx.sleep(0); run("pane.close", { pane: old.pane }); });
      return;
    }
    releaseViewer(this.space);
    // An agent may be editing the file: re-read it while the tab is on screen; a hidden one catches up once shown.
    cx.timer.every(3000, (cx) => {
      this.onScreen = this.shownNow();
      if (this.onScreen) this.refresh(cx);
    });
    // A window in the background draws a new tab late: have the file ready for its first frame.
    const target = this.target();
    if (target) this.load(target, cx);
  }

  // Its own tab, once listed; kept, so closing still knows it.
  tab() { return this.tabId ??= this.space ? viewerTab(this.space) : null; }

  // The selected tab of the space on screen, in the window in use.
  shownNow() {
    const tab = this.tab(), s = spaces().find((x) => x.id === this.space), t = s?.tabs.find((x) => x.id === tab);
    return Boolean(s?.active && t?.active) && window()?.active !== false;
  }

  // The diff and the file being edited, read again.
  refresh(cx) {
    const target = this.target();
    if (!target) return;
    if (target.at === this.shown && target.kind === "worktree" && !this.loading) this.load(target, cx, true);
    if (this.edit && !this.edit.saving) this.follow(this.edit, cx);
  }

  // From render: Herdr draws again when the selected tab or space changes, so a tab back on screen catches up
  // at once, not at the next tick.
  noticeShown(cx) {
    const now = this.shownNow();
    if (now && this.onScreen === false) cx.spawn(async (cx) => this.refresh(cx));
    this.onScreen = now;
  }

  publishEditing() {
    const tab = this.tab();
    if (!tab) return;
    const all = shared(EDITING) ?? {}, file = this.edit?.dirty ? this.edit.file : null;
    if ((all[tab]?.file ?? null) === file) return;
    const next = { ...all };
    if (file) next[tab] = { file, on: null }; else delete next[tab];
    setShared(EDITING, next);
  }

  // While this tab is active, the panels show where the file came from; closing it goes back to the tab it came from.
  publishShown(target) {
    const tab = this.tab();
    if (!tab) return;
    remember(tab, { space: this.space, from: target.from, place: { cwd: target.home, on: target.on ?? null }, kind: "viewer" });
    if (!this.placed) { this.placed = true; if (justOpened(this.space)) moveLast(tab, this.space); }
    this.registered = target.at;
    // An entry left by the copy before a reload or restart.
    this.publishEditing();
    const title = tabTitle(target);
    if (this.titled !== title) { this.titled = title; run("tab.rename", { id: tab, name: title }); }
  }

  target() { return this.space ? shared(viewerKey(this.space)) : null; }

  load(target, cx, quiet = false) {
    const at = target.at, dir = `${target.root}/${target.path}`.replace(/\/[^/]*$/, "");
    if (this.ideDir !== dir && !target.on) {
      this.ideDir = dir; this.ide = null;
      cx.spawn(async (cx) => { const ide = await ideFor(dir).catch(() => null); if (this.ideDir === dir) { this.ide = ide; cx.notify(); } });
    }
    if (!quiet) { this.shown = at; this.view = target; this.diff = diffState([]); this.text = null; this.error = null; this.selected = null; this.publishShown(target); }
    if (target.kind === "file") { this.startEdit(cx); return; }
    this.loading = true;
    // A quiet re-read draws only when the diff changed.
    let changed = !quiet;
    cx.spawn(async (cx) => {
      try {
        // A stash entry: its untracked files against nothing, the rest against its base.
        const loose = target.kind === "stash" && (target.untrackedFiles ?? []).includes(target.path);
        const lines = target.kind === "commit" ? await readCommitDiff(target.root, target.on, target.sha, target.path)
          : target.kind === "stash" ? await readTreeDiff(target.root, target.on, loose ? null : target.base, loose ? target.untracked : target.sha, target.path)
          : await readWorktreeDiff(target.root, target.on, target.path);
        const text = lines.join("\n");
        if (this.shown === at && text !== this.text) { this.text = text; this.diff = diffState(lines); changed = true; }
      } catch (e) {
        if (this.shown === at && !quiet) this.error = String(e?.message ?? e);
      } finally {
        if (this.shown === at) this.loading = false;
        if (changed) cx.notify();
      }
    });
  }

  go(step) {
    const target = this.target(), files = target?.files ?? [], next = files[files.indexOf(target?.path) + step];
    if (next) setShared(viewerKey(this.space), { ...target, path: next, at: Date.now() });
  }

  lineFor() {
    if (this.edit) return this.edit.state.value().slice(0, this.edit.state.selected_range().start).split("\n").length;
    const rows = this.diff.rows, picked = rows[this.selected];
    const row = picked?.new !== undefined ? picked : rows.find((r) => r.kind === "add") ?? rows.find((r) => r.new !== undefined);
    return row?.new ?? 1;
  }

  // Edits the file as it is on disk now; a save fails if something else changed it meanwhile.
  startEdit(cx) {
    const target = this.view, at = this.shown;
    if (!target || target.on) return;
    const line = target.kind === "file" ? target.line ?? 1 : this.lineFor();
    const file = `${target.root}/${target.path}`;
    cx.spawn(async (cx) => {
      try {
        const disk = await readTextFile(file);
        const text = disk ?? "";
        if (this.shown !== at || this.edit) return;
        recoverSaved(file, disk);
        if (disk === null && !offered(file).length) throw new Error("The file is not on disk (deleted?)");
        if (text.includes("\0")) throw new Error("Binary file");
        const t = theme();
        const state = EditorState.new({ language: languageOf(target.path, text), value: text, font_family: settings().font_family, soft_wrap: wrapping(),
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        const pick = target.kind === "file" ? target.pick ?? null : null;
        this.goTo(state, line, pick);
        state.on("change", (_e, cx) => {
          const edit = this.edit;
          if (edit?.state !== state) return;
          const dirty = state.value() !== edit.original;
          if (edit.dirty !== dirty) { edit.dirty = dirty; if (dirty) edit.note = null; this.publishEditing(); cx.notify(); }
          snapshot(edit, this.space);
          if (this.find?.open) this.queueFind(cx, false);
        });
        state.on("focus", () => { if (this.edit?.state === state) this.edit.focused = true; });
        state.on("blur", () => { if (this.edit?.state === state) this.edit.focused = false; });
        this.edit = { file, state, original: text, dirty: false, conflict: false, gone: false, note: null, error: null, draft: offered(file).at(-1), check: null, wrap: wrapping() };
        this.runCheck(this.edit, cx);
        if (this.find?.open) this.refreshFind(cx, false);
        state.focus();
        if (line > 1 || pick) this.goLater(state, line, cx, pick);
      } catch (e) { if (this.shown === at) this.error = `Cannot edit: ${e?.message ?? e}`; }
      cx.notify();
    });
  }

  // Editor state can't change during render: move the cursor from a task, once the editor is drawn.
  goLater(state, line, cx, name = null) {
    cx.spawn(async (cx) => {
      await cx.sleep(30);
      if (this.edit?.state !== state) return;
      this.goTo(state, line, name);
      state.focus();
      cx.notify();
    });
  }

  // The cursor at the start of a line, or the name on it selected.
  goTo(state, line, name = null) {
    const value = state.value(), lines = value.split("\n");
    const offset = Math.min(value.length, lines.slice(0, Math.max(0, line - 1)).reduce((n, l) => n + l.length + 1, 0));
    const at = name ? wordIn(lines[line - 1] ?? "", name, langOf(this.view?.path ?? "")) : -1;
    state.set_selected_range(at >= 0 ? { start: offset + at, end: offset + at + name.length } : { start: offset, end: offset });
  }

  // The file on disk, after it opens and after each save; the bar stays about the saved version while typing.
  runCheck(edit, cx) {
    const target = this.view;
    if (!target || target.on) return;
    cx.spawn(async (cx) => {
      const found = await checkFile(edit.file, readTextFile).catch(() => null);
      if (this.edit !== edit) return;
      edit.check = found;
      cx.notify();
    });
  }

  toggleWrap(cx) {
    const on = !wrapping();
    setShared(WRAP, on);
    if (this.edit) { this.edit.wrap = on; this.edit.state.set_soft_wrap(on); }
    cx.notify();
  }

  // Keys of the editor and the find bar; Herdr's own (keys.json) don't reach here.
  key(ev, cx) {
    const k = ev.key, cmd = ev.modifiers.platform, f = this.find;
    if (!this.edit) return;
    if (!cmd && !ev.modifiers.control && this.steppedOn() && this.typeIntoFind(ev, cx)) return cx.stop_propagation();
    if (cmd && k === "s") this.save(cx);
    // Cmd+B and Cmd+[ ] are Herdr's (sidebar, agents): Cmd+Option+B and Ctrl+- / Ctrl+Shift+- as in Zed and VS Code.
    else if (cmd && ev.modifiers.alt && k === "b") this.lookup(cx);
    else if (ev.modifiers.control && !cmd && (k === "-" || k === "_")) ev.modifiers.shift || k === "_" ? this.goAhead(cx) : this.goBack(cx);
    else if (cmd && k === "f") this.openFind(cx, ev.modifiers.alt);
    else if (cmd && k === "r") this.openFind(cx, true);
    else if (cmd && k === "g") f?.open ? this.findStep(cx, ev.modifiers.shift) : this.openFind(cx);
    // Enter steps while a match is selected, from the field or the editor; elsewhere it stays a new line.
    else if (k === "enter" && !cmd && f?.open && this.findEnter(cx, ev.modifiers.shift)) {}
    else if (k === "escape" && f?.open) this.closeFind(cx);
    else if (k === "escape" && this.places) this.closePlaces(cx);
    else return;
    cx.stop_propagation();
  }

  // A find step left the match selected and the keyboard in the editor (to draw it): the next letters
  // still refine the query rather than overwrite the match. A click in the text ends that.
  steppedOn() {
    const f = this.find, edit = this.edit;
    if (!f?.open || !f.stepped || !edit?.focused) return false;
    const sel = edit.state.selected_range();
    return sel.start === f.stepped.start && sel.end === f.stepped.end;
  }

  typeIntoFind(ev, cx) {
    const q = this.find.query, v = q.value(), back = ev.key === "backspace" || ev.key === "delete";
    const text = ev.key_char;
    if (!back && (!text || /[\r\n\t\x1b]/.test(text))) return false;
    this.edit.focused = false;
    q.focus();
    const last = back ? (Array.from(v).pop() ?? "") : "";
    q.set_selected_range({ start: v.length - last.length, end: v.length });
    q.replace(back ? "" : text);
    this.queueFind(cx, true);
    return true;
  }

  // A release over the text: a click or a double-click there is an edit of its own, not a find step.
  // With Cmd it goes to the name clicked, once the editor has moved the cursor there.
  clickedText(ev, cx) {
    const p = ev.local_position, b = ev.bounds;
    if (!p || !b || p.x < 0 || p.y < 0 || p.x > b.width || p.y > b.height) return;
    if (this.find) this.find.stepped = null;
    if (ev.modifiers.platform && !ev.modifiers.shift && !ev.modifiers.alt) cx.spawn(async (cx) => { await cx.sleep(30); this.lookup(cx); });
  }

  // Where the cursor is: for back and forward.
  here() { const t = this.view; return t && { root: t.root, path: t.path, line: this.lineFor() }; }

  // The name under the cursor: from a use with one declaration straight to it, otherwise the list of places.
  lookup(cx) {
    const edit = this.edit, target = this.view;
    if (!edit || !target || target.on) return;
    const text = edit.state.value(), sel = edit.state.selected_range(), lang = langOf(target.path), name = nameAt(text, sel, lang);
    if (!name) { this.places = { note: "Put the cursor on a name: a function, a class, a variable" }; cx.notify(); return; }
    const line = text.slice(0, sel.start).split("\n").length;
    const onDeclaration = classify(text.split("\n")[line - 1] ?? "", name, lang) === "decl";
    this.search({ name, from: { root: target.root, path: target.path, line }, onDeclaration, ignored: false, first: true }, cx);
  }

  search(query, cx) {
    const p = this.places = { ...query, loading: true, places: [], more: 0, total: 0, picked: null };
    cx.spawn(async (cx) => {
      // The classifying goes in slices with the window drawn between them, and stops once another search replaced this one.
      const found = await findPlaces({ file: `${query.from.root}/${query.from.path}`, name: query.name, text: this.edit?.state.value() ?? "", ignored: query.ignored,
        pause: () => cx.sleep(1), stale: () => this.places !== p })
        .catch((e) => ({ error: String(e?.message ?? e), places: [], more: 0, total: 0 }));
      if (!found || this.places !== p) return;
      Object.assign(p, found, { loading: false });
      const decls = p.places.filter((x) => x.kind === "decl"), only = decls.length === 1 ? decls[0] : null;
      const itself = only && `${p.root}/${only.path}` === `${query.from.root}/${query.from.path}` && only.line === query.from.line;
      if (query.first && !query.onDeclaration && only && !itself) { this.places = null; this.jump(this.placeTarget(p, only), cx); }
      cx.notify();
    });
    cx.notify();
  }

  placeTarget(p, place) { return { root: p.root, path: place.path, line: place.line, name: p.name }; }

  pickPlace(i, cx) {
    const p = this.places, place = p?.places?.[i];
    if (!place) return;
    p.picked = i;
    this.jump(this.placeTarget(p, place), cx);
  }

  closePlaces(cx) {
    this.places = null;
    this.edit?.state.focus();
    cx.notify();
  }

  jump(to, cx) {
    const here = this.here();
    if (here) { this.back.push(here); this.ahead = []; }
    this.open(to, cx);
  }

  goBack(cx) {
    const to = this.back.pop(), here = this.here();
    if (!to) return;
    if (here) this.ahead.push(here);
    this.open(to, cx);
  }

  goAhead(cx) {
    const to = this.ahead.pop(), here = this.here();
    if (!to) return;
    if (here) this.back.push(here);
    this.open(to, cx);
  }

  // A place in this tab: in the open file the cursor moves; another file goes the way a click in Files does,
  // so unsaved edits here hold it behind the Save / Discard bar.
  open(to, cx) {
    const target = this.view, file = `${to.root}/${to.path}`;
    if (this.edit && target && `${target.root}/${target.path}` === file) {
      this.goTo(this.edit.state, to.line, to.name ?? null);
      this.edit.state.focus();
      cx.notify();
      return;
    }
    const latest = this.target() ?? target ?? {};
    // Under the root the panels gave, when the file is: the Files panel then finds it.
    const inRoot = latest.root && file.startsWith(latest.root + "/");
    const root = inRoot ? latest.root : to.root, path = inRoot ? file.slice(latest.root.length + 1) : to.path;
    const files = latest.root === root && latest.files?.includes(path) ? latest.files : [path];
    setShared(viewerKey(this.space), { ...latest, kind: "file", root, path, files, line: to.line, pick: to.name ?? null, on: null, sha: undefined, at: Date.now() });
    cx.notify();
  }

  placesPanel(t) {
    const p = this.places, height = 24;
    if (!p.name) return h_flex().flex_none().h(30).px(12).gap(8).items_center().border_t(1).border_color(t.border).text_size(12).text_color(t.dim)
      .child(div().flex_1().child(p.note)).child(this.closeIcon(t));
    const items = [], groups = [["decl", "Declarations"], ["call", "Uses"], ["other", "Other mentions"]];
    // No declaration in the repository: the way to look further goes first, above a long list of uses.
    if (!p.loading && !p.outside && !p.ignored && !p.error && !p.places.some((x) => x.kind === "decl")) items.push({ ignored: true });
    for (const [kind, label] of groups) {
      const rows = p.places.map((x, i) => ({ x, i })).filter(({ x }) => x.kind === kind);
      if (!rows.length) continue;
      items.push({ head: `${label} (${rows.length})` });
      for (const r of rows) items.push({ place: r.x, i: r.i });
    }
    if (p.more) items.push({ head: `${p.more} more not shown` });
    const status = p.loading ? "Searching..." : p.error ? p.error
      : `${p.total} ${p.total === 1 ? "place" : "places"}${p.more ? `, the first ${p.places.length} shown` : ""}${p.outside ? " in this file (it isn't in a git repository)" : ""}${p.ignored ? ", ignored folders too" : ""}`;
    const cut = p.incomplete === "time" ? `incomplete: the search stopped after ${SECONDS} s` : p.incomplete === "lines" ? "incomplete: too many lines matched" : "";
    return v_flex().flex_none().h(260).border_t(1).border_color(t.border).text_size(12)
      .child(h_flex().flex_none().h(30).px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_medium().child(p.name))
        .child(div().flex_none().text_color(p.error ? t.ansi1 : t.dim).child(status))
        .child(div().flex_1().min_w(0).truncate().text_color(t.ansi3).child(cut))
        .child(this.closeIcon(t)))
      .child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list("viewer-places", items.length, height, (i) => String(i), (range) => {
          const out = [];
          for (let k = range.start; k < range.end; k++) out.push(this.placeRow(items[k], t, height, p));
          return out;
        }).size_full().on_item_click((key, cx) => {
          const item = items[Number(key)];
          if (item?.place) this.pickPlace(item.i, cx);
          else if (item?.ignored) this.search({ name: p.name, from: p.from, onDeclaration: p.onDeclaration, ignored: true, first: false }, cx);
        }))
        .child(Scrollbar.vertical("viewer-places").viewport_from_layout().absolute().inset_0()));
  }

  closeIcon(t) {
    return h_flex().id("viewer-places-close").size(22).flex_none().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted)
      .tooltip("Close the list (Esc)").hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.closePlaces(cx))
      .child(svg("mods/workflow-git/close.svg").size(12));
  }

  placeRow(item, t, height, p) {
    const row = h_flex().w_full().h(height).flex_none().px(12).gap(10).items_center();
    if (item.head) return row.text_size(11).text_color(t.dim).font_medium().child(item.head);
    if (item.ignored) return row.cursor_pointer().text_color(t.accent).hover((s) => s.bg(t.hover)).child("No declaration here: search ignored folders too (vendor, node_modules)");
    const x = item.place;
    return row.cursor_pointer().hover((s) => s.bg(t.hover)).when(p.picked === item.i, (e) => e.bg(t.selected))
      .child(div().flex_none().max_w(360).truncate().text_color(t.muted).child(`${x.path}:${x.line}`))
      .child(div().flex_1().min_w(0).truncate().font_family(settings().font_family ?? "JetBrains Mono").child(x.text.trim()));
  }

  goToLine(line, cx) {
    const state = this.edit?.state;
    if (!state) return;
    if (this.find) this.find.stepped = null;
    this.goTo(state, line);
    state.focus();
    cx.notify();
  }

  // The find bar stays for the tab; its inputs are made at the first open, not in render.
  openFind(cx, replace = false) {
    const edit = this.edit;
    if (!edit) return;
    if (!this.find) {
      const query = InputState.new({ placeholder: "Find" }), by = InputState.new({ placeholder: "Replace with" });
      this.find = { query, by, open: false, replace: false, regex: false, caseSensitive: false, wholeWord: false, re: null, matches: [], more: false, error: null, note: null };
      query.on("change", (_e, cx) => { this.find.note = null; this.queueFind(cx, true); });
    }
    const f = this.find, sel = edit.state.selected_range(), picked = edit.state.value().slice(sel.start, sel.end);
    f.anchor = sel.start;
    f.open = true; f.replace = f.replace || replace;
    if (picked && !picked.includes("\n") && picked !== f.query.value()) f.query.set_value(picked);
    (f.replace && replace ? f.by : f.query).focus();
    // Land once the bar is drawn: it takes height from the editor, and a match at the edge would end up under it.
    cx.spawn(async (cx) => { await cx.sleep(30); if (this.find === f && f.open) this.refreshFind(cx, !picked); });
    cx.notify();
  }

  closeFind(cx) {
    if (!this.find?.open) return;
    this.find.open = false; this.find.stepped = null;
    this.edit?.state.focus();
    cx.notify();
  }

  // Matches in the text as it is now; `land` selects the one at or after where the search began.
  refreshFind(cx, land) {
    const f = this.find, edit = this.edit;
    if (!f || !edit) return;
    const c = compile(f.query.value(), f), found = c.re ? findAll(edit.state.value(), c.re) : { matches: [], more: false };
    Object.assign(f, { re: c.re ?? null, error: c.error ?? null, matches: found.matches, more: found.more, pending: false, land: false, at: Date.now() });
    const landed = land && f.matches.length ? nearest(f.matches, f.anchor ?? 0) : -1;
    if (landed >= 0) this.pick(f.matches[landed], cx);
    cx?.notify();
    return landed;
  }

  // A change while typing: searched at once if the last pass was long enough ago, otherwise once after the wait,
  // for every change made meanwhile. `land` holds if any of them asked for it.
  queueFind(cx, land) {
    const f = this.find;
    if (!f) return;
    f.pending = true; f.land = f.land || land;
    if (f.waiting) return;
    const wait = (f.at ?? 0) + FIND_EVERY - Date.now();
    if (wait <= 0) { this.refreshFind(cx, f.land); return; }
    f.waiting = true;
    cx.spawn(async (cx) => {
      await cx.sleep(wait);
      f.waiting = false;
      if (this.find === f && f.pending) this.refreshFind(cx, f.land);
    });
  }

  // The editor takes a new selection a moment later: draw the counter again then.
  pick(m, cx) {
    this.edit.state.set_selected_range({ start: m.start, end: m.end });
    this.find.anchor = m.start;
    this.find.stepped = { start: m.start, end: m.end };
    cx?.spawn(async (cx) => { await cx.sleep(50); cx.notify(); });
  }

  // Enter steps while a match is selected; true when it did. Right after typing, the match the query lands on
  // counts as selected, without reading back a selection the editor may not have taken yet.
  findEnter(cx, back) {
    const f = this.find, edit = this.edit;
    if (!f || !edit) return false;
    const landed = f.pending ? this.refreshFind(cx, f.land) : -1;
    if (landed >= 0) { this.stepFrom(f.matches[landed], cx, back); return true; }
    if (!f.re || current(f.matches, edit.state.selected_range()) < 0) return false;
    this.findStep(cx, back);
    return true;
  }

  findStep(cx, back = false) {
    const f = this.find, edit = this.edit;
    if (!f?.open || !edit) return;
    const landed = this.refreshFind(null, f.land);
    this.stepFrom(landed >= 0 ? f.matches[landed] : edit.state.selected_range(), cx, back);
  }

  // The editor draws its selection only while it has the keyboard: a step hands it over, the query stays in the field.
  stepFrom(from, cx, back) {
    const f = this.find, edit = this.edit, i = step(f.matches, from, back);
    if (i >= 0) { this.pick(f.matches[i], cx); edit.state.focus(); edit.focused = true; }
    cx.notify();
  }

  setFindFlag(name, cx) {
    this.find[name] = !this.find[name];
    this.refreshFind(cx, true);
  }

  // Replaces the selected match and goes to the next; with no match selected, goes to the next first.
  replaceOne(cx) {
    const f = this.find, edit = this.edit;
    if (!f || !edit) return;
    this.refreshFind(null, f.land);
    if (!f.re) return;
    const sel = edit.state.selected_range();
    if (current(f.matches, sel) < 0) return this.findStep(cx);
    edit.state.replace(replacement(edit.state.value(), f.re, sel.start, sel.end, f.by.value(), f.regex));
    const after = edit.state.selected_range().end;
    this.refreshFind(null, false);
    if (f.matches.length) this.pick(f.matches[nearest(f.matches, after)], cx);
    cx.notify();
  }

  // One edit for the whole text, so one Cmd+Z takes it back.
  replaceEvery(cx) {
    const f = this.find, edit = this.edit;
    if (f?.pending) this.refreshFind(null, false);
    if (!f?.re || !edit) return;
    const text = edit.state.value(), done = replaceAll(text, f.re, f.by.value(), f.regex);
    f.note = done.count ? `Replaced ${done.count}` : "Nothing to replace";
    if (done.count && done.text !== text) {
      const keep = Math.min(edit.state.selected_range().start, done.text.length);
      edit.state.set_selected_range({ start: 0, end: text.length });
      edit.state.replace(done.text);
      edit.state.set_selected_range({ start: keep, end: keep });
    }
    this.refreshFind(cx, false);
  }

  save(cx, overwrite = false) {
    const edit = this.edit;
    if (!edit || edit.saving) return;
    const text = edit.state.value();
    edit.saving = true; edit.writing = text; edit.error = null;
    snapshot(edit, this.space);
    let expected = edit.original;
    cx.spawn(async (cx) => {
      try {
        if (overwrite) expected = await readTextFile(edit.file);
        await writeTextFile(edit.file, text, expected);
        // Typing during the write isn't saved: the buffer stays dirty against what reached the disk.
        forgetMatchingHistory(edit.file, this.space, { text, base: edit.original });
        edit.original = text; edit.conflict = false; edit.gone = false;
        if (this.edit === edit) edit.dirty = edit.state.value() !== text;
        edit.note = edit.dirty ? "Saved; newer edits are not saved yet" : "Saved";
        if (this.edit === edit) this.runCheck(edit, cx);
      } catch (e) {
        // writeTextFile also rejects for other reasons (no permission, no space): only a changed file is a conflict.
        const disk = await readTextFile(edit.file).catch(() => undefined);
        if (disk !== undefined && disk !== expected) Object.assign(edit, { conflict: true, gone: disk === null, note: null });
        else edit.error = `Cannot save: ${e?.message ?? e}`;
      } finally {
        if (edit.closedSave) finishClosedSave(edit.file, edit.closedSave, edit.original);
        edit.saving = false;
        edit.writing = null;
        if (this.edit === edit) {
          snapshot(edit, this.space);
          this.publishEditing();
          cx.notify();
        }
      }
    });
  }

  // Follows the file on disk while there are no unsaved edits, so an agent's change shows up;
  // with unsaved edits, a change on disk raises the conflict bar at once instead of at the next save.
  follow(edit, cx) {
    cx.spawn(async (cx) => {
      const text = await readTextFile(edit.file).catch(() => undefined);
      if (text === undefined || this.edit !== edit || edit.saving) return;
      if (edit.dirty) {
        const conflict = text !== edit.original;
        if (conflict !== edit.conflict || (text === null) !== edit.gone) { Object.assign(edit, { conflict, gone: text === null, error: conflict ? null : edit.error }); cx.notify(); }
        return;
      }
      if (text === null || text === edit.original) return;
      const { start, end } = edit.state.selected_range();
      edit.original = text;
      edit.state.set_value(text);
      edit.state.set_selected_range({ start: Math.min(start, text.length), end: Math.min(end, text.length) });
      cx.notify();
    });
  }

  // A draft against the file as it was then: if the file changed since, the conflict bar comes up.
  // Unsaved edits in the editor aren't replaced but kept in turn, so a swap loses nothing.
  restoreDraft(cx, draft = this.edit?.draft) {
    const edit = this.edit;
    if (!edit || edit.saving || !take(edit.file, draft)) return;
    if (edit.dirty) keep(edit.file, { text: edit.state.value(), base: edit.original, at: Date.now() });
    const { start } = edit.state.selected_range();
    edit.original = draft.base;
    edit.state.set_value(draft.text);
    edit.state.set_selected_range({ start: Math.min(start, draft.text.length), end: Math.min(start, draft.text.length) });
    edit.dirty = draft.text !== draft.base;
    snapshot(edit, this.space);
    edit.draft = offered(edit.file).at(-1) ?? null;
    this.publishEditing();
    this.follow(edit, cx);
    cx.notify();
  }

  dropDraft(cx, draft = this.edit?.draft) {
    const edit = this.edit;
    if (!edit || edit.saving || !take(edit.file, draft)) return;
    edit.draft = offered(edit.file).at(-1) ?? null;
    cx.notify();
  }

  stopEdit(cx) {
    if (this.edit?.saving) return;
    if (this.edit) {
      forgetMatchingHistory(this.edit.file, this.space, { text: this.edit.state.value(), base: this.edit.original });
      clearSnapshot(this.edit, this.space);
    }
    this.edit?.state.release();
    this.edit = null;
    this.publishEditing();
    const target = this.target();
    if (target) this.load(target, cx);
    cx.notify();
  }

  close() {
    if (this.edit) closeDraft(this.edit, this.space);
    this.edit = null;
    this.publishEditing();
  }

  openIn(app, project) {
    const target = this.view;
    if (!target || target.on) return;
    openIn(app, project, `${target.root}/${target.path}`, this.lineFor());
  }

  // Longer edits go to micro, in a tab of its own. Not over unsaved edits here: micro would open
  // the file as it is on disk, and two buffers of one file would overwrite each other.
  openMicro(cx) {
    const target = this.view, tab = this.tab();
    if (!target || target.on || !tab) return;
    this.microNote = null;
    // Asked again right before the split: edits typed while the path resolves count too.
    const dirty = () => this.edit?.dirty ? DIRTY_FOR_MICRO : null;
    if (dirty()) { this.microNote = { text: DIRTY_FOR_MICRO, whileDirty: true }; cx.notify(); return; }
    const line = String(this.lineFor());
    cx.spawn(async (cx) => {
      const where = await microFor(`${target.root}/${target.path}`);
      const result = where ? await launch("micro", { space: this.space, from: tab, place: { cwd: target.home, on: null }, dir: where.dir, target: where.path,
        args: [line], name: `micro: ${where.path.split("/").pop()}`, sleep: (ms) => cx.sleep(ms), ready: dirty })
        : "The file isn't on disk";
      if (result === DIRTY_FOR_MICRO) this.microNote = { text: result, whileDirty: true };
      else if (result !== "focused" && result !== "opened" && result !== "starting") this.microNote = { text: result };
      cx.notify();
    });
  }

  // Back to the tab it was opened from, then away; with unsaved edits the button is off.
  closeTab() {
    const tab = this.tab(), from = tab ? openedFrom(tab) : null;
    if (!tab) return;
    if (from && spaces().some((s) => s.tabs.some((t) => t.id === from))) run("tab.select", { id: from });
    run("tab.close", { id: tab });
  }

  row(row, i, t, height, gutter) {
    if (row.kind === "hunk") return div().w_full().h(height).px(12).flex_none().truncate().bg(t.raised).text_color(t.dim).child(row.text);
    const number = (n) => div().w(gutter).flex_none().pr(8).text_right().text_color(t.dim).child(n === undefined ? "" : String(n));
    return h_flex().w_full().h(height).flex_none()
      .when(row.kind === "add", (e) => e.bg(t.ansi2 + "18")).when(row.kind === "del", (e) => e.bg(t.ansi1 + "18"))
      .when(this.selected === i, (e) => e.bg(t.selected))
      .child(number(row.old)).child(number(row.new))
      .child(div().w(16).flex_none().text_color(row.kind === "add" ? t.ansi2 : t.ansi1).child(row.sign ?? ""))
      .child(div().flex_1().min_w(0).truncate().child(row.text));
  }

  body(t, size) {
    const d = this.diff, height = rowHeight(size), cw = charWidth(size), gutter = Math.ceil(d.gutterChars * cw) + 12;
    const note = this.error || (this.loading && this.text === null ? "Loading..." : null);
    return div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
      .child(div().id("viewer-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(Math.max(300, d.longest * cw + 2 * gutter + 40)).h_full()
          .child(v_virtual_list("viewer-diff", d.rows.length, height, (i) => String(i), (range) => {
            const out = [];
            for (let i = range.start; i < range.end; i++) out.push(this.row(d.rows[i], i, t, height, gutter));
            return out;
          }).size_full().on_item_click((key, cx) => { this.selected = Number(key); cx.notify(); }))))
      .child(Scrollbar.vertical("viewer-diff").viewport_from_layout().absolute().inset_0())
      .when(Boolean(note), (e) => e.child(div().absolute().top(0).p(14).text_color(this.error ? t.ansi1 : t.dim).child(note)))
      .when(d.limited, (e) => e.child(div().absolute().bottom(0).right(0).px(10).py(4).bg(t.raised).text_size(11).text_color(t.dim).child("Showing the first 5,000 lines")));
  }

  // Right of the path: files of the list, history, tools, "open in", finishing (Save last), close; a thin line between groups.
  toolbar({ t, icon, button, toggle, target, isFile, files, index, ide, ideName, zedAt }) {
    const local = Boolean(target) && !target.on, edit = this.edit;
    const groups = [];
    if (files.length > 1 && index >= 0) groups.push([
      icon("viewer-prev", "back.svg", "Previous file", () => this.go(-1), index > 0),
      div().flex_none().text_size(11.5).text_color(t.dim).child(`${index + 1}/${files.length}`),
      icon("viewer-next", "next.svg", "Next file", () => this.go(1), index < files.length - 1)]);
    // Always there while editing, so the row doesn't shift under the cursor after the first jump.
    if ((local && edit) || this.back.length > 0 || this.ahead.length > 0) groups.push([
      icon("viewer-back", "nav-back.svg", "Back to where you were (Ctrl+-)", (_e, cx) => this.goBack(cx), this.back.length > 0),
      icon("viewer-ahead", "nav-forward.svg", "Forward again (Ctrl+Shift+-)", (_e, cx) => this.goAhead(cx), this.ahead.length > 0)]);
    if (local && edit) groups.push([
      button("viewer-find", "Find", "Find and replace in this file (Cmd+F, replace: Cmd+R)", (_e, cx) => this.openFind(cx), true, false, true),
      button("viewer-usages", "Usages", "Where the name under the cursor is declared and used; from a use, straight to its declaration (Cmd+click, Cmd+Option+B)", (_e, cx) => this.lookup(cx), true, false, true),
      toggle("viewer-wrap", "Wrap", wrapping() ? "Long lines wrap; click to scroll sideways instead" : "Long lines scroll sideways; click to wrap them", wrapping(), (_e, cx) => this.toggleWrap(cx), true)]);
    if (local) groups.push([
      div().flex_none().pr(2).text_size(11.5).text_color(t.dim).child("Open in"),
      ...(ide?.app ? [button("viewer-ide", ideName, `Open ${ide.project} in ${ideName}, at this line`, () => this.openIn(ide.app, ide.project), true, false, true)] : []),
      button("viewer-zed", "Zed", `Open ${zedAt} in Zed, at this line`, () => this.openIn("zed", zedAt), true, false, true),
      button("viewer-micro", "micro", "Open in micro in its own tab, at this line (quit with Ctrl+Q)", (_e, cx) => this.openMicro(cx), true, false, true)]);
    const finish = !local ? [] : !edit ? (isFile ? [] : [button("viewer-edit", "Edit", "Edit this file at the picked line", (_e, cx) => this.startEdit(cx))]) : [
      ...(!isFile || edit.dirty ? [button("viewer-done", !edit.dirty ? "Done" : isFile ? "Revert" : "Discard", edit.dirty ? "Drop unsaved edits" : "Back to the diff", (_e, cx) => this.stopEdit(cx))] : []),
      button("viewer-save", edit.saving ? "Saving..." : "Save", "Save (Cmd+S)", (_e, cx) => this.save(cx), edit.dirty, true)];
    const actions = groups.map((g, i) => h_flex().flex_none().gap(4).items_center()
      .when(i > 0, e => e.child(div().w(1).h(16).mx(2).flex_none().bg(t.border))).children(g));
    const close = icon("viewer-close", "close.svg", edit?.dirty ? "Save or drop the edits first" : "Close and go back", () => this.closeTab(), !edit?.dirty);
    return [
      h_flex().id("viewer-tools").flex_shrink_1().min_w(0).items_center().overflow_x_scroll().children(actions),
      ...finish, close,
    ];
  }

  render(cx) {
    if (!this.space) return div();
    this.noticeShown(cx);
    const latest = this.target(), t = theme(), size = settings().font_size;
    const same = latest && this.edit && latest.kind === "file" && this.view?.kind === "file" && latest.root === this.view.root && latest.path === this.view.path;
    if (latest && latest.at !== this.shown && same) {
      // The same file again (a link with a line): move the cursor and keep the edits.
      this.shown = latest.at; this.view = latest;
      if (latest.line) this.goLater(this.edit.state, latest.line, cx, latest.pick ?? null);
    } else if (latest && latest.at !== this.shown && !this.edit?.dirty && !this.edit?.saving) { if (this.edit) { this.edit.state.release(); this.edit = null; } this.load(latest, cx); }
    // Unsaved edits hold the pane on their file until they are saved or dropped.
    const waiting = Boolean(latest && latest.at !== this.shown && this.edit?.dirty);
    const target = this.view, isFile = target?.kind === "file";
    // Switched in another viewer: follow it, from a task (not during render).
    if (this.edit && this.edit.wrap !== wrapping()) {
      const edit = this.edit;
      edit.wrap = wrapping();
      cx.spawn(async () => { if (this.edit === edit) edit.state.set_soft_wrap(edit.wrap); });
    }
    // The tab is listed a moment after it opens.
    if (target && this.registered !== this.shown && this.tab()) this.publishShown(target);
    const files = target?.files ?? [], index = files.indexOf(target?.path);
    const parts = (target?.path ?? "").split("/"), name = parts.pop();
    const icon = (id, file, label, action, enabled = true) => h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(6)
      .text_color(enabled ? t.muted : t.dim).tooltip(label)
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action))
      .child(svg(`mods/workflow-git/${file}`).size(14));
    // Three weights: primary (solid), plain (with a background), quiet (no background, muted text).
    const button = (id, label, tip, action, enabled = true, primary = false, quiet = false) => {
      const main = primary && enabled;
      return div().id(id).h(26).px(quiet ? 8 : 10).flex().flex_none().items_center().rounded(6).text_size(12).tooltip(tip)
        .when(!quiet, (e) => e.bg(main ? t.solid : t.raised))
        .text_color(main ? t.solid_foreground : !enabled ? t.dim : quiet ? t.muted : t.foreground)
        .when(enabled, (e) => e.cursor_pointer().on_click(action).hover((s) => main ? s.bg(t.solid + "d9") : s.bg(t.hover).text_color(t.foreground)))
        .child(label);
    };
    const toggle = (id, label, tip, on, action, quiet = false) => div().id(id).h(26).px(8).flex().flex_none().items_center().rounded(6).text_size(12).cursor_pointer()
      .tooltip(tip).when(on || !quiet, (e) => e.bg(on ? t.accent + "44" : t.raised)).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(on ? t.accent + "66" : t.hover).text_color(t.foreground)).on_click(action).child(label);
    const field = (id, state) => h_flex().id(id).flex_1().min_w(72).max_w(260).h(28).px(8).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
      .child(Input.new(state).flex_1().h_full().text_size(12.5).text_color(t.foreground));
    const f = this.find, finding = Boolean(f?.open && this.edit);
    const counter = !finding ? "" : f.error ? `Bad pattern: ${f.error}` : !f.query.value() ? "" : !f.matches.length ? "No results" : (() => {
      const i = current(f.matches, this.edit.state.selected_range()), total = f.more ? `${LIMIT}+` : String(f.matches.length);
      return i >= 0 ? `${i + 1} of ${total}` : `${total} found`;
    })();
    const source = !target || isFile ? "" : target.kind === "commit" ? `${target.sha.slice(0, 8)}  ${target.subject ?? ""}`
      : target.kind === "stash" ? `stash ${target.sha.slice(0, 8)}  ${target.subject ?? ""}${(target.untrackedFiles ?? []).includes(target.path) ? "  (untracked file)" : ""}` : "Uncommitted";
    const ide = this.ide, ideName = IDES[ide?.app] ?? ide?.app, zedAt = ide?.project ?? target?.root;
    const choices = this.edit ? offered(this.edit.file) : [];
    const draft = choices.at(-1);
    if (this.edit) this.edit.draft = draft;
    return v_flex().id("viewer").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((ev, cx) => this.key(ev, cx))
      .on_mouse_down("back", (_e, cx) => this.goBack(cx)).on_mouse_down("forward", (_e, cx) => this.goAhead(cx))
      .child(h_flex().flex_none().h(38).pl(12).pr(6).gap(10).items_center().border_b(1).border_color(t.border)
        .child(h_flex().flex_shrink_1().min_w(0).max_w("36%")
          .child(div().min_w(0).truncate().text_color(t.dim).child(parts.length ? parts.join("/") + "/" : ""))
          .child(div().min_w(0).max_w(520).truncate().font_semibold().tooltip(target?.path ?? "").child(name ?? "")))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(source))
        .child(h_flex().flex_shrink_1().min_w(0).gap(4).items_center().children(this.toolbar({ t, icon, button, toggle, target, isFile, files, index, ide, ideName, zedAt }))))
      .when(waiting, (e) => e.child(h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.blocked + "22").text_size(12)
        .child(div().flex_1().min_w(0).truncate().child(`Unsaved edits here. Save or drop them to open ${latest.path}.`))
        .child(button("viewer-wait-save", "Save", "Save, then open the next file", (_e, cx) => this.save(cx), true, true))
        .child(button("viewer-wait-drop", "Discard", "Drop the edits and open the next file", (_e, cx) => this.stopEdit(cx)))))
      .when(Boolean(draft), (e) => e.child(h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.accent + "22").text_size(12)
        .child(div().flex_1().min_w(0).child(`Unsaved edits to this file were kept (${stamp(draft.at)})${choices.length > 1 ? `; ${choices.length - 1} more kept` : ""}.`))
        .child(button("viewer-draft-restore", "Restore", "Put the kept edits in the editor; a change on disk since then shows as a conflict", (_e, cx) => this.restoreDraft(cx, draft), !this.edit.saving, true))
        .child(button("viewer-draft-drop", "Discard", "Forget the kept edits", (_e, cx) => this.dropDraft(cx, draft), !this.edit.saving))))
      .when(Boolean(this.edit?.conflict), (e) => e.child(h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.blocked + "22").text_size(12)
        .child(div().flex_1().child(this.edit.gone ? "The file was deleted on disk." : "The file changed on disk after you opened it (an agent?)."))
        .child(button("viewer-overwrite", this.edit.gone ? "Save again" : "Overwrite", this.edit.gone ? "Write my version as a new file" : "Save my version over it", (_e, cx) => this.save(cx, true)))
        .child(button("viewer-reload", this.edit.gone ? "Drop edits" : "Take theirs", "Drop my edits and show the file on disk", (_e, cx) => this.stopEdit(cx)))))
      .when(Boolean(this.microNote) && (!this.microNote.whileDirty || Boolean(this.edit?.dirty)), (e) => e.child(h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.blocked + "22").text_size(12)
        .child(div().flex_1().min_w(0).child(this.microNote.text))
        .child(button("viewer-micro-close", "OK", "Hide", (_e, cx) => { this.microNote = null; cx.notify(); }))))
      .when(Boolean(this.edit?.error), (e) => e.child(div().flex_none().px(12).py(4).text_size(11.5).text_color(t.ansi1).child(this.edit.error)))
      .when(Boolean(this.edit?.note), (e) => e.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.ansi2).child(this.edit.note)))
      .when(Boolean(this.edit?.check), (e) => e.child(h_flex().id("viewer-check").flex_none().px(12).py(5).gap(8).items_center().bg(t.blocked + "22").text_size(12)
        .cursor_pointer().tooltip("Go to the line").on_click((_e, cx) => this.goToLine(this.edit.check.line, cx))
        .child(div().flex_none().font_medium().child(`Syntax error, line ${this.edit.check.line}`))
        .child(div().flex_1().min_w(0).truncate().child(this.edit.check.message))
        .when(this.edit.dirty, (e) => e.child(div().flex_none().text_color(t.dim).child("in the saved file")))))
      .when(finding, (e) => e.child(v_flex().flex_none().px(12).py(6).gap(6).border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center()
          .child(field("viewer-find-query", f.query))
          .child(toggle("viewer-find-case", "Aa", "Match case", f.caseSensitive, (_e, cx) => this.setFindFlag("caseSensitive", cx)))
          .child(toggle("viewer-find-word", "Word", "Whole word", f.wholeWord, (_e, cx) => this.setFindFlag("wholeWord", cx)))
          .child(toggle("viewer-find-regex", ".*", "Regular expression; $1 in the replacement is its first group", f.regex, (_e, cx) => this.setFindFlag("regex", cx)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(f.error ? t.ansi1 : t.dim).child(counter))
          .child(button("viewer-find-prev", "Prev", "Previous match (Shift+Enter or Cmd+Shift+G)", (_e, cx) => this.findStep(cx, true), f.matches.length > 0))
          .child(button("viewer-find-next", "Next", "Next match (Enter or Cmd+G)", (_e, cx) => this.findStep(cx), f.matches.length > 0))
          .child(toggle("viewer-find-replace", "Replace", "Replace (Cmd+R)", f.replace, (_e, cx) => { f.replace = !f.replace; if (f.replace) f.by.focus(); cx.notify(); }))
          .child(icon("viewer-find-close", "close.svg", "Close (Esc)", (_e, cx) => this.closeFind(cx))))
        .when(f.replace, (e) => e.child(h_flex().gap(6).items_center()
          .child(field("viewer-find-by", f.by))
          .child(button("viewer-replace-one", "Replace", "Replace this match and go to the next", (_e, cx) => this.replaceOne(cx), f.matches.length > 0))
          .child(button("viewer-replace-all", "Replace all", "Replace every match; one Cmd+Z takes it back", (_e, cx) => this.replaceEvery(cx), f.matches.length > 0))
          .child(div().text_size(12).text_color(t.dim).child(f.note ?? ""))))))
      .child(this.edit
        ? div().flex_1().min_h(0).on_window_mouse_up("left", (ev, cx) => this.clickedText(ev, cx)).child(Editor.new(this.edit.state).font_family(settings().font_family ?? "JetBrains Mono").text_size(size).size_full())
        : target ? this.body(t, size) : div().p(16).text_color(t.dim).child("Pick a file in the Git or Files panel"))
      .when(Boolean(this.places), (e) => e.child(this.placesPanel(t)));
  }
}
