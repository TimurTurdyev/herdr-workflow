// Discard in the Commit view: the menu of a file row, the confirmation, and Apply and Put back in the result.
// The methods go onto GitTab, like logView's, and use its state.
import { shared } from "herdr";
import * as ops from "./gitops.js";
import * as discard from "./discard.js";
import { popupMenu } from "./menu.js";

const listed = (r) => r.list?.length ? `: ${r.list.slice(0, 12).join(", ")}${r.list.length > 12 ? ` and ${r.list.length - 12} more` : ""}` : "";
const label = (r) => r.orig ? `${r.orig} -> ${r.path}` : r.path;

export const discardView = {
  discardCtx() {
    const snap = this.snap, rec = ops.updateRecord(this.space);
    return { snap, busy: snap ? ops.busy(snap.key) : false, updating: rec?.state === "running" && !ops.updateInterrupted(this.space), on: this.on };
  },
  discardWhyNow(rows) { return discard.discardWhy(rows, this.discardCtx()) ?? (this.asking ? "Wait for the question running now" : null); },

  // A right press on a row picks it; the same press reaches the tab after the row and says where the menu opens.
  fileMenuOpen(key, cx) {
    const row = this.snap?.rows.find((r) => r.key === key);
    if (this.confirm || !row || !discard.discardable(row)) return;
    this.handle.focus();
    this.menu = { root: this.root, file: key, at: null };
    cx.notify();
  },
  fileMenuItems() {
    const row = this.snap?.rows.find((r) => r.key === this.menu?.file);
    if (!row) return [];
    const ticked = this.ticked(), items = [{ id: "discard", label: "Discard changes", why: this.discardWhyNow([row]), danger: true, run: (cx) => this.discardClick([row], false, cx) }];
    if (ticked.length > 1 && ticked.some((r) => r.key === row.key))
      items.push({ id: "discard-ticked", label: `Discard ${ticked.length} ticked files`, why: this.discardWhyNow(ticked), danger: true, run: (cx) => this.discardClick(ticked, true, cx) });
    return items;
  },
  fileMenu(t) {
    const row = this.snap?.rows.find((r) => r.key === this.menu.file);
    return row ? popupMenu(t, { id: "git-file-menu", at: this.menu.at, size: this.tabSize, title: label(row), items: this.fileMenuItems(),
      close: () => { this.menu = null; }, wrap: (fn) => this.act(fn) }) : null;
  },

  // The checks that cost a process run here, on the click, under the repository's lock; then the confirmation.
  discardClick(rows, many, cx) {
    const snap = this.snap;
    this.menu = null;
    const why = discard.discardWhy(rows, this.discardCtx());
    if (why || this.asking) { if (why) this.note = why; return cx.notify(); }
    this.asking = "discard"; this.note = null;
    // Discard takes no blocks: a partly ticked file goes whole, and the confirmation says so.
    const parts = this.partialOf(rows);
    const whole = parts.length ? [{ warn: true, text: `${parts.map((x) => `${x.path}: the whole file, including ${x.left} unticked block(s)`).join("; ")}. Apply in the result brings it back.` }] : [];
    const started = ops.withLock(cx, snap.key, async (_lock, cx) => {
      try {
        const r = await discard.prepareDiscard(snap, rows, { many });
        if (!r.ok) { this.note = `Discard isn't available: ${r.why}${listed(r)}.`; return; }
        if (!this.stillOn(snap)) return;
        const p = r.plan, c = { ...discard.describeDiscard(p, this.repoName(snap.root), many), warnings: r.warnings };
        const n = p.tracked.length + p.loose.length;
        c.lines = [...whole, ...c.lines];
        if (c.tick?.with) c.tick.with.lines = [...whole, ...c.tick.with.lines];
        c.run = () => {
          const untracked = many ? Boolean(c.tick?.on) : p.loose.length > 0;
          this.start(cx, { ...p, untracked, anyway: r.warnings.length > 0 }, "discard", many ? `Discard ${untracked ? n : p.tracked.length} file(s)` : `Discard ${label(rows[0])}`, discard.discard);
        };
        this.confirm = c;
      } catch (err) { this.note = String(err?.message ?? err); }
      finally { this.asking = false; cx.notify(); }
    });
    if (!started) { this.asking = false; this.note = "Another git write is running in this repository: wait for it to finish."; }
    cx.notify();
  },

  // Apply of the entry a discard here saved: the stash's own Apply, with its confirmation.
  discardedOffer(rec) { return rec?.discarded && rec.root === this.root && rec.ok ? rec.discarded : null; },
  discardApplyClick(cx) {
    const e = this.discardedOffer(this.snap ? shared(this.snap.key) : null);
    if (e) this.applyClick(cx, false, e);
  },

  putBackOffer(rec) { return rec?.putBack && rec.root === this.root ? rec.putBack : null; },
  putBackClick(cx) {
    const snap = this.snap, p = this.putBackOffer(snap ? shared(snap.key) : null);
    if (!p) return;
    const why = discard.discardWhy(p.paths, this.discardCtx());
    if (why) { this.note = why; return cx.notify(); }
    this.start(cx, { ...p, root: snap.root, key: snap.key }, "putBack", `Put back ${p.paths.length} file(s)`, discard.putBack);
  },
};
