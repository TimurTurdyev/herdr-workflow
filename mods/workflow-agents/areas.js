// Team areas: named sets of team rules and the folders each set applies to. Read and written whole
// through chain (team areas / team save-areas); the draft lives in shared until it is saved or dropped.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { home, shared, setShared, pickFolder } from "herdr";
import { hiding } from "./names.js";
import * as alias from "./alias.js";
import * as cli from "./chain-cli.js";
import { tr } from "./i18n.js";
import { select, NARROW } from "./team.js";

const DRAFT = "chain.areasDraft";
const DAY = 86_400_000;
const ID = /^s[a-z0-9]{6,32}$/;
const NAME_MAX = 60;
const CHANGED = /^настройки изменились/i;

const trim = path => String(path ?? "").replace(/\/+$/, "") || "/";
const canon = v => JSON.stringify(v ?? null);
// What a save sends: sets, folders and default, nothing the answer adds about the project.
export const pick = d => ({
  sets: (d?.sets ?? []).map(s => ({ id: s.id, name: s.name })),
  folders: (d?.folders ?? []).map(f => {
    const row = { path: trim(f.path), set: f.set ?? null };
    if (f.inherit === true && row.set != null) row.inherit = true;
    return row;
  }),
  default: Boolean(d?.default),
});

export function newSetId(taken = [], random = Math.random) {
  for (;;) {
    let id = "s";
    while (id.length < 9) id += "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(random() * 36)];
    if (ID.test(id) && !taken.includes(id)) return id;
  }
}

// Under a folder by whole path segments, the folder itself included.
export const inside = (path, folder) => {
  const p = trim(path), f = trim(folder);
  return p === f || f === "/" || p.startsWith(f + "/");
};

// The folder that would decide for a path: the nearest one holding it.
export function nearest(folders, path) {
  if (!path) return null;
  return folders.filter(f => inside(path, f.path)).sort((a, b) => trim(b.path).length - trim(a.path).length)[0] ?? null;
}

// Three-way: my draft over an answer that moved on since my base. What I changed wins, what I did not
// touch follows theirs; a place both changed differently is a clash, named for the person to check.
export function rebase(base, mine, theirs) {
  const old = pick(base), my = pick(mine), their = pick(theirs);
  const clashes = [];
  const byId = list => new Map(list.map(s => [s.id, s]));
  const oldSets = byId(old.sets), mySets = byId(my.sets);
  const sets = their.sets.map(s => ({ ...s }));
  const at = id => sets.find(s => s.id === id);
  for (const s of my.sets) {
    const was = oldSets.get(s.id);
    const now = at(s.id);
    if (!was) { if (!now) sets.push({ ...s }); continue; }
    if (s.name === was.name) continue;
    if (!now) { sets.push({ ...s }); clashes.push({ kind: "set", id: s.id }); continue; }
    if (now.name !== was.name && now.name !== s.name) clashes.push({ kind: "set", id: s.id });
    now.name = s.name;
  }
  // A set I dropped goes only if nobody renamed it meanwhile; a set only an unsaved draft had is never theirs.
  for (const s of old.sets) {
    if (mySets.has(s.id)) continue;
    const now = at(s.id);
    if (!now) continue;
    if (now.name !== s.name) { clashes.push({ kind: "set", id: s.id }); continue; }
    sets.splice(sets.indexOf(now), 1);
  }
  // The set and its inherit flag are one pair: a different change to either side, including removal, clashes.
  const binding = f => ({ set: f.set ?? null, inherit: f.inherit === true && f.set != null });
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const map = list => new Map(list.map(f => [f.path, binding(f)]));
  const o = map(old.folders), m = map(my.folders), th = map(their.folders);
  const result = new Map(th);
  const value = (mp, p) => mp.has(p) ? mp.get(p) : undefined;
  for (const p of new Set([...o.keys(), ...m.keys()])) {
    const was = value(o, p), mineNow = value(m, p), theirNow = value(th, p);
    if (same(was, mineNow)) continue;
    if (!same(theirNow, was) && !same(theirNow, mineNow)) clashes.push({ kind: "folder", path: p });
    if (mineNow === undefined) result.delete(p); else result.set(p, mineNow);
  }
  // A folder still bound to a set they removed brings my copy of the set back rather than losing its rules.
  for (const [p, pair] of result) {
    if (pair.set == null || at(pair.set)) continue;
    const mineSet = mySets.get(pair.set) ?? oldSets.get(pair.set);
    if (mineSet) sets.push({ ...mineSet });
    else result.set(p, { set: null, inherit: false });
    clashes.push({ kind: "folder", path: p });
  }
  let def = their.default;
  if (my.default !== old.default) {
    if (their.default !== old.default && their.default !== my.default) clashes.push({ kind: "default" });
    def = my.default;
  }
  const folders = [...result].map(([path, pair]) => {
    const row = { path, set: pair.set };
    if (pair.inherit) row.inherit = true;
    return row;
  });
  return { draft: { sets, folders, default: def }, clashes };
}

