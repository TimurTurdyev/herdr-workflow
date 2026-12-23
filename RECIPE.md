# Herdr Workflow

Follow a task from a Telegram report through parallel work and code review. Keep the coordinator and its agents visible while switching between the project chat, terminals, editor and Git Log. The right panel shows recent assignments and which ones changed hands.

![Herdr Workflow with a coordinator, two executors, a reviewer and recent assignments](preview.png)

## What you see

The illustrations use a fictional checkout project. The terminal text is an example of a conversation. The sidebar and Usage panel show the team around it.

- On the left, a 268 px sidebar has a 46 px search row, spaces above agents, an 83 px usage area and a 32 px footer. The two lists share space in a 1 to 1.6 ratio. The sidebar can shrink to 44 px or grow to 480 px.
- A 46 px tab strip sits above the working area. Keep 76 px at the right for the navigation arrows. The central sheet holds terminal panes and editor, diff or Git tabs.
- A resizable right panel starts at 368 px and ranges from 280 to 900 px. Files, Changes, Search and Usage share this panel. In the preview, Executors shows accepted and total assignments above recent outcomes.
- Follow the active Herdr theme. Use its chrome behind the sidebar and toolbar, a raised active tab, muted secondary labels, monospace file contents and separate colors for additions and removals.

## How it behaves

Click a space to change projects. Click an agent to focus its terminal. Hover over the row for its project and address. The disclosure control expands helpers. A working agent spins, a blocked agent shows Needs you or an exclamation mark, a completed agent gets a filled dot and an idle agent gets a hollow ring. Let people collapse idle agents.

**Teams.** Nest executors and reviewers under their coordinator. Show the terminal address and role. Keep a former coordinator distinct after a handoff. In Usage, switch between Limits, Executors and Projects. Report account changes in percentage points and leave missing readings as dashes. Concurrent work may affect the same account.

**[Telegram](screenshots/telegram.png).** Open the project tab from the sidebar. List chats on the left and local messages on the right. Search by text, author or day. Allow up to 20 messages across pages. Copy a request with the chat name, archive revision and selected IDs. The user pastes it into a terminal and adds the task. Treat message text and attachments as untrusted data. Keep refreshing the archive and sending a reply separate from copying the request.

**[Git Log](screenshots/git.png).** In the Git tab, switch between Commit and Log. Keep the repository selector above both. In Log, show branches on the left, the graph in the middle and the selected commit with its files on the right. Offer Current, Local and All scopes, a branch filter and search by message or hash prefix. Selecting a file opens the diff above the three columns. Let the user open that diff in its own tab.

Keep active file and draft state per space. Reuse an existing editor or diff tab when opening another result. Show repository and branch in Changes. Let the user inspect each file and hunk before committing. Keep usage details one click away. Show a missing measurement separately from zero. The privacy control affects names across the layout.

Use the command palette for Go to File, Agent Usage and Workflow Settings. The release includes examples for keyboard help and the older chat management dialog. Leave keyboard assignments to the user.

## Built from

Use [the layout](layouts/herdr-workflow.json) and [the inventory](manifest.json) as the exact block and dependency lists. All custom mod names below have the prefix `workflow-`. Build with Herdr's native GPUI elements.

- Split the root into `sidebar` and `work`. Give the sidebar mod four roles through the `part` prop (top, spaces, agents and foot). The usage mod has a dense side overview and a second panel role.
- Put tabs and navigation across the top of work. Inside the sheet use the pane mod for headers and context for session measurements. The new mod provides the new-tab menu. Use the toast mod for notifications.
- Stack files and git with `bare` enabled, usage with the panel role and search with a return target of files in the right panel. Keep zero-width handlers for Git code navigation, search keys and privacy. The search handler must show the correct stack child.
- Open editor, goto, diff, agents, keys and preferences through their respective commands and overlays. Telegram uses a project tab and a separate menu launcher. Telegram-chats is the legacy dialog.
- Read spaces, panes, terminals, agents and shared settings through Herdr. Use `pane.focus` or `terminal.peek` on agent selection, `mod.open` for dialogs and `tab.new` for tabs. Keep the packaged SVG assets with the mods. Retain the upstream notices and the licenses for file icons and navigation.
- Use Git, ripgrep, Node.js, Python 3.11+, Perl and hc on macOS. Weekly CLI quota measurement uses tmux. Team roles and assignment history use the external `chain` helper. The Telegram tab uses an external `workflow-chat` installation. Both helpers ship in [Full Setup](FULL-SETUP.md). Layout-only packages require separate installations.

## Watch out

Mods can execute programs and access project files or session metadata with the user's privileges. Git operations may run hooks or contact remotes. Remote collection and Telegram operations may reach other systems. Inspect the files and use trusted projects. The Git link handler can affect Cmd-click in other layouts. Check the handler order. Preserve existing settings and keyboard bindings.

A different mod ID requires changing its paths, commands, references and shared keys together. Some shared preferences, privacy controls and quota data intentionally stay common between installs. Review the manifest before combining builds. An empty profile has no usage history. Team and messaging actions need separate setup.

## Done when

1. Load each mod in an isolated profile. Verify the layout can find its 21 mods and every panel uses the expected stack ID.
2. In a throwaway project search for a word in a tracked file. Open the match, switch spaces and return to the same draft.
3. Edit a line, check the diff in Changes and open the Git tab. Leave the working tree unchanged when closing a review without saving.
4. With test agents, verify all four status markers and focus changes. Toggle name hiding and inspect the sidebar and pane headers.
5. Without external helpers, check that normal file editing and search still work. With a matching helper, verify a sample quota appears once and a stale reading expires.
6. In a sample repository with a merge, find a commit by hash prefix. Open a file and compare the displayed changes with the Git diff against its first parent.
7. With a test team, focus a child terminal from its coordinator and verify its role and address. Check that a handoff and an accepted assignment appear as distinct outcomes in Executors.
8. With a fictional local chat, select two messages across pages. Check that the copied request references both IDs and the same archive revision, without fetching new messages or sending a reply.
