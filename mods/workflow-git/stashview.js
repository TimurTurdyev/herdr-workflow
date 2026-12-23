// Stash in the Git tab's views: the Stash group of the Log view's tree, an entry's files in the right column, Apply,
// Pop and Drop under the tree and in its menu, Restore and Abort in the result, the entries dropped here with their
// Restore, the Stash button of the Commit view.
// The methods go onto GitTab, like logView's, and use its state.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { shared, settings } from "herdr";
import * as ops from "./gitops.js";
import * as stash from "./stash.js";
import { fileTree } from "./gitlog.js";
import { ago, stamp } from "./history.js";

const LINE = 24;
const listed = (r) => r.list?.length ? `: ${r.list.slice(0, 12).join(", ")}${r.list.length > 12 ? ` and ${r.list.length - 12} more` : ""}` : "";

export const stashView = {
  stashCtx(L = this.logState()) {
    const snap = this.snap && this.snap.root === L?.root ? this.snap : null, rec = ops.updateRecord(this.space);
    return { snap, busy: snap ? ops.busy(snap.key) : false, updating: rec?.state === "running" && !ops.updateInterrupted(this.space), on: this.on };
  },
  stashWhyNow(action, e, L) { return stash.stashWhy(action, e, this.stashCtx(L)) ?? (this.asking ? "Wait for the question running now" : null); },

  // The picked entry while the list still has it.
  stashPicked(L = this.logState()) { return L?.stashSel ? stash.findEntry(L.stashes.list, L.stashSel) : null; },

  // A new list: the pick follows its entry, and goes when the entry is gone.
  stashListed(L, st, bases) {
    L.stashes = { sig: st.sig, list: st.list, bases, error: null };
    const e = L.stashSel ? stash.findEntry(st.list, L.stashSel) : null;
    if (e) { L.stashSel = { key: e.key, sha: e.sha, gs: e.gs, name: e.name }; return; }
    if (!L.stashSel) return;
    L.stashSel = null; L.stashView = null;
    if (L.pick === "stash") L.pick = null;
    if (L.right === "stash") Object.assign(L, { right: null, file: null, diff: null });
  },

  stashSelect(key, cx) {
    const L = this.logState(), e = L?.stashes.list.find((x) => x.key === key);
    if (!e) return;
    L.stashSel = { key: e.key, sha: e.sha, gs: e.gs, name: e.name };
    L.pick = "stash"; L.right = "stash";
    const v = L.stashView;
    if (v?.key === e.key && v.sha === e.sha && !v.error) { if (!v.loading) this.logKeepFile(L, cx); return cx.notify(); }
    const view = L.stashView = { key: e.key, sha: e.sha, loading: true, files: [], tree: [] };
    cx.spawn(async (cx) => {
      try {
        const c = await stash.readStashEntry(L.root, e);
        if (L.stashView !== view) return;
        Object.assign(view, { loading: false, files: c.files, tree: fileTree(c.files) });
        if (L.right === "stash") this.logKeepFile(L, cx);
      } catch (err) { if (L.stashView === view) Object.assign(view, { loading: false, error: String(err?.message ?? err) }); }
      finally { cx.notify(); }
    });
    cx.notify();
  },

  stashMenuItems() {
    const L = this.logState(), e = this.stashPicked(L), why = (a) => this.stashWhyNow(a, e, L);
    return [
      { id: "apply", label: "Apply", why: why("apply"), run: (cx) => this.applyClick(cx, false) },
      { id: "pop", label: "Pop", why: why("pop"), run: (cx) => this.applyClick(cx, true) },
      { sep: true },
      { id: "drop", label: "Drop", why: why("drop"), danger: true, run: (cx) => this.dropClick(cx) },
    ];
  },

  // ---- Writes

  // picked: an entry named elsewhere (the result of a discard), rather than the one picked in the tree.
  applyClick(cx, pop, picked = null) {
    const L = picked ? { root: this.root } : this.logState(), e = picked ?? this.stashPicked(L), ctx = this.stashCtx(L), snap = ctx.snap, verb = pop ? "Pop" : "Apply";
    this.menu = null;
    const why = stash.stashWhy(pop ? "pop" : "apply", e, ctx);
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = pop ? "pop" : "apply"; this.note = null;
    const started = ops.withLock(cx, snap.key, async (_lock, cx) => {
      try {
        const r = await stash.prepareApply(snap, e);
        if (!r.ok) { this.note = `${verb} isn't available: ${r.why}${listed(r)}.`; return; }
        if (r.already && !pop) { this.note = `Its changes are already in your files: nothing to apply ("${e.name}").`; return; }
        if (!this.stillOn(snap)) return;
        if (r.already) { this.confirm = await this.dropConfirm(cx, e, snap, "Its changes are already in your files: nothing to apply. Drop the entry instead?"); return; }
        const c = { ...stash.describeApply(r.plan, this.repoName(snap.root), pop), warnings: r.warnings };
        c.run = () => this.start(cx, { plan: r.plan, key: snap.key, root: snap.root, pop, anyway: r.warnings.length > 0 }, pop ? "pop" : "apply", `${verb} "${e.name}"`, stash.apply);
        this.confirm = c;
      } catch (err) { this.note = String(err?.message ?? err); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  },

  async dropConfirm(cx, e, snap, first = null) {
    const c = await stash.readStashEntry(snap.root, e).catch(() => null), n = c ? c.files.length : null;
    return { title: `${this.repoName(snap.root)}: drop the stash "${e.name}"`, ok: "Drop", danger: true, warnings: [],
      lines: [...(first ? [first] : []), `"${e.name}" from ${stash.branchText(e)}, made ${stamp(e.time)}${n === null ? "" : `, ${n} file(s)`}.`,
        "Its changes are removed from the list. git keeps them for a while: the result says how to get them back."],
      run: () => this.start(cx, { root: snap.root, common: snap.common, key: snap.key, entry: { sha: e.sha, gs: e.gs, key: e.key, name: e.name } }, "drop", `Drop "${e.name}"`, stash.drop) };
  },

  dropClick(cx) {
    const L = this.logState(), e = this.stashPicked(L), ctx = this.stashCtx(L), snap = ctx.snap;
    this.menu = null;
    const why = stash.stashWhy("drop", e, ctx);
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = "drop"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const c = await this.dropConfirm(cx, e, snap);
        if (this.stillOn(snap)) this.confirm = c;
      } catch (err) { this.note = String(err?.message ?? err); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  // Restore of the entry a Drop or Pop here took: while fewer entries have its sha than before.
  restoreOffer(rec) {
    const r = rec?.restore;
    if (!r) return null;
    const list = this.view() === "log" ? this.logState()?.stashes.list : this.restoreList;
    return !list || list.filter((x) => x.sha === r.sha).length < r.was ? r : null;
  },
  restoreClick(cx) {
    const snap = this.snap, r = this.restoreOffer(snap ? shared(snap.key) : null);
    if (!r) return;
    const why = stash.stashWhy("restore", null, this.stashCtx());
    if (why) { this.note = why; return cx.notify(); }
    this.start(cx, { root: snap.root, key: snap.key, entry: r }, "restore", `Restore "${r.name}"`, stash.restore);
  },

  // Abort of an apply this tab made in the worktree shown: from its result, and from the banner of unmerged files.
  abortOffer() { return this.on ? null : stash.abortable(this.snap); },
  abortClick(cx) {
    const snap = this.snap;
    if (!snap || this.asking) return;
    if (ops.busy(snap.key)) { this.note = "Another git write is running in this repository: wait for it to finish."; return cx.notify(); }
    this.asking = "abort"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await stash.abortPlan(snap);
        if (!r.ok) { this.note = `Abort isn't available: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const c = { ...stash.describeAbort(r.plan, this.repoName(snap.root)), warnings: [] };
        c.run = () => this.start(cx, { root: snap.root, key: snap.key, gitDir: snap.gitDir }, "abort", `Abort the apply of "${r.plan.name}"`, stash.abort);
        this.confirm = c;
      } catch (err) { this.note = String(err?.message ?? err); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  stashCreateClick(cx) {
    const snap = this.snap;
    if (!snap) return;
    const why = stash.stashWhy("create", null, { ...this.stashCtx(), snap });
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = "stash"; this.note = null;
    const started = ops.withLock(cx, snap.key, async (_lock, cx) => {
      try {
        const r = await stash.prepareCreate(snap);
        if (!r.ok) { this.note = `Stash isn't available: ${r.why}${listed(r)}.`; return; }
        if (!this.stillOn(snap)) return;
        this.stashName.set_value("");
        const c = { ...stash.describeCreate(r.plan, this.repoName(snap.root)), warnings: r.warnings, input: this.stashName };
        c.run = () => this.start(cx, { ...r.plan, name: this.stashName.value().trim(), untracked: Boolean(c.tick?.on), anyway: r.warnings.length > 0 }, "stash", "Stash the changes", stash.create);
        this.confirm = c;
      } catch (err) { this.note = String(err?.message ?? err); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  },

  // ---- Drawing

  stashRow(t, r, L, row) {
    const e = r.entry, on = L.pick === "stash" && L.stashSel?.key === e.key, base = L.stashes.bases.get(e.base);
    const tip = [e.message || e.gs, `${e.sha.slice(0, 8)}  ${stamp(e.time)}`, `On ${stash.branchText(e)}, made on ${(e.base ?? "").slice(0, 8)}${base ? `  ${base}` : ""}`,
      "Click: its files. Right click: Apply, Pop, Drop"].join("\n");
    return row.when(on, (x) => x.bg(t.selected)).tooltip(tip)
      .child(svg("mods/workspace-chrome/archive.svg").size(12).flex_none().text_color(t.dim))
      .child(div().flex_shrink(1).min_w(0).truncate().child(e.name))
      .child(div().flex_1())
      .child(div().flex_none().max_w(90).truncate().text_size(11).text_color(t.dim).child(stash.branchText(e)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(e.time)));
  },

  // ---- Dropped here: entries Drop and Pop took, under the Stash group

  droppedPicked(L = this.logState()) { return L?.pick === "dropped" ? L.dropped.find((x) => `d:${x.sha}:${x.at}` === L.droppedSel) ?? null : null; },

  droppedRow(t, r, L, row) {
    const e = r.entry, on = L.droppedSel === r.key && L.pick === "dropped";
    return row.when(on, (x) => x.bg(t.selected)).tooltip([e.gs, `${e.sha.slice(0, 8)}  dropped ${stamp(e.at)}`, "Click: Restore, or the command that does it"].join("\n"))
      .child(svg("mods/workspace-chrome/archive.svg").size(12).flex_none().text_color(t.dim))
      .child(div().flex_shrink(1).min_w(0).truncate().text_color(t.muted).child(e.name))
      .child(div().flex_1())
      .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(e.at)));
  },

  droppedBar(t, L, e) {
    const why = this.stashWhyNow("restore", null, L), cmd = stash.backCommand(e), mono = settings().font_family ?? "JetBrains Mono";
    return v_flex().flex_none().px(8).py(6).gap(6).border_t(1).border_color(t.border)
      .child(div().text_size(12).truncate().child(`${e.name}, dropped ${ago(e.at)}`))
      .child(h_flex().gap(6)
        .child(this.button(t, "git-dropped-restore", "Restore", { tip: why ?? `Put "${e.name}" back into the stash list; the files don't change`, action: (_e, cx) => this.droppedRestoreClick(cx), enabled: !why })))
      .child(div().id("git-dropped-command").px(5).rounded(4).cursor_pointer().font_family(mono).text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover))
        .tooltip("Copy the command").on_click(this.act((_e, cx) => this.copySha(cmd, cx))).child(L.copied === cmd ? "copied" : cmd));
  },

  droppedRestoreClick(cx) {
    const L = this.logState(), e = this.droppedPicked(L), ctx = this.stashCtx(L), snap = ctx.snap;
    if (!e) return;
    const why = stash.stashWhy("restore", null, ctx);
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.start(cx, { root: snap.root, key: snap.key, entry: { sha: e.sha, gs: e.gs, name: e.name, was: e.was } }, "restore", `Restore "${e.name}"`, stash.restore);
  },

  stashBar(t, L, e) {
    const why = (a) => this.stashWhyNow(a, e, L), busy = (a) => this.asking === a ? "Reading..." : null;
    return v_flex().flex_none().px(8).py(6).gap(6).border_t(1).border_color(t.border)
      .child(div().text_size(12).truncate().child(e.name))
      .child(h_flex().gap(6)
        .child(this.button(t, "git-stash-apply", busy("apply") ?? "Apply", { tip: why("apply") ?? "Put its changes into your files; the entry stays", action: (_e, cx) => this.applyClick(cx, false), enabled: !why("apply") }))
        .child(this.button(t, "git-stash-pop", busy("pop") ?? "Pop", { tip: why("pop") ?? "Apply it, then drop the entry if it went in cleanly", action: (_e, cx) => this.applyClick(cx, true), enabled: !why("pop") }))
        .child(this.button(t, "git-stash-drop", busy("drop") ?? "Drop", { tip: why("drop") ?? "Remove it from the list; the result says how to get it back", action: (_e, cx) => this.dropClick(cx), enabled: !why("drop") })));
  },

  stashColumn(t, L) {
    const e = this.stashPicked(L), v = L.stashView;
    if (!e) return v_flex().size_full().p(14).text_size(12.5).text_color(t.dim).child("Pick a stash entry to see its files");
    const tree = v?.key === e.key ? v.tree : [], files = tree.filter((r) => r.kind === "file").length, high = tree.length ? tree.length * LINE : 60;
    const loose = tree.filter((r) => r.kind === "file" && r.untracked).length, mono = settings().font_family ?? "JetBrains Mono", base = L.stashes.bases.get(e.base);
    return v_flex().size_full().min_w(0)
      .child(h_flex().flex_none().h(32).px(10).gap(8).items_center().border_b(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(div().flex_1().min_w(0).truncate().child(v?.loading ? "Loading..." : v?.error ? "" : `${files} file${files === 1 ? "" : "s"}${loose ? `, ${loose} untracked` : ""}`))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("stash, vs its base")))
      .child(div().h(high).flex_shrink(1).min_h(Math.min(60, high)).relative()
        .child(v_virtual_list("git-stash-files", tree.length, LINE, (i) => tree[i].key, (range) => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(this.fileTreeRow(t, tree[i], L));
          return out;
        }).size_full().on_item_click((key, cx) => this.fileClick(key, cx)))
        .child(Scrollbar.vertical("git-stash-files").absolute().inset_0())
        .when(Boolean(v?.error), (x) => x.child(div().absolute().top(0).p(12).text_size(12.5).text_color(t.ansi1).child(v.error))))
      .child(v_flex().id("git-stash-details").flex_none().max_h(300).overflow_y_scroll().px(12).py(10).gap(6).border_t(1).border_color(t.border).text_size(12.5)
        .child(div().font_medium().child(e.name))
        .when(Boolean(e.message) && e.message !== e.gs, (x) => x.child(div().text_size(12).text_color(t.muted).child(e.message)))
        .child(h_flex().flex_wrap().gap(6).items_center().text_size(12).text_color(t.muted)
          .child(div().id("git-stash-sha").px(5).rounded(4).cursor_pointer().font_family(mono).text_size(11).hover((s) => s.bg(t.hover)).tooltip("Copy the full hash")
            .on_click(this.act((_e, cx) => this.copySha(e.sha, cx))).child(L.copied === e.sha ? "copied" : e.sha.slice(0, 8)))
          .child(div().child(`On ${stash.branchText(e)}`)))
        .child(div().text_size(12).text_color(t.dim).child(stamp(e.time)))
        .child(div().text_size(12).text_color(t.muted).child(`Made on ${(e.base ?? "").slice(0, 8)}${base ? `  ${base}` : ""}`)));
  },
};