// One call to chain. An older chain answers "invalid choice" on stderr: it has no areas, it is not broken.
export async function call(args, timeout = 30_000) {
  const r = await cli.run(args, { timeout });
  let data = null;
  try { data = JSON.parse(r.stdout); } catch { /* text or nothing */ }
  if (r.code === 0 && data) return { data };
  if (!data && /invalid choice/.test(`${r.stderr}\n${r.stdout}`)) return { unsupported: true };
  return { error: data?.error ?? ((r.stderr || r.stdout).trim().split("\n").pop() || `chain: ${r.code}`), data };
}

const drafted = () => {
  const d = shared(DRAFT);
  return d && Date.now() - (d.at ?? 0) < DAY && d.draft && d.base ? d : null;
};

export class AreasEditor {
  // run: args -> { data } | { unsupported } | { error }; a test hands in its own.
  constructor({ run = call, restore = true } = {}) {
    this.run = run;
    this.data = null;
    this.base = null;
    this.draft = null;
    this.seq = 0;
    this.editing = false;
    this.rename = null;
    const kept = restore ? drafted() : null;
    if (kept) {
      this.base = kept.base;
      this.draft = pick(kept.draft);
      this.restored = true;
    }
  }

  get dirty() { return Boolean(this.draft && this.base && canon(pick(this.draft)) !== canon(pick(this.base))); }
  // What the editor shows: the draft over the saved areas.
  get shown() { return this.draft ?? pick(this.data); }
  get ready() { return Boolean(this.data && !this.unsupported); }

  remember() {
    if (this.dirty) setShared(DRAFT, { at: Date.now(), base: { ...pick(this.base), version: this.base.version ?? null }, draft: pick(this.draft) });
    else setShared(DRAFT, null);
  }

  // Reads the areas for a folder. With a draft the saved base stays: an answer that moved on is held for an explicit update.
  load(cx, cwd, { quiet = false } = {}) {
    const seq = ++this.seq;
    if (this.cwd !== cwd) {
      this.data = null;
      this.error = null;
      this.saved = false;
    }
    this.cwd = cwd;
    if (!quiet) this.loading = true;
    cx.spawn(async cx => {
      let r;
      try { r = await this.run(["team", "areas", "--cwd", cwd]); }
      catch (e) { r = { error: String(e?.message ?? e), lost: true }; }
      if (seq !== this.seq) return;
      this.loading = false;
      if (r.unsupported) { this.unsupported = true; this.error = null; }
      else if (r.error) { if (!quiet || !this.data) this.error = r.error; }
      else this.take(r.data);
      cx.notify();
    });
  }

  take(d) {
    this.unsupported = false;
    this.error = null;
    if (!this.draft || !this.base) {
      this.data = d;
      this.base = d;
      this.draft = null;
      this.latest = null;
      return;
    }
    // Where this project stands now is shown either way; the sets and folders stay the draft's.
    this.data = d;
    if (canon(d.version) === canon(this.base.version)) {
      // A draft restored with no base version cannot know: it is checked against the answer as it is.
      this.latest = null;
      if (this.base.version === undefined) this.base = d;
      return;
    }
    this.latest = d;
  }

  // The explicit update after a change elsewhere: the draft goes over the new areas, clashes named.
  adopt(cx) {
    const d = this.latest;
    if (!d || this.writing) return;
    const { draft, clashes } = rebase(this.base, this.draft, d);
    this.base = d;
    this.draft = draft;
    this.latest = null;
    this.conflict = null;
    this.clashes = clashes;
    this.saved = null;
    this.remember();
    cx.notify();
  }

