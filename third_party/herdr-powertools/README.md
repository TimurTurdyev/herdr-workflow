# Herdr Power Tools: the mods this kit carries

Source: https://github.com/stefanoginella/herdr-powertools, commit `2905ddac1f0cd9d98af061bb5db2b0e5f8addae6`.
License: Apache 2.0 (`LICENSE` here), with the set's `NOTICE`.

Copied into `mods/` under their own names (the mods of the set call each other by name), without the tests (`*.test.mjs`):

- `packages/file-editor/mods/file-editor` -> `mods/file-editor`
- `packages/project-search/mods/project-search` -> `mods/project-search`
- `packages/go-to-file/mods/go-to-file` -> `mods/go-to-file`
- `packages/git-diff/mods/git-diff` -> `mods/git-diff`
- `packages/agent-usage/mods/agent-usage` -> `mods/agent-usage`
- `packages/back-and-forward/mods/back-and-forward` -> `mods/back-and-forward`, as it is: the arrows at the right end of the tab bar row of `main-repos`. The mod has its own license, MIT (PostHog Inc.), in `mods/back-and-forward/LICENSE`
- `packages/file-explorer/mods/file-explorer/icons` -> `mods/files-repos/icons` and its `icons.js` -> `mods/files-repos/icons.js`: the icons of the Files tree. They and their table (`icons/map.js`) are Material Icon Theme's, MIT, its license in `mods/files-repos/icons/LICENSE`
- `packages/file-explorer/mods/file-explorer/ops.js`, its `CLIP` -> `mods/files-repos/clipboard.js`: the files onto the macOS clipboard as Finder puts them there; Files calls it only to write (Copy and Cmd+C)
- `packages/hide-names/mods/hide-names` -> `mods/hide-names`: Cmd+Shift+H and the palette's Hide Names / Show Names turn the shared flag `names.hidden` on and off, off again after a new start of the app
- `packages/hide-names/mods/pane-names` -> `mods/pane-names`, as it is: the pane header of `main-repos`
- `packages/hide-names/mods/toast-names` -> `mods/toast-names`, as it is: the notifications of `main-repos`
- `packages/hide-names/mods/side-names` -> `mods/side-names`: the name and the made-up machine names; the files under them are Herdr's own `sheet-side` (see Changes)
- `packages/hide-names/mods/hide-names/alias.js` -> also `mods/sheet-tabs-git`, `mods/changes-repos`, `mods/files-repos`, `mods/project-search` (`agent-usage`, `back-and-forward` carry it from their packages): one file, the same bytes everywhere (`tests/run.sh` checks it)

## Changes

General ones, meant to be offered upstream: without the layout option `editor_tab` the mods do what the source does. Each changed file says so in its first line.

- `editor-tab.js` (new, the same file in `file-editor`, `project-search`, `go-to-file`, `git-diff`): the space's Editor tab - a tab of its own holding `file-editor` with props `{ space }`, made at the first request, found again by the id its editor records, the request kept for it while it is being made. The space's Diff tab the same way, holding `git-diff`. Shared keys `file-editor.tabs`, `file-editor.asked`, `file-editor.unsaved`, `git-diff.tabs`, `git-diff.asked`; `file-editor.open` and `git-diff.open` also carry `space`.
- `file-editor/main.js`:
  - with props `{ space }` the editor finds and names its tab, takes requests for its space as well as `{ tab }` ones, and closes its tab with the last file unless the tab is the space's last; an editor without `space` (the source's, beside a terminal) still takes only the requests with its `tab`;
  - Reveal in Files finds the layout's `files` block when there is no file-explorer in the tab;
  - a draft records whether the user typed it (`edited`): a file gone from disk is marked changed but not counted as unsaved, also after a reload;
  - the files with typed, unsaved text are told in `file-editor.unsaved`.
  - hooks for code tools another mod provides, with `editor_tab` only: Usages (also Cmd+click on a name, `usages`), Back and Forward (`back`, `forward`, also from a preview or a picture) and Open in ask through `file-editor.code-ask` what is at the cursor (a list, so presses faster than the answers all count; no Usages on a file of another machine); what the tools say (`file-editor.code`) shows as a syntax error row and the Open in items; `file-editor.shown` also says when the file was saved last. Two icons, `back.svg` and `forward.svg`.
