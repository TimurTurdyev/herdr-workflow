// The menu of a commit in the Log view and the Amend mode of the Commit view; Redo, Undo amend and the old Undo in the
// result. The methods go onto GitTab, like logView's, and use its state.
import { div } from "gpui-kit";
import { v_flex, h_flex, Textarea } from "gpui-base";
import { shared } from "herdr";
import * as ops from "./gitops.js";
import { stopWhy, UNMERGED_WHY, SCREEN_STOPS, elsewhere } from "./git.js";
import * as ce from "./commitedit.js";
import { popupMenu } from "./menu.js";

const short = ops.short;
const MACHINE = "This place is on another machine: the Git tab writes only on this computer";

export const commitView = {
  commitCtx() {
    const snap = this.snap, rec = ops.updateRecord(this.space);
    return { snap, busy: snap ? ops.busy(snap.key) : false, updating: rec?.state === "running" && !ops.updateInterrupted(this.space) };
  },

  // The last commit of the current branch: Undo and Amend are only for it.
  lastCommitRow(row) {
    const s = this.snap;
    return Boolean(s?.branch) && s.root === this.root && row.sha === s.head && row.parents.length === 1;
  },

  // Why the menu item can't be used now, from what is known without git, or null. action: create | undo | amend.
  rowWhy(action, row) {
    const { snap, busy, updating } = this.commitCtx();
    if (this.on) return MACHINE;
    if (!snap) return "Loading...";
    if (busy) return "Another git write is running in this repository: wait for it to finish";
    if (updating) return "Update all is running in this space: wait for it to finish";
    if (snap.stop) return stopWhy(snap.stop);
    if (this.asking) return "Wait for the question running now";
    if (action === "create") return null;
    if (snap.rows.some((r) => r.kind === "conflict")) return UNMERGED_WHY;
    const s = this.serverNow(snap.root, snap.branch, row.sha);
    return s?.why ? `Not for this commit: ${s.why}` : null;
  },

  // Whether the tip of the current branch may be on a server, asked again only when the refs or the pushes from here change.
  async serverLook(root, snap, refs) {
    if (!snap?.branch || !snap.head) return;
    const id = JSON.stringify([root, snap.branch, snap.head, refs, ops.pushRecord(snap.key, snap.branch)]);
    if (this.tipServer?.id === id) return;
    const why = await ops.serverWhy(root, snap.key, snap.branch, snap.head);
    this.tipServer = { id, root, branch: snap.branch, sha: snap.head, why };
  },
  serverNow(root, branch, sha) {
    const s = this.tipServer;
    return s && s.root === root && s.branch === branch && s.sha === sha ? s : null;
  },

  // ---- The menu of a log row

  // A right press on a commit picks it; the same press reaches the tab after the row and says where the menu opens.
  commitMenuOpen(key, cx) {
    const L = this.logState();
    if (!L || this.confirm || !L.rows.some((r) => r.sha === key)) return;
    this.logSelect(key, cx);
    this.handle.focus();
    this.menu = { root: L.root, commit: key, at: null };
    cx.notify();
  },
  commitMenuItems() {
    const row = this.logState()?.rows.find((r) => r.sha === this.menu?.commit);
    if (!row) return [];
    const sel = { kind: "commit", sha: row.sha, ref: row.sha, label: `commit ${short(row.sha)}` };
    const items = [
      { id: "copy", label: "Copy hash", why: null, run: (cx) => this.copySha(row.sha, cx) },
      { id: "new", label: "New branch from here...", why: this.rowWhy("create", row), run: (cx) => this.branchEditClick("create", cx, sel) },
    ];
    if (this.lastCommitRow(row)) items.push({ sep: true },
      { id: "undo", label: "Undo commit...", why: this.rowWhy("undo", row), run: (cx) => this.undoCommitClick(row.sha, cx) },
      { id: "amend", label: "Amend...", why: this.rowWhy("amend", row), run: (cx) => this.amendStartClick(row.sha, cx) });
    return items;
  },
  commitMenu(t) {
    const row = this.logState()?.rows.find((r) => r.sha === this.menu.commit);
    return row ? popupMenu(t, { id: "git-commit-menu", at: this.menu.at, size: this.tabSize, title: `${short(row.sha)}  ${row.subject}`, items: this.commitMenuItems(),
      close: () => { this.menu = null; }, wrap: (fn) => this.act(fn) }) : null;
  },

  undoCommitClick(sha, cx) {
    const snap = this.snap, row = this.logState()?.rows.find((r) => r.sha === sha);
    this.menu = null;
    const why = row ? this.rowWhy("undo", row) : "The commit isn't in the log any more";
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = "undo"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await ce.prepareUndo(snap, sha);
        if (!r.ok) { this.note = `Undo isn't available: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const p = r.plan, c = { ...ce.describeUndo(p, this.repoName(snap.root)), warnings: r.warnings };
        c.run = () => this.start(cx, { ...p, anyway: r.warnings.length > 0 }, "undoCommit", `Undo ${short(sha)}`, ce.undoCommit);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  // ---- Writes whose button is their own confirmation: asked only while an agent works here, then "... anyway"

  quickWrite(cx, req, op, label, work, lines) {
    const snap = this.snap;
    cx.spawn(async (cx) => {
      const a = await ops.agentsIn(req.root);
      if (!a.length) return this.start(cx, { ...req, anyway: false }, op, label, work);
      if (!this.stillOn(snap)) return cx.notify();
      const warnings = [{ agents: true, text: `An agent is working in this repository: ${a.map((x) => `${x.tab} (${x.status})`).join(", ")}. It may change files or commit while this runs.` }];
      this.confirm = { title: `${this.repoName(req.root)}: ${label}`, ok: label, warnings, lines, run: () => this.start(cx, { ...req, anyway: true }, op, label, work) };
      cx.notify();
    });
  },

  undoClick(cx) {
    const c = this.undo, snap = this.snap;
    if (!c || !snap) return;
    this.quickWrite(cx, { root: snap.root, key: snap.key, common: snap.common, branch: c.branch, sha: c.sha, parent: c.parent }, "undo", "Undo commit", ce.undoCommit,
      [`${c.branch} goes back to ${short(c.parent)}; the commit's changes stay in the files and in the index.`]);
  },

  redoOffer(rec) { return rec?.undone && rec.root === this.root ? rec.undone : null; },
  redoClick(cx) {
    const snap = this.snap, u = this.redoOffer(snap ? shared(snap.key) : null);
    if (!u) return;
    this.quickWrite(cx, { root: snap.root, key: snap.key, common: snap.common, branch: u.branch, sha: u.sha, parent: u.parent, commit: u.commit }, "redo", "Redo", ce.redo,
      [`${u.branch ?? "The detached HEAD"} goes back to ${short(u.sha)}; the files and the index stay as they are.`]);
  },

  amendBackOffer(rec) { return rec?.amended && rec.root === this.root ? rec.amended : null; },
  undoAmendClick(cx) {
    const snap = this.snap, a = this.amendBackOffer(snap ? shared(snap.key) : null);
    if (!a) return;
    this.quickWrite(cx, { root: snap.root, key: snap.key, common: snap.common, branch: a.branch, old: a.old, new: a.new, commit: a.commit }, "undoAmend", "Undo amend", ce.undoAmend,
      [`${a.branch} goes back to ${short(a.old)}. The files and the index stay as they are: what the amend added stays staged.`]);
  },

  // ---- Amend mode: per repository, its own message, ticks (none at first) and target

  amendMode(root = this.root) { return root ? this.amends.get(root) ?? null : null; },

  amendStartClick(sha, cx) {
    const snap = this.snap, row = this.logState()?.rows.find((r) => r.sha === sha);
    this.menu = null;
    const why = row ? this.rowWhy("amend", row) : "The commit isn't in the log any more";
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    const was = this.amendMode(snap.root);
    if (was?.target.sha === sha) { this.setView("commit", cx); this.amendText.focus(); return; }
    this.asking = "amend"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await ce.prepareAmend(snap, sha);
        if (!r.ok) { this.note = `Amend isn't available: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        this.amends.set(snap.root, { target: r.target, ticked: new Set(), text: r.target.message });
        this.amendText.set_value(r.target.message);
        this.setView("commit", cx);
        this.amendText.focus();
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  amendExit(cx) {
    if (this.root) this.amends.delete(this.root);
    this.amendText.set_value("");
    this.handle.focus();
    cx.notify();
  },

  // Why Amend can't be clicked now, or null. The mode never ends by itself: a moved branch only disables it.
  amendWhy() {
    const m = this.amendMode(), s = this.snap, t = m?.target;
    if (!m) return null;
    if (this.on) return MACHINE;
    if (!s) return "Loading...";
    if (s.common !== t.common) return "Another repository is at this path now: leave Amend (x)";
    if (s.stop) return `A ${s.stop} started: Amend waits until it is finished or aborted (${SCREEN_STOPS.includes(s.stop) ? "the Commit view" : elsewhere()}), or leave Amend (x)`;
    if (!s.branch) return "HEAD isn't on a branch now (detached): leave Amend (x)";
    if (s.branch !== t.branch) return `The branch changed: ${t.branch} -> ${s.branch}. Leave Amend (x)`;
    if (s.head !== t.sha) return `The branch moved: ${short(t.sha)} -> ${short(s.head)}. Leave Amend (x), then Amend the new tip if you want`;
    if (s.rows.some((r) => r.kind === "conflict")) return UNMERGED_WHY;
    const srv = this.serverNow(s.root, t.branch, t.sha);
    if (srv?.why) return `Not for this commit any more: ${srv.why}. Leave Amend (x)`;
    const { busy, updating } = this.commitCtx();
    if (busy) return "Another git write is running in this repository: wait for it to finish";
    if (updating) return "Update all is running in this space: wait for it to finish";
    const ticked = this.ticked(), text = ops.tidy(this.amendText.value());
    if (!text) return "Write a message";
    if (!ticked.length && text === ops.tidy(t.message)) return "Nothing to change: tick files to add, or edit the message";
    const clash = ops.renameClash(ticked, s.rows);
    if (clash) return clash;
    if (this.asking) return "Wait for the question running now";
    return null;
  },

  // The checks that cost a process run on the click; then the confirmation, bound to the ticked files as they are now.
  amendClick(cx) {
    const m = this.amendMode(), snap = this.snap;
    if (!m) return;
    const why = this.amendWhy();
    if (why) { this.note = why; return cx.notify(); }
    const rows = this.ticked(), text = this.amendText.value();
    this.asking = "amend"; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await ce.prepareAmendRun(snap, m.target, rows, text);
        if (!r.ok) { this.note = `Not amended: ${r.why}.`; return; }
        if (!this.stillOn(snap)) return;
        const p = r.plan, c = { ...ce.describeAmend(p, this.repoName(snap.root)), warnings: r.warnings };
        c.run = () => this.start(cx, { ...p, anyway: r.warnings.some((w) => w.agents) }, "amend", `Amend ${short(p.sha)}`, ce.amend);
        this.confirm = c;
      } catch (e) { this.note = String(e?.message ?? e); }
      finally { this.asking = false; cx.notify(); }
    });
    cx.notify();
  },

  // The bottom of the Commit view in the mode: what is amended, its message, Amend.
  amendBlock(t, field, stash) {
    const m = this.amendMode(), why = this.amendWhy(), busy = ops.busy(this.snap.key);
    return v_flex().flex_none().p(12).gap(8).border_t(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().child(`Amend ${short(m.target.sha)}  ${m.target.subject}`))
        .child(this.icon(t, "git-amend-exit", "close.svg", "Leave Amend: back to Commit, with your draft as it was", (_e, cx) => this.amendExit(cx))))
      .child(div().text_size(11.5).text_color(t.dim).child("Ticked files go into the commit as they are on disk; none is ticked at first. The field is the whole message."))
      .child(field(Textarea.new(this.amendText).w_full().text_size(12.5)))
      .child(h_flex().gap(8).items_center()
        .child(this.button(t, "git-amend", this.asking === "amend" ? "Reading..." : "Amend", { tip: why ?? "Replace the commit with one of the ticked files and this message, after a confirmation (Cmd+Enter)",
          action: (_e, cx) => this.amendClick(cx), primary: true, enabled: !why && !busy }))
        .child(div().flex_1())
        .child(stash))
      .when(Boolean(why), (e) => e.child(div().text_size(11.5).text_color(t.dim).child(why)));
  },
};