  edit(cx, fn) {
    if (this.writing || !this.ready || hiding() && fn.names) return;
    const next = pick(this.shown);
    fn(next);
    this.draft = next;
    this.saved = null;
    this.failure = null;
    if (!this.dirty) this.draft = null;
    this.remember();
    cx.notify();
  }

  setName(id) {
    const n = this.shown.sets.findIndex(s => s.id === id) + 1;
    return hiding() ? tr("Set {n}", { n }) : this.shown.sets.find(s => s.id === id)?.name ?? id;
  }

  addSet(cx) {
    let made = null;
    this.edit(cx, d => {
      made = newSetId(d.sets.map(s => s.id));
      d.sets.push({ id: made, name: tr("Set {n}", { n: d.sets.length + 1 }) });
    });
    if (made && !hiding()) this.openRename(made);
    return made;
  }

  renameSet(cx, id, name) {
    const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
    if (!clean || hiding()) return false;
    this.edit(cx, d => { const s = d.sets.find(x => x.id === id); if (s) s.name = clean; });
    return true;
  }

  // Only a set no save has seen yet and no folder uses: a saved set keeps its rules.
  removable(id) {
    return !pick(this.base).sets.some(s => s.id === id) && !this.shown.folders.some(f => f.set === id);
  }

  removeSet(cx, id) {
    if (!this.removable(id)) return;
    this.edit(cx, d => { d.sets = d.sets.filter(s => s.id !== id); });
  }

  // A new folder takes the first set, else the common rules; one already listed keeps its set.
  addFolder(cx, path) {
    const p = trim(path);
    if (!path || this.shown.folders.some(f => f.path === p)) { this.focus = p; cx.notify(); return; }
    this.edit(cx, d => d.folders.push({ path: p, set: d.sets[0]?.id ?? null }));
    this.focus = p;
  }

  assign(cx, path, set) {
    this.edit(cx, d => {
      const f = d.folders.find(x => x.path === path);
      if (!f) return;
      f.set = set;
      if (set == null) delete f.inherit;
    });
  }

  // A binding to the common rules cannot inherit. False is stored as the absence of the flag.
  setInherit(cx, path, on) {
    this.edit(cx, d => {
      const f = d.folders.find(x => x.path === path);
      if (!f || f.set == null) return;
      if (on) f.inherit = true;
      else delete f.inherit;
    });
  }

  // Unbinding a folder leaves its set and the set's rules in place.
  unbind(cx, path) {
    this.edit(cx, d => { d.folders = d.folders.filter(f => f.path !== path); });
  }

  setDefault(cx, on) {
    this.edit(cx, d => { d.default = Boolean(on); });
  }

  discard(cx) {
    if (this.writing) return;
    this.draft = null;
    this.latest = null;
    this.conflict = null;
    this.clashes = null;
    this.failure = null;
    this.restored = false;
    this.closeRename();
    this.remember();
    if (this.cwd) this.load(cx, this.cwd);
    cx.notify();
  }

  // Whole areas with the version they were read at; a refusal is a conflict if the areas have moved on since.
  save(cx, done) {
    if (this.writing || !this.dirty || this.latest || this.conflict || !this.ready) return;
    const body = pick(this.draft);
    // An older chain would drop inherit flags and then the draft. Refuse and keep the draft whole.
    if (!this.data?.supportsInheritance && body.folders.some(f => f.inherit === true)) {
      this.failure = tr("This chain cannot save inherited folders. Update chain, then save. The draft is kept.");
      this.saved = null;
      cx.notify();
      return;
    }
    const request = { version: this.base.version, ...body };
    if (this.data?.supportsInheritance) request.inheritVersion = 1;
    else request.folders = body.folders.map(({ path, set }) => ({ path, set }));
    const cwd = this.cwd;
    // A read started before this save cannot replace its result.
    ++this.seq;
    this.loading = false;
    this.writing = true;
    this.failure = null;
    this.saved = null;
    cx.notify();
    cx.spawn(async cx => {
      let r;
      try { r = await this.run(["team", "save-areas", "--cwd", cwd, "--request", JSON.stringify(request)]); }
      catch (e) { r = { error: String(e?.message ?? e) }; }
      if (!r.error && r.data) {
        this.draft = null;
        this.data = this.base = r.data;
        this.latest = null;
        this.clashes = null;
        this.restored = false;
        this.saved = true;
        this.closeRename();
        this.remember();
        this.writing = false;
        done?.(cx);
        cx.notify();
        return;
      }
      // chain names a stale version with this text and hands the areas as they are now.
      let now = CHANGED.test(r.error ?? "") && r.data?.areas ? { data: r.data.areas } : null;
      if (!now && !r.unsupported) {
        try { now = await this.run(["team", "areas", "--cwd", cwd]); } catch { /* the refusal is shown as it is */ }
      }
      this.writing = false;
      if (now?.data && canon(now.data.version) !== canon(this.base.version)) {
        this.latest = now.data;
        this.conflict = true;
      } else this.failure = r.unsupported ? tr("This chain cannot save team areas") : r.error;
      cx.notify();
    });
  }

