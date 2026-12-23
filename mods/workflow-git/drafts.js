// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { shared, setShared } from "herdr";

// One viewer per space. A reload drops the live owners but keeps their snapshots.
const live = new Map();
export const releaseViewer = space => live.delete(space);

const key = (file) => "workflowGit.draft." + file;
const snapshotsKey = (file) => "workflowGit.snapshots." + file;
const snapshots = (file) => shared(snapshotsKey(file)) ?? {};
const sameText = (a, b) => a.text === b.text && a.base === b.base;

function saved(file) {
  const value = shared(key(file));
  return Array.isArray(value) ? value : value ? [value] : [];
}

function writeSaved(file, list) {
  setShared(key(file), list.length ? list : null);
}

export function keep(file, draft) {
  const list = saved(file).filter(d => draft.pending || d.pending || d.origin !== draft.origin || !sameText(d, draft));
  writeSaved(file, [...list, draft]);
}

function writeSlot(file, slot, draft) {
  const next = { ...snapshots(file) };
  if (draft) next[slot] = draft;
  else delete next[slot];
  setShared(snapshotsKey(file), Object.keys(next).length ? next : null);
}

function currentDraft(edit) {
  const draft = { text: edit.state.value(), base: edit.original, at: Date.now() };
  if (edit.saving) {
    draft.writing = edit.writing;
    if (draft.text === draft.base) draft.base = edit.writing;
  }
  return draft;
}

export function snapshot(edit, slot) {
  if (!slot) return;
  if (!edit.dirty && !edit.saving) {
    clearSnapshot(edit, slot);
    return;
  }
  const old = snapshots(edit.file)[slot];
  edit.owner ??= Date.now() + "-" + Math.random().toString(36).slice(2);
  live.set(slot, edit.owner);
  const draft = currentDraft(edit);
  if (old && old.owner !== edit.owner) {
    keep(edit.file, { text: old.text, base: old.base, at: old.at, origin: slot });
  }
  if (old?.owner !== edit.owner || old.writing !== draft.writing || !sameText(old, draft)) {
    writeSlot(edit.file, slot, { ...draft, slot, owner: edit.owner });
  }
}

export function forgetMatchingHistory(file, slot, draft) {
  const history = saved(file);
  const rest = history.filter(d => d.origin !== slot || !sameText(d, draft));
  if (rest.length !== history.length) writeSaved(file, rest);
}

export function clearSnapshot(edit, slot) {
  if (live.get(slot) === edit.owner) releaseViewer(slot);
  if (edit.owner && snapshots(edit.file)[slot]?.owner === edit.owner) writeSlot(edit.file, slot, null);
}

export function closeDraft(edit, slot) {
  if (edit.dirty || edit.saving) {
    const draft = currentDraft(edit);
    forgetMatchingHistory(edit.file, slot, draft);
    if (edit.saving) draft.pending = edit.closedSave = edit.owner;
    keep(edit.file, draft);
  }
  clearSnapshot(edit, slot);
}

const inactive = d => live.get(d.slot) !== d.owner;

export function offered(file) {
  const slots = snapshots(file);
  const history = saved(file).filter(d => !slots[d.origin] || !sameText(slots[d.origin], d));
  return [...history, ...Object.values(slots).filter(inactive)].sort((a, b) => a.at - b.at);
}

export function take(file, shown) {
  if (!shown) return false;
  const matches = d => d.at === shown.at && d.owner === shown.owner && d.origin === shown.origin && d.pending === shown.pending && sameText(d, shown);
  if (!offered(file).some(matches)) return false;
  if (shown.slot) {
    forgetMatchingHistory(file, shown.slot, shown);
    writeSlot(file, shown.slot, null);
  } else {
    const list = [...saved(file)];
    list.splice(list.findIndex(matches), 1);
    writeSaved(file, list);
  }
  return true;
}

// The tab can close while its write is in flight.
export function finishClosedSave(file, pending, base) {
  const list = [...saved(file)], index = list.findIndex(d => d.pending === pending);
  if (index < 0) return;
  const draft = list[index];
  list.splice(index, 1);
  if (draft.text !== base) list.push({ text: draft.text, base, at: draft.at });
  writeSaved(file, list);
}

// Herdr can cancel the Save callback when it unloads a viewer after the write.
export function recoverSaved(file, disk) {
  for (const draft of Object.values(snapshots(file)).filter(inactive)) {
    forgetMatchingHistory(file, draft.slot, draft);
  }
  for (const draft of offered(file)) {
    if (draft.writing !== disk) continue;
    if (draft.slot) {
      if (draft.text !== disk) keep(file, { text: draft.text, base: disk, at: draft.at });
      writeSlot(file, draft.slot, null);
    } else if (draft.pending) finishClosedSave(file, draft.pending, disk);
  }
}
