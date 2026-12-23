// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// What the panel reads about a repository besides history: a stopped rebase or merge, and unsaved File edits in it.
import { exec, shared, panes, spaces } from "herdr";
import { unsavedInEditors } from "./editor-tab.js";

// What a stopped rebase, merge, cherry-pick, revert, am or a bisect leaves in the worktree's git dir.
// sequencer/todo: a cherry-pick or revert of several commits, still going after a plain commit on a conflict.
const STOPS = { "rebase-apply/applying": "am", "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert",
  BISECT_LOG: "bisect", "sequencer/todo": "cherry-pick or revert" };
// Then what the operation stands on: MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, sequencer/todo and its start, and a hash of the sequence's todo, opts and abort-safety ("unread" when one can't be read).
const IDS = `g=$(cd "$(git rev-parse --git-dir)" && pwd -P) && c=$(cd "$(git rev-parse --git-common-dir)" && pwd -P) || exit 1
printf '%s\\n%s\\n' "$g" "$c"
st=; for s in ${Object.keys(STOPS).join(" ")}; do if [ -e "$g/$s" ]; then st=$s; break; fi; done
printf '%s\\n' "$st"
for h in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD sequencer/head; do [ -f "$g/$h" ] && tr '\\n' ' ' < "$g/$h"; printf '\\n'; done
q="$g/sequencer"; t="$q/todo"
if [ -s "$t" ]; then printf '%s\\t%s\\n' "$(grep -cv '^#\\|^$' "$t" 2>/dev/null)" "$(grep -v '^#\\|^$' "$t" 2>/dev/null | head -n 1)"; else printf '\\n'; fi
sq=
if [ -d "$q" ]; then
  [ -r "$q" ] && [ -x "$q" ] || sq=unread
  all=
  for f in todo opts abort-safety; do
    [ -z "$sq" ] || break
    [ -e "$q/$f" ] || [ -L "$q/$f" ] || continue
    x=$(cat "$q/$f" 2>/dev/null) || sq=unread
    all="$all$f \${#x}
$x
"
  done
  [ -n "$sq" ] || sq=$(printf '%s' "$all" | git hash-object --stdin 2>/dev/null) || sq=unread
fi
printf '%s\\n' "$sq"`;

// lazygit's buttons and advice show only where it is set up (launch.js checks); without it, a terminal.
export const LAZYGIT = "workflowGit.lazygit";
export const hasLazygit = () => shared(LAZYGIT) === true;
export const elsewhere = () => hasLazygit() ? "lazygit" : "a terminal";
export const upstreamHow = () => hasLazygit() ? "in lazygit (Branches, u)" : "in a terminal (git branch --set-upstream-to)";

// Writes refused while an operation is going; a rebase, am and bisect are for lazygit or a terminal.
export const SCREEN_STOPS = ["merge", "cherry-pick", "revert", "cherry-pick or revert"];
export const stopWhy = (stop) => `A ${stop} is in progress here: finish or abort it in ${SCREEN_STOPS.includes(stop) ? "the Commit view" : elsewhere()} first`;
export const UNMERGED_WHY = "Unmerged files here: resolve them in the Commit view first";

const words = (s) => (s ?? "").trim().split(/\s+/).filter(Boolean);

export async function repoState(root, on) {
  const r = await exec("sh", ["-c", IDS], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Not a git repository");
  const [gitDir, common, stop, merge, pick, revert, seqHead, todo = "", seq = ""] = r.stdout.split("\n");
  const [count, first = ""] = todo.split("\t"), [cmd, sha] = words(first);
  const op = { merge: words(merge), pick: words(pick)[0] ?? null, revert: words(revert)[0] ?? null, seqHead: words(seqHead)[0] ?? null,
    todo: Number(count) > 0 ? { count: Number(count), cmd: cmd ?? null, sha: sha ?? null } : null, seq: seq || null };
  return { gitDir, common, stop: STOPS[stop] ?? null, op };
}

// Unsaved text in this repo: in a viewer, which publishes it while it has any, or in an editor pane (editor-tab.js).
export function unsavedIn(root) {
  const editing = shared("workflowGit.editing") ?? {}, tabs = spaces().flatMap((s) => s.tabs), name = (tab) => tabs.find((t) => t.id === tab)?.name ?? tab;
  const viewer = Object.entries(editing)
    .filter(([tab, e]) => !e?.on && e?.file?.startsWith(root + "/") && panes().some((p) => p.mod === "workflow-git" && p.tab === tab))
    .map(([tab, e]) => ({ file: e.file.slice(root.length + 1), tab: name(tab), where: "viewer" }));
  const editor = unsavedInEditors().filter((f) => !f.on && f.path.startsWith(root + "/"))
    .map((f) => ({ file: f.path.slice(root.length + 1), tab: name(f.tab), where: "Editor" }));
  return [...viewer, ...editor];
}

// Where the unsaved text of a list from unsavedIn() is, for a refusal: "viewer", "Editor" or both.
export function unsavedPlace(list) {
  const editor = list.some((u) => u.where === "Editor"), viewer = list.some((u) => u.where !== "Editor");
  return editor && viewer ? "viewer and the Editor" : editor ? "Editor" : "viewer";
}
