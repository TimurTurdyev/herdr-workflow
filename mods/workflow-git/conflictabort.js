// Abort and Skip of the conflicts screen: what they drop is named in the confirmation and saved in a snapshot before the command.
import * as ops from "./gitops.js";
import * as cf from "./conflicts.js";
import * as backup from "./backup.js";
import { unsavedIn, unsavedPlace, hasLazygit } from "./git.js";

const { read, text, lines, short, joined, SEP } = ops;
const { few, chunks, names, present, inTheWay } = cf;
const LOCALE = ["LC_ALL=en_US.UTF-8"];
const LEAVING = 200;
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const message = (e) => String(e?.message ?? e);
const Action = (action) => action === "skip" ? "Skip" : "Abort";

// Why Abort or Skip can't go on from these facts, or null: {why}.
function whyNot(f, action, unsaved) {
  if (!f?.kind || f.kind === "none") return { why: "there is no merge, cherry-pick or revert here" };
  if (action === "skip" && f.kind === "merge") return { why: "a merge has no Skip: Abort stops it" };
  const what = f.stopped ? short(f.stopped) : "the commit";
  if (action === "skip" && f.paused) return { why: f.dropped ? `nothing to skip: ${what} is not applied already, Continue goes on without it` : `nothing to skip: ${what} is committed already, Continue applies the rest` };
  if (unsaved.length) return { why: `unsaved edits in the ${unsavedPlace(unsaved)}: ${few(unsaved.map((u) => u.file), 4)}. Save or close them first` };
  return null;
}

// Why the button is closed, from the screen as read (the write asks again under the lock), or null.
export function endWhy(screen, action, { busy = false, unsaved = [] } = {}) {
  if (busy) return "Another git write is running in this repository: wait for it to finish";
  const w = whyNot(screen, action, unsaved);
  return w ? cap(w.why) : null;
}

