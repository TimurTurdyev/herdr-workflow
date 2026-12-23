// The conflicts screen in the Commit view: methods of GitTab, like stashView's; conflicts.js reads and writes.
import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec } from "herdr";
import * as ops from "./gitops.js";
import * as cf from "./conflicts.js";
import * as stash from "./stash.js";
import * as ab from "./conflictabort.js";
import * as backup from "./backup.js";
import { unsavedIn } from "./git.js";
import { openInEditor } from "./editor-tab.js";

const UNSAVED = "Unsaved edits in this file: save or close it first";

export const conflictView = {
  // The screen of the repository shown, or null: a rebase, am or bisect keeps the banner.
  screenNow() {
    const s = this.screen;
    return s && this.snap && s.root === this.snap.root && !this.on ? s : null;
  },

  // A second press right after a refusal for markers marks the file (or continues) as it is.
  armedFor(kind, path = null) {
    const a = this.armed, s = this.screenNow();
    return Boolean(a && s && a.kind === kind && a.sig === s.sig && (path === null || a.path === path) && Date.now() - a.at < 120000);
  },

  conflictReq(extra) {
    const snap = this.snap, s = this.screenNow();
    return { root: snap.root, key: snap.key, common: snap.common, gitDir: snap.gitDir, sig: s.sig, id: s.id, kind: s.kind, ...extra };
  },

  markClick(row, cx) {
    if (!this.screenNow() || ops.busy(this.snap.key)) return;
    const force = this.armedFor("mark", row.path);
    this.armed = null;
    this.start(cx, this.conflictReq({ path: row.path, code: row.code, stages: row.stages, force }), "resolve", `Mark resolved: ${row.path}`, cf.markResolved);
  },

  unresolveClick(row, cx) {
    if (!this.screenNow() || ops.busy(this.snap.key)) return;
    this.armed = null;
    this.start(cx, this.conflictReq({ path: row.path, code: row.code, reuc: row.reuc }), "unresolve", `Back to unmerged: ${row.path}`, cf.unresolve);
  },

  markAgainClick(row, cx) {
    if (!this.screenNow() || ops.busy(this.snap.key)) return;
    const force = this.armedFor("again", row.path);
    this.armed = null;
    this.start(cx, this.conflictReq({ path: row.path, reuc: row.reuc, force }), "markAgain", `Mark again: ${row.path}`, cf.markAgain);
  },

  // A write over the file: when it was changed after git left it, asks first, and the write copies it.
  overwriteClick(row, extra, label, work, cx) {
    const snap = this.snap;
    if (!this.screenNow() || ops.busy(snap.key) || this.asking) return;
    const req = this.conflictReq({ path: row.path, code: row.code, stages: row.stages, ...extra });
    this.armed = null; this.note = null; this.asking = `${extra.op}-${row.path}`;
    cx.spawn(async (cx) => {
      try {
        const e = await cf.editedNow(req.root, req.path);
        if (!this.stillOn(snap)) return;
        if (e.there && e.edited) this.confirm = { ...cf.describeOverwrite(req, this.repoName(snap.root)), warnings: [], run: () => this.start(cx, { ...req, asked: true }, extra.op, label, work) };
        else this.start(cx, req, extra.op, label, work);
      } catch (x) { this.note = String(x?.message ?? x); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  sideClick(row, side, cx) {
    this.overwriteClick(row, { op: "side", side: side.stage, name: side.name, again: row.again }, `${side.gone ? "Delete, as in" : "Take"} ${side.name}: ${row.path}`, cf.takeSide, cx);
  },

  startOverClick(row, cx) {
    this.overwriteClick(row, { op: "startOver" }, `Start over with markers: ${row.path}`, cf.startOver, cx);
  },

  // The file in the space's Editor tab, at its first conflict marker.
  openConflict(row, cx) {
    const root = this.root, tab = this.tab();
    if (!root || !tab) return;
    cx.spawn(async (cx) => {
      const file = await exec("sh", ["-c", '[ -f "$1" ]', "file", row.path], { cwd: root }).catch(() => null);
      if (file?.code !== 0) { this.note = `${row.path} isn't a file on disk now: nothing to open. ${row.text}.`; return cx.notify(); }
      const m = (await cf.markersIn(root, [row.path]).catch(() => ({})))[row.path];
      const at = m?.find((x) => x.text[0] === "<")?.line ?? m?.[0]?.line ?? 1;
      openInEditor(this.space, { from: tab, place: this.place(), file: { path: `${root}/${row.path}`, on: null, select: { line: at, start: 0, end: 0 } } });
    });
  },

  continueClick(cx) {
    const snap = this.snap, s = this.screenNow();
    if (!snap || !s || this.asking) return;
    const force = this.armedFor("continue");
    this.armed = null; this.asking = "continue"; this.note = null;
    const started = ops.withLock(cx, snap.key, async (_lock, cx) => {
      try {
        const r = await cf.prepareContinue(snap, { force });
        if (!r.ok) {
          const list = r.list?.length ? `: ${r.list.slice(0, 8).join("; ")}${r.list.length > 8 ? ` and ${r.list.length - 8} more` : ""}` : "";
          this.note = `Not continued: ${r.why}${list}.${r.again ? " Mark again is in their rows." : ""}`;
          if (r.markers) this.armed = { kind: "continue", sig: s.sig, at: Date.now() };
          return;
        }
        if (!this.stillOn(snap)) return;
        const c = { ...cf.describeContinue(r.plan, this.repoName(snap.root)), warnings: [] };
        c.run = () => this.start(cx, r.plan, "continue", `Continue: ${r.plan.title}`, cf.continueOp);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  },

  // Abort or Skip: the confirmation names what goes; the write takes a snapshot of it first.
  endClick(action, cx) {
    const snap = this.snap, s = this.screenNow();
    if (!snap || !s || this.asking) return;
    const Label = action === "skip" ? "Skip" : "Abort";
    this.armed = null; this.asking = `end-${action}`; this.note = null;
    const started = ops.withLock(cx, snap.key, async (lock, cx) => {
      try {
        const r = await ab.prepareEnd(snap, action, lock);
        if (!r.ok) { this.note = `Not ${action === "skip" ? "skipped" : "aborted"}: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const c = { ...ab.describeEnd(r.plan, this.repoName(snap.root)), warnings: [] };
        c.run = () => this.start(cx, r.plan, "end", `${Label}: ${r.plan.title}`, ab.endOp);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  },

  copyCommand(cmd, cx) {
    cx.write_to_clipboard(cmd);
    this.copied = cmd;
    cx.spawn(async (cx) => { await cx.sleep(1500); if (this.copied === cmd) { this.copied = null; cx.notify(); } });
    cx.notify();
  },

  // ---- Drawing

  small(t, id, label, { tip = null, action = null, enabled = true, primary = false } = {}) {
    return div().id(id).h(24).px(9).flex().flex_none().items_center().rounded(5).text_size(12)
      .bg(!enabled ? t.raised : primary ? t.solid : t.raised).text_color(!enabled ? t.dim : primary ? t.solid_foreground : t.foreground)
      .border_1().border_color(t.border)
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .when(enabled && Boolean(action), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(this.act(action))).child(label);
  },

  pathLabel(t, path) {
    const parts = path.split("/"), name = parts.pop();
    return h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().flex_none().max_w(260).truncate().child(name));
  },

  conflictRow(t, row, free) {
    const open = row.key === this.focus, armed = this.armedFor("mark", row.path);
    const off = !free ? "Another git write is running in this repository: wait for it to finish" : row.unsaved ? UNSAVED : null;
    const busy = off ?? (this.asking ? "Wait for the question running now" : null), cut = (s) => s.length > 30 ? `${s.slice(0, 29)}...` : s;
    const sideTip = (x) => x.gone ? `No file, as ${x.name} deleted it: the file goes and the deletion is marked resolved` : `The version from ${x.name}: written over the file, with its mode, and marked resolved`;
    const copyTip = ". A change made after git left it is saved as a copy first";
    return v_flex().id(`conf-${row.path}`).flex_none().px(8).py(5).gap(3).rounded(6).when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .child(h_flex().gap(8).items_center()
        .child(div().w(18).flex_none().text_size(11).font_medium().text_color(t.ansi1).child(row.code))
        .child(h_flex().id(`conf-pick-${row.path}`).flex_1().min_w(0).cursor_pointer().on_click(this.act((_e, cx) => this.focusRow(row.key, cx))).child(this.pathLabel(t, row.path)))
        .when(row.open, (e) => e.child(this.small(t, `conf-open-${row.path}`, "Open", { tip: "Open it in the Editor tab at its first conflict marker", action: (_e, cx) => this.openConflict(row, cx) })))
        .when(row.mark, (e) => e.child(this.small(t, `conf-mark-${row.path}`, armed ? "Mark anyway" : "Mark resolved",
          { tip: off ?? (armed ? "Conflict markers are still in it: this marks it as it is" : "Mark it resolved as the file is now (git add)"), action: (_e, cx) => this.markClick(row, cx), enabled: !off }))))
      .child(div().pl(26).text_size(11.5).text_color(t.muted).child(row.text))
      .when(Boolean(row.note), (e) => e.child(div().pl(26).text_size(11.5).text_color(t.muted).child(row.note)))
      .when(Boolean(row.why), (e) => e.child(div().pl(26).text_size(11.5).text_color(t.blocked).child(row.why)))
      .when(Boolean(row.sides), (e) => e.child(h_flex().pl(26).gap(6).items_center().flex_wrap()
        .children(row.sides.map((x) => this.small(t, `conf-side${x.stage}-${row.path}`, `Take ${cut(x.name)}${x.gone ? " (deleted)" : ""}`,
          { tip: busy ?? `${sideTip(x)}${copyTip}`, action: (_e, cx) => this.sideClick(row, x, cx), enabled: !busy })))
        .when(row.again, (e) => e.child(this.small(t, `conf-again-${row.path}`, "Start over with markers",
          { tip: busy ?? `Write the conflict markers again, as git left them; it stays unmerged${copyTip}`, action: (_e, cx) => this.startOverClick(row, cx), enabled: !busy })))));
  },

  resolvedRow(t, row, free) {
    const open = row.key === this.focus, off = !free ? "Another git write is running in this repository: wait for it to finish" : row.unsaved ? UNSAVED : null;
    return v_flex().id(`res-${row.path}`).flex_none().px(8).py(5).gap(3).rounded(6).when(open, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .child(h_flex().gap(8).items_center()
        .child(div().w(18).flex_none().text_size(11).font_medium().text_color(t.ansi2).child("ok"))
        .child(h_flex().id(`res-pick-${row.path}`).flex_1().min_w(0).when(Boolean(row.row), (e) => e.cursor_pointer().on_click(this.act((_e, cx) => this.focusRow(row.key, cx)))).child(this.pathLabel(t, row.path)))
        .when(row.changed, (e) => e.child(this.small(t, `res-again-${row.path}`, this.armedFor("again", row.path) ? "Mark anyway" : "Mark again",
          { tip: off ?? "Changed after it was marked: the commit would take the marked version. Mark the file as it is now", action: (_e, cx) => this.markAgainClick(row, cx), enabled: !off })))
        .when(row.unresolve, (e) => e.child(this.small(t, `res-back-${row.path}`, "Back to unmerged",
          { tip: off ?? "Bring its conflict back: the file stays as it is, the stages come back", action: (_e, cx) => this.unresolveClick(row, cx), enabled: !off }))))
      .child(div().pl(26).text_size(11.5).text_color(row.changed ? t.blocked : t.muted).child(row.changed ? "Changed after it was marked resolved: the commit takes the marked version" : row.row ? row.text : `${row.text}. Now the same as HEAD`));
  },

  savedRow(t, item) {
    return v_flex().id(`saved-${item.ref}`).flex_none().px(8).py(5).gap(3).rounded(6).hover((s) => s.bg(t.hover))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().child(`${item.what}: snapshot ${ops.short(item.sha)}, ${item.paths.length} file(s)`))
        .child(this.small(t, `saved-copy-${item.ref}`, this.copied === item.restore ? "Copied" : "Copy command",
          { tip: `Brings these files back as they were: ${item.restore}`, action: (_e, cx) => this.copyCommand(item.restore, cx) })))
      .child(div().text_size(11.5).text_color(t.muted).truncate().child(cf.few(item.paths, 4)));
  },

  focusRow(key, cx) {
    this.focus = key; this.diffKey = null;
    cx.spawn(async (cx) => { await this.readDiff(); cx.notify(); });
    cx.notify();
  },

  section(t, title) {
    return div().flex_none().px(8).pt(8).pb(3).text_size(11.5).font_medium().text_color(t.dim).child(title);
  },

  conflictsColumn(t) {
    const s = this.screenNow(), snap = this.snap, free = !ops.busy(snap.key);
    const unsaved = unsavedIn(snap.root), asking = this.asking ? "Wait for the question running now" : null;
    const why = cf.continueWhy(s, { busy: !free, unsaved }) ?? asking;
    const skipWhy = ab.endWhy(s, "skip", { busy: !free, unsaved }) ?? asking, abortWhy = ab.endWhy(s, "abort", { busy: !free, unsaved }) ?? asking;
    const saved = backup.listOf(snap, s.id);
    const sides = s.kind === "none" ? null : `Left in a conflict: ${s.ours} (the current branch). Right: ${s.theirs} (coming in).`;
    const apply = s.kind === "none" ? this.applyNote() : null;
    const armed = this.armedFor("continue");
    return v_flex().w(440).flex_none().min_h(0).border_r(1).border_color(t.border)
      .child(v_flex().flex_none().px(12).py(9).gap(4).border_b(1).border_color(t.border).bg(t.blocked + "14")
        .child(div().font_semibold().text_size(13).child(s.title))
        .when(Boolean(s.origin), (e) => e.child(div().text_size(12).text_color(t.muted).child(s.origin)))
        .when(Boolean(sides), (e) => e.child(div().text_size(12).text_color(t.muted).child(sides)))
        .child(div().text_size(12).text_color(t.dim).child(`${s.conflicts.length} unmerged, ${s.resolved.length} resolved. Commit, push, branches, stash, discard, Undo, Amend and Reset wait until ${s.kind === "none" ? "nothing is unmerged" : "this is finished"}.`)))
      .child(div().flex_1().min_h(60).relative()
        .child(v_flex().id("git-conflicts").absolute().inset_0().overflow_y_scroll().p(6)
          .when(s.conflicts.length > 0, (e) => e.child(this.section(t, `Unmerged (${s.conflicts.length})`)).children(s.conflicts.slice(0, cf.ROWS).map((r) => this.conflictRow(t, r, free))))
          .when(s.resolved.length > 0, (e) => e.child(this.section(t, `Resolved (${s.resolved.length})`)).children(s.resolved.slice(0, cf.ROWS).map((r) => this.resolvedRow(t, r, free))))
          .when(s.others.length > 0, (e) => e.child(this.section(t, `Other changes (${s.others.length})`)).children(s.others.slice(0, cf.ROWS).map((r) => this.fileRow(t, r, { ticks: false }))))
          .when(saved.length > 0, (e) => e.child(this.section(t, `${s.kind === "none" ? "Saved while files are unmerged" : `Saved during this ${s.kind}`} (${saved.length})`)).children([...saved].reverse().map((x) => this.savedRow(t, x))))
          .when(s.paused && !s.conflicts.length, (e) => e.child(div().p(10).text_color(t.dim).child(s.dropped ? "Nothing to resolve: the commit before is not applied. Continue goes on without it." : "Nothing to resolve: the commit before is made. Continue applies the rest."))))
        .child(Scrollbar.vertical("git-conflicts").absolute().inset_0()))
      .child(v_flex().flex_none().p(12).gap(8).border_t(1).border_color(t.border)
        .when(s.kind !== "none", (e) => e.child(h_flex().gap(8).items_center()
          .child(this.button(t, "git-continue", this.asking === "continue" ? "Checking..." : armed ? "Continue anyway" : "Continue",
            { tip: why ?? (armed ? "Conflict markers are left in resolved files: they go into the commit as they are" : `Commit what is resolved and finish the ${s.kind}; asks first`), action: (_e, cx) => this.continueClick(cx), primary: true, enabled: !why }))
          .when(s.kind !== "merge", (e) => e.child(this.button(t, "git-skip", this.asking === "end-skip" ? "Checking..." : "Skip",
            { tip: skipWhy ?? `Drop ${s.stopped ? ops.short(s.stopped) : "this commit"} and apply the rest; asks first`, action: (_e, cx) => this.endClick("skip", cx), enabled: !skipWhy })))
          .child(this.button(t, "git-abort", this.asking === "end-abort" ? "Checking..." : "Abort",
            { tip: abortWhy ?? `Stop the ${s.kind} and put the branch and the files back as they were before it; asks first`, action: (_e, cx) => this.endClick("abort", cx), enabled: !abortWhy }))))
        .when(Boolean(why) && s.kind !== "none", (e) => e.child(div().text_size(11.5).text_color(t.dim).child(why)))
        .when(s.kind === "none", (e) => e.child(div().text_size(11.5).text_color(t.dim).child("No operation to finish: once nothing is unmerged, commit the files as usual.")))
        .when(Boolean(apply), (e) => e.child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(apply.abort ? t.muted : t.dim).child(apply.text))
          .when(apply.abort, (e) => e.child(this.button(t, "git-conflict-abort-apply", this.asking === "abort" ? "Reading..." : "Abort the apply",
            { action: (_e, cx) => this.abortClick(cx), enabled: free }))))));
  },

  // With no operation, after an apply of a stash here: {text, abort} - its Abort, or why it isn't offered.
  applyNote() {
    const snap = this.snap, m = snap ? ops.readMark(snap.gitDir) : null;
    if (m?.kind !== "apply" || !m.data?.after || m.head !== snap.head) return null;
    if (this.abortOffer()) return { abort: true, text: `Abort puts the files the apply of "${m.data.name}" changed back as they were; the entry stays in the list.` };
    const off = stash.abortOff(snap) ?? [];
    const why = m.data.blocked ? m.data.blocked : off.length ? `Abort of the apply of "${m.data.name}" isn't offered any more: ${off.slice(0, 4).join(", ")}${off.length > 4 ? ` and ${off.length - 4} more` : ""} changed since it (marking a file resolved counts).`
      : null;
    return why ? { abort: false, text: `${why} The stash entry is still in the list: nothing of it is lost.` } : null;
  },

  // In the Log view: the operation and the way to the screen.
  conflictBanner(t) {
    const s = this.screenNow();
    if (!s) return null;
    return h_flex().flex_none().px(12).py(8).gap(10).items_center().bg(t.blocked + "22").border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(12.5).child(`${s.title}: ${s.conflicts.length} unmerged. Finish or abort it in the Commit view; the writes here wait until then.`))
      .child(this.button(t, "git-conflict-show", "Show", { action: (_e, cx) => this.setView("commit", cx), primary: true }));
  },
};