  openRename(id) {
    this.closeRename();
    const s = this.shown.sets.find(x => x.id === id);
    if (!s) return;
    const text = InputState.new({ placeholder: tr("Set name"), value: s.name });
    this.rename = { id, text };
    text.on("change", (_e, cx) => cx.notify());
    text.on("submit", (_e, cx) => this.applyRename(cx));
    text.focus?.();
  }

  applyRename(cx) {
    const r = this.rename;
    if (!r) return;
    if (this.renameSet(cx, r.id, r.text.value())) this.closeRename();
    cx.notify();
  }

  closeRename() {
    this.rename?.text?.release?.();
    this.rename = null;
  }
}

// What applies to this project now, from the saved areas.
export function applied(state) {
  const d = state.data;
  if (!d) return "";
  if (!d.active) return tr("Team rules do not apply here: the folder is outside the team areas");
  if (d.set) {
    const text = tr("Set {set}, folder {root}", { set: savedSetName(state, d.set), root: shownPath(d.root) });
    const bound = (d.folders ?? []).find(f => f.path === d.root);
    if (d.supportsInheritance && bound?.inherit === true) {
      const tail = aboveOf(d.folders ?? [], bound)
        ? tr("Missing rows come from the folder above.")
        : tr("Without a folder above, the common rules apply.");
      return `${text}. ${tail}`;
    }
    return text;
  }
  if (d.root) return tr("Common rules: {root} is bound to them", { root: shownPath(d.root) });
  return tr("Common rules for your other projects");
}

const savedSetName = (state, id) => {
  const list = state.data?.sets ?? [];
  const n = list.findIndex(s => s.id === id) + 1;
  return hiding() ? tr("Set {n}", { n: n || "?" }) : list.find(s => s.id === id)?.name ?? id;
};

// What the draft would apply to this project, by whole path segments; chain resolves real paths on save.
export function forecast(state) {
  const d = state.data;
  if (!d?.project || !state.dirty) return null;
  const draft = state.shown;
  const f = nearest(draft.folders, d.project);
  if (f) return f.set ? tr("After saving: set {set}", { set: state.setName(f.set) }) : tr("After saving: common rules");
  return draft.default ? tr("After saving: common rules, if this is a Git project or has a kitchen")
    : tr("After saving: no team rules here");
}

export const shownPath = path => !path ? "" : hiding() ? alias.path(path, home())
  : path.startsWith(home() + "/") ? "~" + path.slice(home().length) : path;

// The card in the panel's summary: what applies here and the way into the editor.
export function areasCard(view, t, state) {
  const box = v_flex().id("areas").gap(6).px(16).py(12).rounded(7).bg(t.surface).border_1().border_color(t.border);
  const head = h_flex().gap(8).items_center()
    .child(div().flex_1().min_w(0).text_size(17).font_semibold().child(tr("Team areas")));
  if (state.unsupported) {
    return box.child(head).child(div().text_color(t.muted).child(tr("This chain has no team areas yet. Update chain to set them up.")));
  }
  head.child(view.button(t, "areas-open", tr("Set up areas"), cx => { state.editing = true; view.scroll?.scroll_to_item(0); cx.notify(); },
    { disabled: !state.ready || state.writing }));
  box.child(head);
  if (state.error && !state.data) return box.child(div().text_color(t.blocked).child(cli.scrub(state.error, tr("Couldn't read the team areas."))));
  if (!state.data) return box.child(div().text_color(t.muted).child(tr("Loading...")));
  box.child(div().id("areas-applied").child(applied(state)));
  if (state.data.firstRun && !state.data.active) box.child(div().text_color(t.muted).child(tr("Not set up yet. Nothing changes until you save.")));
  if (state.dirty) box.child(div().text_color(t.working).child(tr("Unsaved changes to the areas")));
  return box;
}