- `project-search/main.js`: with `editor_tab` a result opens in the Editor tab; on that tab (also while it is being made) and on a tab with no terminal the search root stays where it was in that space; a terminal with the keyboard still leads.
- `project-search/main.js`, `alias.js`: while `names.hidden` is on the folder and machine in the header and the status line are made up with the set's `alias.js`.
- `project-search/menu.js`, `open.svg`, `copy.svg`: the menu's two icons come from `file-explorer`, copied here, so the mod works without it.
- `go-to-file/main.js`: with `editor_tab` the picked file opens in the Editor tab, at the typed line and column.
- `file-editor/main.js`: Open History from the Editor tab shows the file's history in the space's Diff tab instead of a diff pane split in.
- `git-diff/main.js`:
  - with props `{ space }` the pane finds and names its tab (the Diff tab) and takes requests for its space as well as `{ tab }` ones; a pane without `space` (the source's, beside a terminal) takes only the requests with its `tab`;
  - in the Diff tab what is not committed is one list against HEAD (index or not; a new file added and then edited is all added), so there is no hunk to stage; the source's Staged and Not staged lists stay for a pane without `space`;
  - a request may carry `order`, the paths in the order the asking panel lists them: each list follows it;
  - Edit and O from the Diff tab open the file in the Editor tab, only when the file is on disk now (not a stash's untracked file, a deleted file, a file an old commit had); a working-tree diff opens at its first changed line, the rest at the start;
  - the Diff tab tells which file it shows in `git-diff.shown` (`{ [space]: { root, on, kind, sha, path, group } }`), and with nothing shown it doesn't speak of a Git panel;
  - in the Diff tab a path in conflict is listed and marked `!` with the source's note, also when the file is as in HEAD (changed here, deleted there); a path is one row (a file taken out of the index and kept on disk is git's deletion); a file asked for that has no change is not replaced by another one: the tab says it has none;
  - the first changed line for Edit, also in a pane without `space`: when the first change replaces lines, the line that took their place, and when lines are taken out at the end, the file's last line (the source gave none, and the editor opened at the top).
- `git-diff/images.js`: a picture in the Diff tab's one list is against HEAD.
- [Agent Usage collector reference](agent-usage-collector.md) covers the CLI, v3 document and Grok usage snapshots.
- `agent-usage`: Claude Code's profiles. Besides `~/.claude`, every `~/.claude-<id>` folder with a `projects` folder is a profile: another account with its own limits. With `~/.claude` alone the mod reads, counts and shows what the source does.
  - `collect.mjs`: each profile's transcripts are a source of their own, read as the source reads `~/.claude` alone (its worktrees named from its own folders, a reply without Claude Code's cost priced from its own sessions); its rows, sessions, `top`, `recent` and `stats-cache` entries carry `profile`, its reading is `limits.claudeProfiles[id]`, `took.sources` says the profile; the `--limits` step reads them all;
  - state: `history.json` and `limits.json` hold the default profile's alone, byte for byte what the source writes for `~/.claude` alone; the other profiles' days and weeks are in `history-profiles.json` and `limits-profiles.json` beside them, read as strictly (a file of another shape is kept aside as `.corrupt-<time>`). The source's collector run on the same folder keeps everything, and back again nothing is lost. `models.json` (the machine's models) and plugin eval runs (found in every profile's folders, their rows the default one's) are of all the profiles;
  - a link to a profile's folder or to `~/.claude` is not one more profile; a copy of one (`~/.<profile>.bak` with its `projects`) is, and its sessions count twice;
  - `reduce.js`: `weekView(data, now, "claude", id)` is a profile's limit, from its own reading and its own sessions; Burning now by profile (`burning` takes limit ids, `claude:<id>`); `rangeView` gives each profile's tokens and dollars (`cprofiles`); the calendar adds up the day's counts of every profile's `stats-cache`, each one's ending at its own first transcript (also "Before" in All);
  - `main.js`: a ruler, a chart, a Burning now and earlier weeks for each profile's limit, its five hours under its week; more than three weekly limits take turns with the switch, and the headline speaks for the three most in danger; Models lists the profiles under Claude;
  - `glance.js`, `limits.js`: the sidebar widget has a row for each profile with a limit, named by the profile, and its block grows a row for each (62, 84, 102, 120 px);
  - beside other profiles a Claude window past its reset stays, in the widget and the dialog, as free: 0%, no forecast, "free: starts with first use".
  - `glance.js`, `limits.js`, `main.js`: a dense view of the sidebar widget, turned on by the block's `dense` prop (without it the widget is the source's): agents in two columns, each cell an icon, a name cut short with the whole in its tip, a percentage and a thin track with the even-pace tick, in the order of `widgetRows`; a free profile is a muted cell; the forecast line names the profile when there are several; the block takes `denseHeight` (one row of cells for 1-2 agents up to four for 7-8, more scroll inside).
- `hide-names/main.js`: with props `{ keys: true }` it draws nothing: in `main-repos` a block of zero height that only takes the toggle, so it works with any tab and with the sidebar hidden.
- `side-names`: cloned from the installed Herdr's `sheet-side` (0.1.21), not taken from the set (0.1.19); the set's made-up machine names (footer, machines menu) put on it, and more, each marked "names:": while `names.hidden` is on the lists of spaces and agents draw made-up names of spaces, machines, repos, branches and agents' tasks (the set leaves them to its own `spaces-sidebar`); the search field stays. The real names still pick, sort and open.
- Ours, with the set's `alias.js`, while `names.hidden` is on: `sheet-tabs-git` draws made-up names of terminal tabs (a mod's tab keeps its own) and the branch in the git tip, and shows an eye mark that turns the mode off; `changes-repos` the branch, its upstream, the repos and the lazygit tip's folder in its header; `files-repos` the tree's folder name.
- `files-repos/icons.js`: the icon paths point into `files-repos`.
- `jsconfig.json` in each: written by `herdr-app check`, kept in git as in the kit's own mods.