// What the command resets and which of it nobody can make again by doing the operation once more:
// {rewinds, target, locked, work: [{path, unmerged, fresh, gone, loose}], staged, other, tree, index, raw, blocked}.
// git resets the index to target (reset --merge): a path whose index entry is the target's keeps its file.
async function reach(snap, kind, action, git) {
  const root = snap.root, o = snap.op ?? {}, seq = action === "abort" && kind !== "merge" && Boolean(o.seqHead);
  // An abort of a sequence after HEAD moved outside it only ends it: git rewinds nothing.
  const rewinds = !seq || (await cf.firstLine(root, null, snap.gitDir, "sequencer/abort-safety")) === snap.head;
  const target = seq ? o.seqHead : snap.head;
  const none = { rewinds, target, locked: [], work: [], staged: [], other: 0, tree: null, index: null, blocked: [] };
  if (!rewinds) return none;
  const st = await names(root, ["diff", "--cached", "-z", "--name-status", "--no-renames", target, "--"]);
  const pairs = Array.from({ length: st.length / 2 }, (_, i) => [st[2 * i], st[2 * i + 1]]);
  const cached = new Set(pairs.map((x) => x[1])), notIndexed = new Set(pairs.filter((x) => x[0] === "D").map((x) => x[1]));
  const unmerged = new Set(snap.rows.filter((r) => r.kind === "conflict").map((r) => r.path));
  const affected = new Set([...cached, ...unmerged]);
  const unstaged = new Set(await names(root, ["diff", "-z", "--name-only", "--no-renames", "--"]));
  // Staged, then changed on disk: git refuses to reset such a file ("not uptodate") and changes nothing.
  const locked = [...unstaged].filter((p) => cached.has(p) && !unmerged.has(p)).sort();
  const other = [...unstaged].filter((p) => !affected.has(p)).length;
  const inTarget = await present(root, target, [...affected]);
  // Only where the index doesn't hold the file as it is can something git doesn't track be in the way.
  const { loose, blocked } = await inTheWay(root, [...affected].filter((p) => inTarget.has(p) && (notIndexed.has(p) || unstaged.has(p) || unmerged.has(p))), notIndexed);
  if (blocked.length) return { ...none, blocked };
  // What git made itself (the automatic merge, or HEAD) comes back by doing it again; the rest is work.
  const stopped = Boolean(o.merge?.length || o.pick || o.revert);
  const base = (stopped && text(await read(root, null, ["rev-parse", "--verify", "-q", "AUTO_MERGE^{tree}"]))) || snap.head;
  // A staged version git didn't make goes when the disk is staged over it: the snapshot keeps it too.
  const staged = [];
  for (const b of chunks(locked)) staged.push(...await names(root, ["--literal-pathspecs", "diff", "--cached", "-z", "--name-only", "--no-renames", base, "--", ...b]));
  staged.sort();
  // A file the filters wouldn't give back goes in byte for byte, so an edit only in what the clean filter strips shows as one.
  const { tree, index, raw } = await backup.filesTree(root, snap.gitDir, git, { loose, index: staged.length > 0, unmerged: [...unmerged], bytes: [...affected] });
  const changed = new Set(await names(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", base, tree, "--"]));
  const maybe = [...affected].filter((p) => changed.has(p)).sort();
  const inTree = await present(root, tree, maybe), isLoose = new Set(loose);
  // Missing both now and after: nothing to lose, and a restore of a path in neither fails as a whole.
  const work = maybe.filter((p) => inTree.has(p) || inTarget.has(p))
    .map((path) => ({ path, unmerged: unmerged.has(path), fresh: !inTarget.has(path), gone: !inTree.has(path), loose: isLoose.has(path) }));
  return { rewinds, target, locked, work, staged, other, tree, index, raw, blocked: [] };
}

const blockedWhy = (paths) => `in the way of what git puts back: ${few(paths)} (a folder where a file goes, or a file where a folder goes). git deletes ignored files there without asking: move what is there away first`;

const gitOf = (path, root, lock) => (env, args) => ops.gitw(path, root, args, lock, undefined, [...env, ...LOCALE]);

// The confirmation of Abort or Skip, under the lock of the click: {ok, why, plan}.
export async function prepareEnd(snap, action, lock) {
  const f = await cf.opFacts(snap), w = whyNot(f, action, unsavedIn(snap.root));
  if (w) return { ok: false, ...w };
  if (cf.seqWhy(snap)) return { ok: false, why: cf.seqWhy(snap) };
  if (!snap.head) return { ok: false, why: "HEAD has no commit yet" };
  const r = await reach(snap, f.kind, action, gitOf(await ops.loginPath(), snap.root, lock));
  if (r.blocked.length) return { ok: false, why: blockedWhy(r.blocked) };
  const rest = action === "skip" ? await cf.restWhy(snap, f, true) : null;
  if (rest) return { ok: false, why: rest };
  const stash = f.kind === "merge" && action === "abort" ? await cf.firstLine(snap.root, null, snap.gitDir, "MERGE_AUTOSTASH") : null;
  let leaving = [], back = null;
  if (r.rewinds && r.target !== snap.head) {
    const l = await read(snap.root, null, ["log", "--no-show-signature", `--format=%H${SEP}%s`, "-n", String(LEAVING + 1), `${r.target}..${snap.head}`, "--"]);
    if (l.code !== 0) return { ok: false, why: `the commits it takes off the branch can't be read: ${joined(l)}` };
    leaving = lines(l.stdout).map((x) => x.split(SEP));
    back = text(await read(snap.root, null, ["log", "-1", "--no-show-signature", "--format=%s", r.target, "--"]));
  }
  const mark = ops.readMark(snap.gitDir), here = Boolean(mark && mark.kind === f.kind && mark.head === snap.head);
  return { ok: true, plan: { root: snap.root, key: snap.key, common: snap.common, gitDir: snap.gitDir, sig: cf.opSig(snap), id: cf.opId(snap), action, kind: f.kind,
    title: f.title, head: snap.head, branch: snap.branch, stopped: f.stopped, subject: f.subject, more: f.more, paused: f.paused, seq: Boolean(snap.op?.seqHead), here,
    rewinds: r.rewinds, target: r.target, back, locked: r.locked, work: r.work, staged: r.staged, other: r.other, autostash: /^[0-9a-f]{40,64}$/.test(stash ?? "") ? stash : null, leaving: leaving.slice(0, LEAVING), leavingMore: leaving.length > LEAVING } };
}

const itemOf = (x) => `${x.loose ? "untracked file" : x.unmerged ? "edited" : x.fresh ? "removed from disk" : x.gone ? "comes back" : "changed"}`.padEnd(18) + x.path;

export function describeEnd(p, repoName) {
  const out = [], where = p.branch ?? "the detached HEAD", what = p.stopped ? `${short(p.stopped)} ${p.subject ?? ""}`.trim() : "the commit";
  if (p.action === "skip") {
    out.push(`Drops ${what}: what it changed in the files and the index goes, and the commit won't be on ${where}.`);
    out.push(p.more ? `Then applies the rest, ${p.more} commit(s), one at a time; it stops again on a conflict. The commits already made stay.`
      : `The ${p.kind} ends there${p.seq ? "; the commits already made stay" : ""}.`);
  } else if (!p.rewinds) {
    out.push({ warn: true, text: `HEAD moved after the ${p.kind}'s last step (a commit or reset outside it), so git won't rewind: Abort only ends the ${p.kind}. The commits and the files stay as they are.` });
    if (p.more) out.push(`The ${p.more} commit(s) still to go won't be applied.`);
  } else if (p.target !== p.head) {
    out.push(`Stops the ${p.kind} and puts ${where} back where it was before it: ${short(p.target)} ${p.back ?? ""}`.trim() + ". The files go back as they are there.");
    if (p.leaving.length) out.push({ warn: true, text: `${p.leaving.length}${p.leavingMore ? "+" : ""} commit(s) it made leave ${where}: listed below. To bring them back after it: git merge --ff-only ${short(p.head)}` });
  } else out.push(`Stops the ${p.kind}: ${where} stays at ${short(p.head)}, and the files go back as they are there.`);
  const staged = p.staged ?? [], back = p.work.filter((x) => x.gone).map((x) => x.path), one = back.length === 1;
  if (staged.length || back.length < p.work.length) out.push({ warn: true, text: `It drops the work below. A snapshot of it is saved first, and the result shows the command that brings it back.` });
  if (back.length) out.push({ warn: true, text: `Deleted here, ${few(back)} come${one ? "s" : ""} back: no snapshot deletes ${one ? "it" : "them"} again, do it by hand after.` });
  if (!p.work.length && !staged.length && p.rewinds) out.push("Nothing in the files is lost: what it drops git made itself, and doing the operation again makes it again.");
  if (p.locked.length) out.push({ warn: true, text: `Staged, then changed: ${few(p.locked)}. git would refuse to drop them, so they are staged as they are now first.${staged.length ? ` What was staged in ${few(staged)} isn't what the ${p.kind} made: the snapshot keeps it, and its command stages it again.` : ""}` });
  if (p.autostash) out.push({ warn: true, text: `Before the merge git stashed the edits there were (autostash ${short(p.autostash)}): after the abort it applies them again, and if they don't apply cleanly they stay in the stash list.` });
  if (p.rewinds && p.other) out.push(`Changes in ${p.other} other file(s) that aren't staged stay as they are.`);
  if (!p.here) out.push({ warn: true, text: `This ${p.kind} wasn't started here (a terminal${hasLazygit() ? ", lazygit" : ""} or an agent): check that it is the one you mean.` });
  if (p.action === "skip" && p.more) out.push({ warn: true, text: "The commits after it that apply cleanly git makes without the pre-commit and commit-msg hooks." });
  const list = [...p.work.map((x) => ({ text: itemOf(x), other: x.unmerged || x.fresh })), ...staged.map((path) => ({ text: `${"staged version".padEnd(18)}${path}` })), ...p.leaving.map(([sha, subj]) => ({ text: `${"leaves the branch".padEnd(18)}${short(sha)} ${subj}` }))];
  return { title: `${repoName}: ${p.action} - ${p.title}`, ok: Action(p.action), danger: true, lines: out,
    listTitle: list.length ? "What goes:" : null, list: list.slice(0, 200), more: Math.max(0, list.length - 200) };
}

// Paths whose place in the plan isn't the one the confirmation showed.
const moved = (was, now) => [...new Set([...was, ...now])].filter((p) => was.includes(p) !== now.includes(p)).sort();

export async function endOp(req, lock) {
  const root = req.root, label = req.action === "skip" ? "Not skipped" : "Not aborted";
  const no = (output, extra = {}) => ({ ok: false, title: `${label}: ${req.title}`, output, ...extra });
  const a = await cf.lookAgain(req);
  if (a.why) return no(`${cap(a.why)}.`, { moved: a.moved });
  const now = { ...a.now, key: req.key }, f = await cf.opFacts(now), w = whyNot(f, req.action, unsavedIn(root));
  if (w) return no(`${cap(w.why)}.`);
  const path = await ops.loginPath(), git = gitOf(path, root, lock);
  let r;
  try { r = await reach(now, f.kind, req.action, git); }
  catch (e) { return no(`What it would drop can't be read now: ${message(e)}. Nothing was done.`); }
  if (r.blocked.length) return no(`${cap(blockedWhy(r.blocked))}.`, { moved: true });
  const rest = req.action === "skip" ? await cf.restWhy(now, f, true) : null;
  if (rest) return no(`${cap(rest)}.`, { moved: true });
  if (r.rewinds !== req.rewinds || r.target !== req.target) return no("Where it goes back to changed after you confirmed. Look again.", { moved: true });
  const off = [...moved(req.work.map((x) => x.path), r.work.map((x) => x.path)), ...moved(req.locked, r.locked), ...moved(req.staged ?? [], r.staged)];
  if (off.length) return no(`What it drops changed after you confirmed: ${few([...new Set(off)])}. Look again.`, { moved: true });
  let saved = null;
  const keep = r.work.filter((x) => !x.gone).map((x) => x.path);
  if (keep.length || r.staged.length) {
    const message_ = `Herdr: before ${Action(req.action)} - ${req.title}`;
    try { saved = await backup.save(root, git, { tree: r.tree, index: r.staged.length ? r.index : null, head: now.head, message: message_, paths: keep, staged: r.staged, raw: r.raw, at: { common: req.common, gitDir: req.gitDir, id: req.id },
      what: `Before ${Action(req.action)}${req.action === "skip" && req.stopped ? ` of ${short(req.stopped)}` : ""}` }); }
    catch (e) { return no(`The snapshot of what it drops couldn't be made: ${message(e)}. Nothing was done.`); }
  }
  const kept = saved ? ` The snapshot ${short(saved.sha)} is saved: ${saved.restore}` : "";
  if (r.locked.length) {
    const s = await ops.gitw(path, root, ["--literal-pathspecs", "add", "-A", "--", ...r.locked], lock, undefined, LOCALE);
    if (s.code !== 0) return { ok: false, state: "failed", title: `${label}: ${req.title}`, hint: `Staging ${few(r.locked)} failed, so nothing more was done.${kept}`, output: joined(s), restore: saved?.restore ?? null };
  }
  let res = null, error = null;
  try { res = await ops.gitw(path, root, [req.kind, `--${req.action}`], lock, undefined, ["GIT_EDITOR=true", ...LOCALE]); }
  catch (e) { error = message(e); }
  const after = await ops.snapshot(root, null).catch(() => null);
  return endOutcome(req, now, after, { code: res?.code ?? null, output: res ? joined(res) : "", error, saved, staged: r.locked });
}

// What became of the edits git stashed before the merge (autostash): applied again, or left in the stash list.
async function stashed(root, sha) {
  const r = await read(root, null, ["stash", "list", "--format=%H"]);
  if (r.code !== 0) return `If the edits git stashed before the merge (autostash ${short(sha)}) didn't apply again, they are in the stash list: see git's words below.`;
  return lines(r.stdout).includes(sha) ? `The edits git stashed before the merge didn't apply again: they stay in the stash list (autostash ${short(sha)}), git's words are below.`
    : "git applied again the edits it had stashed before the merge.";
}

// Which of the ends the state shows: aborted, skipped (finished, stopped again, next refused), refused by git, unknown.
export async function endOutcome(req, before, after, { code, output, error, saved = null, staged = [] }) {
  const kind = req.kind, Kind = cap(kind), where = req.branch ?? "the detached HEAD", skip = req.action === "skip";
  const back = saved ? ` To bring back what it dropped: ${saved.restore}` : "";
  const end = (r) => ({ ...r, hint: `${r.hint ?? ""}${back}`.trim(), output: r.output ?? output, restore: saved?.restore ?? null, backup: saved?.ref ?? null });
  const unknown = `${Kind} ${skip ? "skip" : "abort"}: outcome unknown`;
  if (!after) return end({ ok: false, state: "unknown", title: unknown, hint: `The repository can't be read now.${error ? ` The command was cut off: ${error}.` : ""}` });
  if (error) return end({ ok: false, state: "unknown", title: unknown, hint: `The command was cut off (${error}): what it did is unknown. ${cf.seenNow(after, before)}` });
  const unmerged = after.rows.filter((r) => r.kind === "conflict"), nowKind = cf.opKind(after), what = req.stopped ? short(req.stopped) : "the commit";
  const quiet = code ? output : "";
  if (cf.opSig(after) === req.sig) {
    const also = staged.length ? `, except that ${few(staged)} ${staged.length === 1 ? "is" : "are"} staged now` : "";
    const kept = saved ? ` The snapshot made before it stays: ${saved.restore}` : "";
    return { ...end({ ok: false, state: "failed", title: `${skip ? "Not skipped" : "Not aborted"}: ${output ? "git refused" : `git refused (exit ${code})`}` }), hint: `Nothing changed${also}.${kept}` };
  }
  if (!skip && !after.stop && !unmerged.length) {
    if (!req.rewinds && after.head === before.head)
      return end({ ok: true, title: `${Kind} ended: ${where} stays at ${short(after.head)}`, hint: `HEAD had moved after its last step, so git didn't rewind: the commits and the files are as they were.${req.more ? ` The ${req.more} commit(s) still to go weren't applied.` : ""}` });
    if (req.rewinds && after.head === req.target) {
      const left = req.leaving.length ? ` ${req.leaving.length}${req.leavingMore ? "+" : ""} commit(s) it made left ${where}: git merge --ff-only ${short(before.head)} brings them back.` : "";
      return end({ ok: true, title: req.target === before.head ? `${Kind} aborted: ${where} stays at ${short(after.head)}` : `${Kind} aborted: ${where} is back at ${short(after.head)}`,
        hint: `${req.autostash ? await stashed(after.root, req.autostash) : "The files are as they were before it."}${left}` });
    }
  }
  if (skip) {
    const lead = `Skipped ${what}. `;
    if (!after.stop && !unmerged.length) {
      const n = before.head === after.head ? "0" : text(await read(after.root, null, ["rev-list", "--count", `${before.head}..${after.head}`]));
      return end({ ok: true, title: req.more ? `Skipped ${what}; the ${kind} finished: ${n || "?"} more commit(s) on ${where}` : `Skipped ${what}: the ${kind} is over`,
        hint: `${where} is at ${short(after.head)}.`, output: quiet });
    }
    if (nowKind === kind) {
      const stoppedNow = kind === "cherry-pick" ? after.op?.pick : after.op?.revert;
      if (stoppedNow && stoppedNow !== req.stopped) return end(await cf.nextStop(after, stoppedNow, lead, where, output));
      const refused = stoppedNow ? null : await cf.refusedNext(after, req.stopped, lead, where, output);
      if (refused) return end(refused);
    }
  }
  return end({ ok: false, state: "unknown", title: `${Kind} ${skip ? "skip" : "abort"}: outcome unclear`, hint: `${cf.seenNow(after, before)} Look before doing more.` });
}