const folderName = path => hiding() ? alias.path(path, home()) : shownPath(path);

function aboveOf(folders, f) {
  return folders.filter(o => o !== f && inside(f.path, o.path))
    .sort((a, b) => trim(b.path).length - trim(a.path).length)[0] ?? null;
}

function inheritHint(state, f, above) {
  if (!above) return tr("Without a folder above, the common rules apply. Turn this off before going back to an older chain.");
  const folder = folderName(above.path);
  const set = above.set ? state.setName(above.set) : null;
  if (f.inherit === true) {
    return set
      ? tr("Take missing rows from {folder} ({set}). Reset a row in the team editor to bring that rule back.", { folder, set })
      : tr("Take missing rows from the common rules of {folder}. Reset a row in the team editor to bring that rule back.", { folder });
  }
  return set
    ? tr("Inheritance is off: this set stops the chain. Turn it on to take missing rows from {folder} ({set}).", { folder, set })
    : tr("Inheritance is off: this set stops the chain. Turn it on to take missing rows from the common rules of {folder}.", { folder });
}

function folderRow(view, t, state, f, i, sets, folders) {
  const options = [...sets.map(s => [s.id, state.setName(s.id)]), [null, tr("Common rules directly")]];
  const isNew = !pick(state.base).folders.some(x => x.path === f.path);
  const saved = pick(state.base).folders.find(x => x.path === f.path);
  const moved = !isNew && saved?.set !== f.set;
  const narrow = (view.teamWidth ?? 700) < NARROW;
  const supports = Boolean(state.data?.supportsInheritance);
  const above = aboveOf(folders, f);
  // A flag left on after the last parent is unbound must stay reachable, or it cannot be cleared.
  const canInherit = supports && f.set != null && (above || f.inherit === true);
  const path = v_flex().min_w(0).gap(2).when(!narrow, el => el.flex_1())
    .child(div().truncate().font_family("Menlo").text_size(12).tooltip(folderName(f.path)).child(folderName(f.path)))
    .when(isNew || moved, el => el.child(div().text_size(12).text_color(t.working).child(isNew ? tr("new") : tr("set changed"))));
  const choice = div().flex_none().when(!narrow, el => el.w(190)).when(narrow, el => el.flex_1().min_w(0))
    .child(select(view, t, `areas-folder-${i}-set`, null, f.set, options,
      (v, cx) => state.assign(cx, f.path, v), { disabled: state.writing, right: true }));
  const unbind = view.button(t, `areas-folder-${i}-unbind`, tr("Unbind"), cx => state.unbind(cx, f.path),
    { disabled: state.writing, tip: tr("The folder leaves the areas; its set and the set's rules stay") });
  const inherit = canInherit ? v_flex().gap(2).min_w(0)
    .child(h_flex().gap(8).items_center()
      .child(view.mark(t, `areas-folder-${i}-inherit`, f.inherit === true, false, {
        tip: tr("Take missing rows from the folder above"),
        disabled: state.writing,
        onClick: cx => state.setInherit(cx, f.path, f.inherit !== true),
      }))
      .child(div().flex_1().min_w(0).text_size(13).child(tr("Inherit missing rows"))))
    .child(div().text_size(12).text_color(t.muted).child(inheritHint(state, f, above))) : null;
  const row = (narrow ? v_flex() : h_flex()).id(`areas-folder-${i}`).gap(8).items_end().py(4).border_b_1().border_color(t.border);
  if (!narrow) return row.child(path).child(choice).child(unbind).when(Boolean(inherit), el => el.child(inherit));
  return row.items_stretch().child(path).child(h_flex().gap(8).items_center().child(choice).child(unbind))
    .when(Boolean(inherit), el => el.child(inherit));
}

