// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// A lazy file browser for the focused pane's folder; a local file opens in the space's Editor tab (workflow-editor).
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, shared, setShared, run, notify, checking, nextCommand } from "herdr";
import { popupMenu } from "./menu.js";
import * as alias from "./alias.js";
import * as act from "./actions.js";
import { editorTab, editorPlace, openInEditor, openInDiff } from "./editor-tab.js";
import { fileIcon, folderIcon } from "./icons.js";
import * as clipboard from "./clipboard.js";
import * as opening from "./open-with.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  // A viewer, Editor, lazygit or micro tab keeps the tree where it was opened from.
  const place = f?.tab ? editorPlace(f.tab) ?? (shared("workflowGit.tabs") ?? {})[f.tab]?.place : null;
  if (place) return { cwd: place.cwd, on: place.on ?? null, space: space?.id };
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
// The workflow-git mod owns the viewer tab; mods can't import each other, so its keys and opening (tabs.js) are repeated here.
const viewerKey = (space) => `workflowGit.viewer.${space}`;
// The Git tab is a workflow-git tab with one pane too: it says what it is in the tab records, or by its name "Git".
function viewerTab(space) {
  const s = spaces().find(x => x.id === space);
  if (!s) return null;
  const ours = new Set(panes().filter(p => p.mod === "workflow-git").map(p => p.tab)), opened = shared("workflowGit.tabs") ?? {};
  const git = (t) => opened[t.id]?.kind === "git" || (opened[t.id]?.kind !== "viewer" && t.name === "Git");
  return s.tabs.find(t => t.panes === 1 && ours.has(t.id) && !git(t))?.id ?? null;
}
function showInViewer(space, from, request) {
  setShared(viewerKey(space), { ...request, from, at: Date.now() });
  const tab = viewerTab(space);
  if (tab) { if (tab !== from) run("tab.select", { id: tab }); return; }
  const opening = `workflowGit.viewerOpening.${space}`;
  if (Date.now() - (shared(opening) ?? 0) < 3000) return;
  setShared(opening, Date.now());
  run("tab.new", { space, mod: "workflow-git", props: { viewer: true, space }, name: request.path.split("/").pop(), focus: true });
}
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const stop = (_e, cx) => cx.stop_propagation();
// The tree's folder name; made up while names are hidden (workflow-privacy).
function shownRoot(root) {
  const name = root?.split(/[\\/]/).pop() ?? "";
  return shared("names.hidden") === true ? alias.project(name) : name;
}
const listed = (paths) => paths.length > 3 ? `${paths.slice(0, 3).join(", ")} and ${paths.length - 3} more` : paths.join(", ");
const refusal = (refused) => `Nothing moved. ${refused.slice(0, 3).map((r) => `${r.path}: ${r.why}`).join("; ")}${refused.length > 3 ? `; and ${refused.length - 3} more` : ""}`;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  // The folder is gone (deleted or renamed outside): the listing ends with a failed test -d and says nothing.
  if (r.code !== 0 && !r.stderr.trim()) return null;
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.sel = new Set(); this.anchor = null; this.visible = [];
    this.handle = cx.focus_handle();
    this.tree = ScrollHandle.new();
    this.field = InputState.new({ placeholder: "name, or folder/name" });
    this.field.on("submit", (_e, cx) => this.submitName(cx));
    this.field.on("blur", (_e, cx) => { if (this.edit && !this.edit.busy) { this.edit = null; cx.notify(); } });
    this.field.on("change", (_e, cx) => { if (this.edit?.why) { this.edit.why = null; cx.notify(); } });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
    // keys.json, "mod:workflow-files": "cmd-c": "workflow-files.copy", "cmd-alt-c": "workflow-files.copy-path"
    if (!checking()) cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand().catch(() => null);
        if (command === null) return;
        this.command(command, cx);
      }
    });
  }

  // Only the tree that has the keyboard acts, as in the author's; the name field binds Cmd+C itself.
  command(command, cx) {
    if (!this.handle.is_focused() || this.edit || this.confirm) return;
    const paths = this.picked();
    if (!paths.length) return;
    if (command === "copy") this.copyFiles(paths, cx);
    else if (command === "copy-path") this.copyPaths(paths, cx);
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    if (entries === null) {
      if (!path) throw new Error("This folder is gone");
      this.forget(path);
      return;
    }
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.sel = new Set(); this.anchor = null; this.menu = null; this.edit = null; this.confirm = null; this.note = null;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          if (path === "" || this.folders.has(path)) await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  // An open folder and the open ones inside it, closed.
  forget(path) {
    for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
      this.folders.delete(folder);
      this.entries.delete(folder);
    }
    for (const p of [...this.sel]) if (p.startsWith(path + "/")) this.sel.delete(p);
  }

  toggle(path, cx) {
    if (this.folders.has(path)) this.forget(path);
    else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // In the Editor tab: a single click shows it in the tab used again for the next one, a double click keeps it.
  // A double click goes where the file's opening rule says; a single click stays a quick look in the Editor.
  open(path, temporary = false, choice = null) {
    const f = focused(), { cwd, on } = location();
    if (!f?.space) return;
    const abs = under(this.root, path);
    const builtin = (keep = temporary) => openInEditor(f.space, { from: f.tab, place: { cwd, on }, file: { path: abs, on: null, temporary: keep } });
    if (temporary && !choice) return builtin();
    opening.openFile({ path: abs, on: null, root: this.root }, () => builtin(false), choice);
  }

  // The viewer as before: a diff of the file, go to definition, the syntax check, Open in.
  openViewer(path) {
    const f = focused();
    if (!f?.space) return;
    showInViewer(f.space, f.tab, { kind: "file", root: this.root, on: null, home: location().cwd, path, files: [path] });
  }

  // The commits that changed the file, in the Diff tab of the space.
  history(path, cx) {
    const f = focused(), { cwd, on } = location();
    if (!f?.space) return;
    cx.spawn(async (cx) => {
      const ask = await act.historyAsk(act.full(this.root, path), this.on ?? null);
      if (ask) openInDiff(f.space, { from: f.tab, place: { cwd, on }, request: ask });
      else { this.note = "Not in a Git repository: it has no history"; cx.notify(); }
    });
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // The file the Editor tab shows, else the viewer's.
  opened() {
    const space = focused()?.space, tab = space ? editorTab(space) : null, edited = tab ? shared("workflow-editor.shown")?.[tab] : null;
    if (edited?.path && !edited.on) return edited.path;
    const shown = space ? shared(viewerKey(space)) : null;
    return shown?.kind === "file" ? `${shown.root}/${shown.path}` : null;
  }

  // The editor's Reveal in Files: the file's folders open and its row picked, when it is under this tree.
  revealed(cx) {
    const ask = shared("workflow-files.reveal");
    if (!ask?.path || ask.at === this.revealAt || Date.now() - ask.at > 10000) return;
    this.revealAt = ask.at;
    const context = this.context, root = this.root;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      if (shared("workflow-files.reveal")?.at === ask.at) setShared("workflow-files.reveal", null);
      const base = root?.endsWith("/") ? root : `${root}/`, rel = !ask.on && !this.on && root && ask.path.startsWith(base) ? ask.path.slice(base.length) : null;
      if (!rel || !this.current(context)) { this.note = `Not in this tree: ${ask.path}`; return cx.notify(); }
      const parts = rel.split("/");
      try {
        for (let i = 1; i < parts.length; i++) {
          const folder = parts.slice(0, i).join("/");
          this.folders.add(folder);
          if (!this.entries.has(folder)) await this.loadFolder(folder, context);
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      if (!this.current(context)) return;
      this.show(null);
      this.sel = new Set([rel]); this.anchor = rel; this.revealTo = rel;
      cx.notify();
    });
  }

  // ---- Actions: this computer's macOS only, where the Trash and Finder are.

  actions() { return !this.on && Boolean(this.root) && window()?.platform === "macos"; }
  reload(cx) { if (!this.context) return; this.context.catchUp = true; this.refreshIfDue(cx); }
  picked() { return this.visible.filter((p) => this.sel.has(p)); }
  shownDir(path) { return this.entries.get(act.parentOf(path))?.find((e) => e.name === act.baseName(path))?.dir; }

  click(path, entry, e, cx) {
    cx.stop_propagation();
    if (this.confirm) return;
    const mods = e?.modifiers ?? {};
    if (this.actions()) {
      ({ sel: this.sel, anchor: this.anchor } = act.pick({ sel: this.sel, anchor: this.anchor }, path, mods, this.visible));
      if (mods.platform || mods.shift) return cx.notify();
    }
    if (entry.dir) this.toggle(path, cx);
    else if (this.on) this.show(path, cx);
    else this.open(path, e?.click_count !== 2);
    cx.notify();
  }

  key(ev, cx) {
    if (ev.key !== "escape") return;
    if (this.edit) { this.edit = null; this.handle.focus(); }
    else if (this.menu) this.menu = null;
    else if (this.confirm) this.confirm = null;
    else if (this.sel.size) { this.sel = new Set(); this.anchor = null; }
    else return;
    cx.notify();
    cx.stop_propagation();
  }

  // A right press on a row says what it's on; the same press reaches the panel after the row and says where the menu opens.
  menuAt(ev, cx) {
    const press = this.press;
    this.press = null;
    if (!press || !this.actions() || this.confirm || !ev.local_position) return;
    const z = settings().zoom || 1;
    if (press.empty) { this.sel = new Set(); this.anchor = null; }
    else if (!this.sel.has(press.path)) { this.sel = new Set([press.path]); this.anchor = press.path; }
    this.openMenu({ x: ev.local_position.x / z, y: ev.local_position.y / z }, press, cx);
  }

  openMenu(at, target, cx) {
    this.edit = null; this.note = null;
    this.menu = { at, target };
    if (this.warmed !== true) { this.warmed = true; cx.spawn(async (cx) => { await opening.warm(); cx.notify(); }); }
    this.handle.focus();
    if (!target.empty) cx.spawn(async (cx) => {
      const abs = act.full(this.root, target.path);
      const { real, viewer } = await act.realView([abs]).catch(() => ({ real: [abs], viewer: act.viewerFiles() }));
      if (this.menu?.target !== target) return;
      this.menu.unsaved = act.unsavedIn(abs, viewer, real[0]);
      cx.notify();
    });
    if (this.trashOk === undefined) {
      this.trashOk = null;
      cx.spawn(async (cx) => { this.trashOk = await act.trashReady(); cx.notify(); });
    }
    cx.notify();
  }

  // The menu turns into the apps a file can open in this once; its rule's app is marked.
  openWith(target, at, cx) {
    this.menu = { at, target, with: null };
    cx.spawn(async (cx) => {
      const rows = await opening.choices().catch(() => []);
      if (this.menu?.target !== target) return;
      const rule = opening.pick(opening.read(), act.full(this.root, target.path), null);
      this.menu.with = rows.map((r) => ({ ...r, rule: rule?.target === r.target ? rule.pattern : null }));
      cx.notify();
    });
  }

  menuItems() {
    const { target, at } = this.menu, root = this.root;
    if ("with" in this.menu) {
      const w = opening.words();
      if (!this.menu.with) return [{ id: "with-wait", label: w.looking, why: w.looking }];
      return this.menu.with.map((r) => ({ id: `with-${r.target}`, label: r.rule ? `${r.label}  ${w.rule(r.rule)}` : r.label,
        run: () => this.open(target.path, false, r.target) }));
    }
    const add = (folder, why) => [
      { id: "new-file", label: "New file", why, run: (cx) => this.startNew(folder, false, cx) },
      { id: "new-folder", label: "New folder", why, run: (cx) => this.startNew(folder, true, cx) },
    ];
    if (target.plus) return add("", null);
    const all = this.picked(), many = !target.empty && all.length > 1 && this.sel.has(target.path);
    const paths = many ? all : [target.path], n = paths.length;
    const one = many ? "Only for one row: pick one" : null;
    const items = add(target.empty ? "" : target.dir ? target.path : act.parentOf(target.path), one);
    if (!target.empty) {
      // Only the viewer's unsaved text holds a rename: the editor's moves along (workflow-editor.moved).
      const unsaved = !many && ("unsaved" in this.menu ? this.menu.unsaved : act.unsavedIn(act.full(root, target.path), act.viewerFiles()));
      items.push({ id: "rename", label: "Rename", why: one ?? (unsaved ? act.unsavedWhy(unsaved, []) : null), run: (cx) => this.startRename(target, cx) });
    }
    items.push({ sep: true });
    if (!target.empty) items.push({ id: "trash", label: many ? `Move ${n} items to Trash` : "Move to Trash", danger: true,
      why: this.busy ? "Moving to the Trash: wait for it" : this.trashOk === false ? `No ${act.TRASH} on this Mac: it comes with macOS 15` : null,
      run: (cx) => this.askTrash(paths, cx) });
    if (!target.empty) items.push({ id: "clip", label: many ? `Copy ${n} items` : "Copy", run: (cx) => this.copyFiles(paths, cx) });
    items.push({ id: "copy", label: many ? `Copy ${n} paths` : "Copy path", run: (cx) => this.copyPaths(paths, cx) });
    if (!target.empty && !target.dir) items.push({ id: "history", label: "History", why: one, run: (cx) => this.history(target.path, cx) });
    if (!target.empty && !target.dir) items.push({ id: "with", label: opening.words().openWith, why: one, run: (cx) => this.openWith(target, at, cx) });
    if (!target.empty && !target.dir) items.push({ id: "viewer", label: "Open in viewer", why: one, run: () => this.openViewer(target.path) });
    items.push({ id: "reveal", label: "Reveal in Finder", why: one, run: (cx) => this.reveal(paths[0], cx) });
    return items;
  }

  // The files themselves, as Finder copies them: Cmd+V in Finder or a chat pastes the files.
  copyFiles(paths, cx) {
    if (!this.actions()) { this.note = "Only files on this computer go on its clipboard"; return cx.notify(); }
    const abs = paths.map((p) => act.full(this.root, p)), what = paths.length === 1 ? `"${act.baseName(paths[0])}"` : `${paths.length} items`;
    cx.spawn(async () => {
      const r = await clipboard.copyFiles(abs);
      if (r.error) notify({ title: `Couldn't copy ${what} to the clipboard`, body: r.error, level: "error" });
      else notify({ title: `Copied ${what}`, body: `Paste ${paths.length === 1 ? "it" : "them"} in Finder, a chat or an upload window` });
    });
  }

  copyPaths(paths, cx) { cx.write_to_clipboard(paths.map((p) => act.full(this.root, p)).join("\n")); }

  reveal(path, cx) {
    const abs = act.full(this.root, path);
    cx.spawn(async (cx) => {
      const r = await exec("open", ["-R", abs]).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code !== 0) { this.note = r.stderr.trim() || "Finder didn't show it"; cx.notify(); }
    });
  }

  startNew(folder, dir, cx) {
    this.note = null; this.menu = null;
    if (folder && !this.folders.has(folder)) this.toggle(folder, cx);
    this.edit = { kind: "new", folder, dir, why: null, busy: false };
    this.field.set_value("");
    this.field.focus();
    cx.notify();
  }

  startRename(target, cx) {
    this.note = null; this.menu = null;
    const name = act.baseName(target.path), dot = name.lastIndexOf(".");
    this.edit = { kind: "rename", path: target.path, dir: target.dir, why: null, busy: false };
    this.field.set_value(name);
    this.field.focus();
    this.field.set_selected_range({ start: 0, end: !target.dir && dot > 0 ? dot : name.length });
    cx.notify();
  }

  submitName(cx) {
    const e = this.edit;
    if (!e || e.busy) return;
    const name = this.field.value(), why = act.nameWhy(name, { folders: e.kind === "new" });
    if (why) { e.why = why; return cx.notify(); }
    const context = this.context, root = this.root;
    e.busy = true; e.why = null; this.note = null;
    cx.spawn(async (cx) => {
      let r;
      try {
        if (e.kind === "new") {
          r = await act.create(root, e.folder, name, e.dir);
          if (r.done) r.done = act.newPlan("", await act.diskPath(root, r.done.path));
        } else {
          const abs = act.full(root, e.path), { real: [real], viewer } = await act.realView([abs]);
          const open = act.unsavedIn(abs, viewer, real);
          r = open ? { why: act.unsavedWhy(open, []) }
            : act.insideGit(real) ? { why: "Git keeps its own data in .git: nothing here touches it" }
            : { ...(await act.rename(root, e.path, name, e.dir)), real };
        }
      } catch (err) { r = { why: String(err?.message ?? err) }; }
      e.busy = false;
      const here = this.current(context);
      if (r.why) {
        if (this.edit === e && here) { e.why = r.why; this.field.focus(); }
        else if (here) this.note = r.why;
        return cx.notify();
      }
      if (this.edit === e) { this.edit = null; this.handle.focus(); }
      if (here) {
        if (e.kind === "new") this.created(r.done, e.dir);
        else this.renamed(r.done, root, r.real);
        this.reload(cx);
      }
      cx.notify();
    });
    cx.notify();
  }

  created(plan, dir) {
    for (const f of plan.open) this.folders.add(f);
    if (dir) this.folders.add(plan.path);
    this.sel = new Set([plan.path]); this.anchor = plan.path;
    if (!dir) this.open(plan.path);
  }

  // Open folders, the pick and any viewer showing it follow the new name.
  renamed(plan, root, real = null) {
    if (plan.same) return;
    const move = (p) => (p === plan.from ? plan.to : p.startsWith(plan.from + "/") ? plan.to + p.slice(plan.from.length) : p);
    const open = [...this.folders].filter((f) => move(f) !== f);
    this.forget(plan.from);
    for (const f of open) this.folders.add(move(f));
    this.sel = new Set([...this.sel].map(move));
    if (this.anchor != null) this.anchor = move(this.anchor);
    const from = act.full(root, plan.from), to = act.full(root, plan.to);
    const realTo = real ? `${act.parentOf(real) || ""}/${act.baseName(plan.to)}` : null;
    for (const s of spaces()) {
      const shown = shared(viewerKey(s.id));
      const next = act.followRename(shown, from, to) ?? (real ? act.followRename(shown, real, realTo) : null);
      if (next) setShared(viewerKey(s.id), { ...next, at: Date.now() });
    }
    // The editor's open files and drafts move with it (workflow-editor.moved), under the name Files opened them by.
    setShared("workflow-editor.moved", { from, to, on: null, at: Date.now() });
  }

  async trashCheck(root, paths, shown) {
    const abs = paths.map((p) => act.full(root, p));
    const [facts, { real, unsaved, editor }] = await Promise.all([act.look(abs), act.realView(abs)]);
    const plan = act.trashPlan(root, paths, { facts: new Map(paths.map((p, i) => [p, facts[i]])), shown, unsaved, editor, real: new Map(paths.map((p, i) => [p, real[i]])) });
    plan.links = plan.paths.filter((p) => facts[paths.indexOf(p)]?.link);
    return plan;
  }

  askTrash(paths, cx) {
    this.menu = null; this.note = null;
    if (this.busy) return;
    const context = this.context, root = this.root, shown = new Map(paths.map((p) => [p, this.shownDir(p)]));
    cx.spawn(async (cx) => {
      try {
        if (!(await act.trashReady())) { this.trashOk = false; this.note = `No ${act.TRASH} on this Mac: it comes with macOS 15. Nothing moved.`; return; }
        const plan = await this.trashCheck(root, paths, shown);
        if (!this.current(context)) return;
        if (plan.refused.length) { this.note = refusal(plan.refused); return; }
        const dirs = plan.paths.filter((p) => shown.get(p) && !plan.links.includes(p));
        const inside = dirs.length ? await act.countInside(dirs.map((p) => act.full(root, p))) : 0;
        if (!this.current(context)) return;
        this.confirm = { root, paths: plan.paths, shown, links: plan.links, dirs: dirs.length, inside };
        this.menu = null;
        this.handle.focus();
      } catch (e) { if (this.current(context)) this.note = String(e?.message ?? e); }
      finally { cx.notify(); }
    });
  }

  doTrash(cx) {
    const c = this.confirm;
    if (!c || this.busy) return;
    this.confirm = null; this.busy = true; this.note = null;
    const context = this.context;
    cx.spawn(async (cx) => {
      try {
        const plan = await this.trashCheck(c.root, c.paths, c.shown);
        if (plan.refused.length) { this.note = refusal(plan.refused); return; }
        const r = await act.toTrash(c.root, plan.paths);
        if (this.current(context)) for (const p of r.gone) { this.sel.delete(p); this.forget(p); }
        if (r.error) this.note = [r.gone.length ? `In the Trash: ${listed(r.gone)}.` : "Nothing moved.", r.left.length && r.gone.length ? `Still here: ${listed(r.left)}.` : "", r.error].filter(Boolean).join(" ");
      } catch (e) { this.note = String(e?.message ?? e); }
      finally {
        this.busy = false;
        if (this.current(context)) this.reload(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  // ---- Drawing

  nameRow(t, depth, dir, name, look) {
    const e = this.edit;
    return v_flex().id("files-name").flex_none().pl(8 + depth * 18).pr(8).py(2).gap(2)
      .child(h_flex().h(28).gap(7).items_center()
        .child(div().w(12).flex_none())
        .child(image(dir ? folderIcon(name, look.parent, false, look.dark) : fileIcon(name, look.parent, look.dark)).size(16).flex_none())
        .child(div().id("files-name-field").flex_1().min_w(0).h(24).px(6).flex().items_center().rounded(5).border_1()
          .border_color(e.why ? t.ansi1 : t.accent).bg(t.background).on_mouse_down("left", stop).on_mouse_down("right", stop)
          .child(Input.new(this.field).w_full().h_full().text_size(13))))
      .when(Boolean(e.why) || e.busy, (el) => el.child(div().pl(19).text_size(11.5).text_color(e.busy ? t.dim : t.ansi1).child(e.busy ? "Working..." : e.why)));
  }

  button(t, id, label, action, danger = false) {
    return div().id(id).h(28).px(12).flex().flex_none().items_center().rounded(6).text_size(12.5).cursor_pointer()
      .bg(danger ? t.ansi1 : t.raised).text_color(danger ? t.background : t.foreground).border_1().border_color(danger ? t.ansi1 : t.border)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(label);
  }

  confirmView(t) {
    const c = this.confirm, n = c.paths.length, one = n === 1 ? c.paths[0] : null;
    const lines = [];
    if (c.links.length) lines.push(c.links.length === n ? (n === 1 ? "It's a link: only the link goes, what it points to stays." : "They are links: only the links go.")
      : c.links.length === 1 ? "1 of them is a link: only the link goes." : `${c.links.length} of them are links: only the links go.`);
    if (c.dirs) lines.push(c.inside ? `Inside ${c.dirs === 1 && n === 1 ? "the folder" : "the folders"}: ${act.countText(c.inside)} item${c.inside === 1 ? "" : "s"}.` : `${c.dirs === 1 ? "The folder is" : "The folders are"} empty.`);
    lines.push(n === 1 ? "It stays in the Trash until the Trash is emptied." : "They stay in the Trash until the Trash is emptied.");
    return div().id("files-confirm-layer").absolute().inset_0().flex().justify_center().items_start().pt(48).px(8).bg(t.background + "cc")
      .on_mouse_down("left", stop).on_mouse_down("right", stop)
      .child(v_flex().id("files-confirm").w_full().max_w(420).p(12).gap(8).rounded(10).border_1().border_color(t.ansi1).bg(t.raised).text_size(12.5)
        .child(div().font_semibold().text_color(t.ansi1).child(one ? `Move ${act.baseName(one)} to the Trash?` : `Move ${n} items to the Trash?`))
        .when(!one || one.includes("/"), (el) => el.child(v_flex().gap(2).text_size(11.5).text_color(t.muted)
          .children(c.paths.slice(0, 10).map((p) => div().truncate().child(p)))
          .when(n > 10, (el) => el.child(div().text_color(t.dim).child(`and ${n - 10} more`)))))
        .children(lines.map((l) => div().text_color(t.dim).child(l)))
        .child(h_flex().gap(8).justify_end().pt(4)
          .child(this.button(t, "files-confirm-cancel", "Cancel", (cx) => { this.confirm = null; cx.notify(); }))
          .child(this.button(t, "files-confirm-ok", "Move to Trash", (cx) => this.doTrash(cx), true))));
  }

  rows(prefix, depth, out, t, opened, dark) {
    if (out.length >= TOTAL || depth > 40) return out;
    const look = { dark, parent: (prefix || this.root || "").split(/[\\/]/).pop() };
    if (this.edit?.kind === "new" && this.edit.folder === prefix) out.push(this.nameRow(t, depth, this.edit.dir, "", look));
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      this.visible.push(path);
      if (path === this.revealTo) this.revealRow = out.length;
      if (this.edit?.kind === "rename" && this.edit.path === path) out.push(this.nameRow(t, depth, entry.dir, entry.name, look));
      else out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .when(under(this.root, path) === opened, el => el.bg(t.selected))
        .when(this.sel.has(path), el => el.bg(t.selection))
        .on_click((e, cx) => this.click(path, entry, e, cx))
        .on_mouse_down("right", () => { this.press = { path, dir: entry.dir }; })
        .child(entry.dir ? svg(`mods/workflow-files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(image(entry.dir ? folderIcon(entry.name, look.parent, open, dark) : fileIcon(entry.name, look.parent, dark)).size(16).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, opened, dark);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    this.revealed(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true, head = bare ? 32 : 38, actions = this.actions();
    this.visible = [];
    this.revealRow = null;
    const rows = this.file ? [] : this.rows("", 0, [], t, this.opened(), settings().dark !== false);
    if (this.revealTo && this.revealRow !== null) { this.tree.scroll_to_item(this.revealRow); this.revealTo = null; }
    return v_flex().id("files").size_full().min_h(0).relative().overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle).on_key_down((ev, cx) => this.key(ev, cx))
      .on_size_change((s) => { const z = settings().zoom || 1; this.size = { width: s.width / z, height: s.height / z }; })
      .on_mouse_down("right", (ev, cx) => this.menuAt(ev, cx))
      .child(h_flex().min_h(head).flex_none().px(14).gap(8).items_center().flex_wrap()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).flex_none().cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("<-")))
        .child((bare ? div().font_medium().text_size(13) : div().font_semibold().text_size(14)).flex_none().child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? shownRoot(this.root)))
        .when(actions && !this.file, el => el.child(div().id("files-new").size(20).flex_none().flex().items_center().justify_center().rounded(5)
          .cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("New file or folder at the top of this tree")
          .on_click((_e, cx) => this.openMenu({ x: (this.size?.width ?? 240) - 4, y: head }, { path: "", dir: true, empty: true, plus: true }, cx)).child("+"))))
      .when(Boolean(this.note) || Boolean(this.busy), el => el.child(div().id("files-note").flex_none().px(14).py(6).text_size(11.5)
        .text_color(this.busy ? t.dim : t.ansi1).child(this.busy ? "Moving to the Trash..." : this.note)))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.tree).p(6).children(rows)
        .when(actions, el => el.on_click((_e, cx) => { if (this.sel.size && !this.confirm) { this.sel = new Set(); this.anchor = null; cx.notify(); } })
          .on_mouse_down("right", () => { this.press ??= { path: "", dir: true, empty: true }; }))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")))
      .when(Boolean(this.menu) && !this.confirm, el => el.child(popupMenu(t, { id: "files-menu", at: this.menu.at, size: this.size, items: this.menuItems(), width: 220,
        title: this.menuTitle(), close: () => { this.menu = null; } })))
      .when(Boolean(this.confirm), el => el.child(this.confirmView(t)));
  }

  menuTitle() {
    const { target } = this.menu;
    if (target.plus) return null;
    if ("with" in this.menu) return opening.words().openNameWith(act.baseName(target.path));
    if (target.empty) return shownRoot(this.root) || this.root;
    const n = this.picked().length;
    return n > 1 && this.sel.has(target.path) ? `${n} selected` : act.baseName(target.path);
  }
}