function setRow(view, t, state, s, i) {
  const used = state.shown.folders.filter(f => f.set === s.id).length;
  const editing = state.rename?.id === s.id;
  const row = h_flex().id(`areas-set-${i}`).gap(8).items_center().py(4).border_b_1().border_color(t.border);
  if (editing) {
    return row.child(div().flex_1().min_w(0).rounded(6).border_1().border_color(t.accent).bg(t.background).px(8).py(4)
      .child(Input.new(state.rename.text).w_full().h(22).text_size(13)))
      .child(view.button(t, `areas-set-${i}-apply`, tr("Apply"), cx => state.applyRename(cx), { strong: true }))
      .child(view.button(t, `areas-set-${i}-cancel`, tr("Cancel"), cx => { state.closeRename(); cx.notify(); }));
  }
  return row
    .child(div().flex_1().min_w(0).truncate().child(state.setName(s.id)))
    .child(div().flex_none().text_color(t.muted).child(tr("folders: {n}", { n: used })))
    .child(view.button(t, `areas-set-${i}-rename`, tr("Rename"), cx => { state.openRename(s.id); cx.notify(); },
      { disabled: state.writing || hiding(), tip: hiding() ? tr("Names are hidden") : null }))
    .when(state.removable(s.id), el => el.child(view.button(t, `areas-set-${i}-remove`, tr("Remove"), cx => state.removeSet(cx, s.id),
      { disabled: state.writing })));
}

// The editor, the whole panel while open; main.js draws its footer under the scroll.
export function areasEditor(view, t, state, { remote = false } = {}) {
  const d = state.data;
  const shown = state.shown;
  const box = v_flex().id("areas-editor").gap(14).pb(12);
  box.child(h_flex().items_start().gap(8)
    .child(v_flex().flex_1().min_w(0).gap(3)
      .child(div().font_semibold().text_size(17).child(tr("Team areas")))
      .child(div().text_color(t.muted).child(tr("Folders share a set of team rules. The nearest bound folder decides; a project's own rules come first.")))
      .when(Boolean(d?.supportsInheritance), el => el.child(div().text_color(t.muted).child(tr("A nested folder can take the rows it does not set from the nearest folder above. Reset a row in the team editor to bring that rule back.")))))
    .child(view.button(t, "areas-close", tr("Back"), cx => { state.editing = false; state.closeRename(); cx.notify(); }, { disabled: state.writing })));
  if (!d && state.error) return box.child(div().text_color(t.blocked).child(cli.scrub(state.error, tr("Couldn't read the team areas."))));
  if (!d) return box.child(div().text_color(t.muted).child(state.loading ? tr("Loading...") : tr("Team areas are not available")));
  const here = v_flex().id("areas-here").gap(3).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface)
    .child(div().font_semibold().child(tr("This project")))
    .child(div().truncate().font_family("Menlo").text_size(12).text_color(t.muted).child(remote ? tr("A remote space: pick a folder on this computer") : folderName(d.project)))
    .child(div().child(applied(state)));
  const next = forecast(state);
  if (next) here.child(div().text_color(t.working).child(next));
  box.child(here);

  const sets = shown.sets;
  const setBox = v_flex().id("areas-sets").gap(4)
    .child(h_flex().gap(8).items_center().child(div().flex_1().font_semibold().child(tr("Sets")))
      .child(view.button(t, "areas-add-set", tr("Add set"), cx => state.addSet(cx), { disabled: state.writing })));
  if (!sets.length) setBox.child(div().text_color(t.muted).child(tr("No sets yet. A set holds the queues of the folders bound to it.")));
  sets.forEach((s, i) => setBox.child(setRow(view, t, state, s, i)));
  setBox.child(div().text_size(12).text_color(t.muted).child(tr("A set's queues are edited in the team editor of a project under one of its folders.")));
  box.child(setBox);

  const project = d.project;
  const listed = project && shown.folders.some(f => f.path === trim(project));
  const folders = v_flex().id("areas-folders").gap(4)
    .child(h_flex().gap(8).items_center().flex_wrap().child(div().flex_1().font_semibold().child(tr("Folders")))
      .child(view.button(t, "areas-add-project", tr("Add this project"), cx => state.addFolder(cx, project),
        { disabled: state.writing || remote || !project || listed,
          tip: remote ? tr("A remote space: pick a folder on this computer") : listed ? tr("Already in the list") : null }))
      .child(view.button(t, "areas-pick", tr("Choose folder..."), cx => pickInto(cx, state), { disabled: state.writing || state.picking })));
  if (!shown.folders.length) folders.child(div().text_color(t.muted).child(tr("No folders bound yet.")));
  shown.folders.forEach((f, i) => folders.child(folderRow(view, t, state, f, i, sets, shown.folders)));
  folders.child(div().text_size(12).text_color(t.muted).child(tr("A plain folder without Git and a kitchen becomes another project when its binding root changes. Rule files and counters are not moved.")));
  if (state.pickError) folders.child(div().text_color(t.blocked).child(state.pickError));
  box.child(folders);

  box.child(v_flex().id("areas-default").gap(4).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface)
    .child(h_flex().gap(8).items_center()
      .child(view.checkbox(t, "areas-default-box", shown.default, false))
      .child(div().id("areas-default-toggle").flex_1().cursor_pointer().on_click((_e, cx) => state.setDefault(cx, !shown.default))
        .child(tr("Common rules for my other projects"))))
    .child(div().text_size(12).text_color(t.muted).child(tr("On: Git projects and projects with a kitchen in your home folder outside the folders above take the common rules. A plain folder without Git needs a binding. Separate closed places keep their own rules."))));

  const profiles = d.profiles ?? [];
  box.child(v_flex().id("areas-profiles").gap(3)
    .child(div().font_semibold().child(tr("Accounts found")))
    .child(div().text_color(t.muted).child(profiles.length
      ? profiles.map(p => `${hiding() ? alias.label(p.name) : p.name} (${p.provider})`).join(", ")
      : tr("No agent accounts found")))
    .child(div().text_size(12).text_color(t.muted).child(tr("A set grants no access: which accounts a project may use stays with the project's marks."))));
  return box;
}

function pickInto(cx, state) {
  state.picking = true;
  state.pickError = null;
  cx.notify();
  cx.spawn(async cx => {
    try {
      const path = await pickFolder({ prompt: tr("Folder for the team areas") });
      if (path) state.addFolder(cx, path);
    } catch (e) {
      state.pickError = tr("Couldn't pick a folder: {error}", { error: hiding() ? "..." : String(e?.message ?? e) });
    }
    state.picking = false;
    cx.notify();
  });
}

// Under the scroll: why it is not saved yet and the buttons.
export function areasFooter(view, t, state, onSaved) {
  if (!state.editing || !state.data) return null;
  const foot = v_flex().id("areas-foot").gap(6).pt(10).pb(4);
  const bad = text => div().text_color(t.blocked).child(text);
  if (state.saved) foot.child(div().id("areas-saved").text_color(t.done).child(tr("Saved. New tasks already use these rules")));
  if (state.restored && state.dirty) foot.child(div().text_color(t.muted).child(tr("An unsaved draft was restored: check it, then save or cancel")));
  if (state.latest) foot.child(bad(tr("The areas changed elsewhere. Your draft is kept: update, check and save again")));
  if (state.clashes?.length) foot.child(bad(tr("Changed both here and elsewhere: {n}. Your draft is on top, check before saving", { n: state.clashes.length })));
  if (state.failure) foot.child(bad(tr("Not saved: {error}. The draft is kept, you can try again", { error: hiding() ? "..." : state.failure })));
  if (state.error) foot.child(bad(cli.scrub(state.error, tr("Couldn't read the team areas."))));
  foot.child(div().text_color(t.muted).child(state.dirty ? tr("Changes are not saved") : tr("No changes")));
  const actions = h_flex().flex_wrap().gap(8).pt(4);
  if (state.latest) actions.child(view.button(t, "areas-update", tr("Update, keeping the draft"), cx => state.adopt(cx), { strong: true, disabled: state.writing }));
  actions.child(view.button(t, "areas-cancel", tr("Cancel changes"), cx => state.discard(cx), { disabled: state.writing || !state.draft }))
    .child(view.button(t, "areas-save", state.writing ? tr("Saving...") : tr("Save areas"), cx => state.save(cx, onSaved),
      { strong: true, disabled: state.writing || !state.dirty || Boolean(state.latest) || !state.ready }));
  return foot.child(actions);
}
