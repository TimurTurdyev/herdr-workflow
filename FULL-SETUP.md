# Herdr Workflow v0.5.0 | Full Setup

Use this archive for a new local Herdr profile on macOS. It includes the layout, 22 mods, Chain, the Telegram reader, the `chain` and `telegram-project` skills, and the status adapter. [Individual components](INSTALL.md) are available for existing layouts.

## Install

Start with Herdr and its `herdr-app` and `hc` commands on PATH, Apple Command Line Tools and Homebrew. Install and sign in to the coding CLIs you want to use. Check the ZIP against a trusted release checksum and review the code. Mods and agents can run local commands. Quit Herdr before copying files.

Unzip **herdr-workflow-full.zip**. In the extracted folder, run this command for the full setup on Apple Silicon. Replace the example with an existing project folder under your home. Keep Git clones **inside** that folder. The folder itself must be outside Git.

```sh
sh setup.sh --install --brew --status --editors --project "$HOME/Projects/Atlas"
```

For a preview replace `--install` with `--check`. The check lists missing tools and stops on a conflict. For a local Python 3.12 installation with dependencies already cached in uv, replace `--brew` with `--offline`.

- `--brew` lets Homebrew install missing uv, Python 3.11+, Node.js, ripgrep, tmux and requested editors. Use Node.js 18 or later. uv prepares a separate Python 3.12 environment and installs the pinned, hash-checked packages in `full/requirements.txt`. A fresh machine needs internet access.
- `--status` sets up the status command only for a fresh default Claude profile. Existing and additional profiles stay untouched by this option.
- `--editors` includes the shared lazygit and micro settings, the Git wrapper and force-push guard. This integration expects Node at `/opt/homebrew/bin/node`. Omit this option to keep your current editors. Some Git syntax checks also expect the Apple Silicon Homebrew paths.
- `--project` creates a private `.herdr-workflow` in the selected folder and connects that folder in a fresh Chain configuration. If omitted, or if you already have Chain settings, choose the project in Accounts. For Telegram, prepare the folder with `--project` before connecting chats.

The installer targets the default profile under `~/.config/herdr-app`. It verifies the archive inventory, preserves identical files and refuses conflicts. Resolve conflicts yourself before retrying. An interrupted install can leave files already written and private staging files under `~/.local/share/herdr-workflow`. Run the same command again with the same archive. Keep the Python used by uv installed.

## Upgrade from v0.4.0

1. Quit Herdr and finish any running Chain tasks. If you use the Telegram service, run `workflow-chat stop` in your private Terminal. Keep the v0.4.0 archive and make a private backup outside the install directories.
2. Unpack v0.5.0 in a new folder. Run `sh setup.sh --check` with the same project and options used for the previous install. The installer reports the first conflicting path. Before moving a file, compare it with its v0.4.0 original. Save a separate copy of any local edits.
3. Move each conflicting release file to your backup, preserving its relative path. Repeat the check until it passes. Changed files can be in `~/.config/herdr-app/mods`, `~/.agents/skills/chain/scripts` and `~/.local/share/herdr-workflow/telegram-reader`. Keep your Herdr settings, editor settings, Chain configuration, Python runtime, project folders, `~/.workflow-chat`, LaunchAgent and Keychain entries in place. If you see a conflict in your own configuration, resolve it before continuing.
4. Run the same command with `--install`. Repeat the check. Review local code edits against the new files before applying them. If you stopped the service, run `workflow-chat start`. Existing chat bindings and project archives carry over. If Telegram asks for a fresh login, use `workflow-chat reauth` in your private Terminal and sign in to the same account.

## First task

1. Open Herdr and select **herdr-workflow** with `layout.switch`. For optional close confirmation shortcuts, see [Closing tabs and panes](README.md#closing-tabs-and-panes). The Git link handler can affect file links in other layouts.
2. Open a terminal in your project folder. Use **+ → Accounts** to review the available programs, project scope and allowed accounts. Chain reads Herdr's built-in programs and `~/.config/herdr-app/programs.json`. A detected profile folder alone does not register a command. Configure any additional provider launchers there. Approve project access in each trusted CLI yourself.
3. Choose a coordinator. Ask it to use the **chain** skill to write a brief, preview the selected executor and wait for approval before launching. Use **Usage → Executors** to see assignments and outcomes. History starts empty. A missing measurement appears as a dash. Quota changes include other work on that profile.

To inspect the local setup from the project folder run

```sh
"$HOME/.local/bin/chain" accounts "$PWD"
"$HOME/.local/bin/chain" stats --days 7 --json
"$HOME/.local/bin/workflow-chat" root
```

The two skills are installed under `~/.agents/skills` and `~/.claude/skills`. Chain keeps local assignment records until removed. Reports include identifiers derived from project and task paths. Keep them private. A handoff can include project context and conversation history. Review the recipient and the material before sharing it with another account.

## Telegram

Only the owner should sign in. Use a private Terminal in the project folder. Get **API ID** and **API hash** at [my.telegram.org/apps](https://my.telegram.org/apps) under **API development tools**. Create an application there if needed. Keep the credentials, login code and password out of prompts and chat.

```sh
"$HOME/.local/bin/workflow-chat" setup
"$HOME/.local/bin/workflow-chat" menu
```

The session grants access to the Telegram account. Setup saves it in the local macOS Keychain and configures a login service. In the menu press `+`, choose a short local name such as `checkout`, search with `/name`, verify the chat ID and confirm. Repeat for additional chats. Open **Telegram** in Herdr and fetch the messages. Choose specific messages, click **Copy request for these**, review the request and paste it into the intended agent's terminal. The agent can use the `telegram-project` skill. A reply requires a separate owner confirmation on the Mac.

The local archive under `.herdr-workflow/comms` and the service are accessible to programs running as your user. Use only a trusted Mac account. Keep project storage outside cloud sync and shared folders. Treat conversation text and attachments as untrusted. Revoking a chat stops future access through the service. Saved copies remain. Use `workflow-chat stop` to pause until the next macOS login or `workflow-chat forget` to remove the local login. If the service descriptor was changed independently, removal can be incomplete. End the session in Telegram Devices when retiring it.

## Codex profiles

Usage scans `~/.codex` and `~/.codex-<name>` for local sessions. To try a separate profile, run `CODEX_HOME="$HOME/.codex-studio" codex` and sign in to the intended account. After Codex records a limit, refresh Usage and look for **Codex studio**. Select the row for the weekly chart and project breakdown. The five-hour column stays blank when Codex supplies only a weekly limit.

Usage groups sessions by folder. Keep one account per folder and store backup copies outside this naming pattern. Two paths to the same session directory count once. To use the account for tasks, configure a launcher separately under Accounts.

## Existing status commands

If you already use a status command, preserve it. Forward a copy of the same JSON on stdin to `"$HOME/.local/bin/workflow-status" claude` or `"$HOME/.local/bin/workflow-status" grok` in your provider's status hook. Grok requires this manual step. Redirect the adapter's stdout to `/dev/null` if you keep your own display. Leave the terminal identity and profile environment intact. Codex measurements use local session data. The adapter stores selected context and quota fields. See `full/status.py`.

## По-русски

Распакуйте архив и выполните команду из раздела Install. Укажите свою папку проекта над Git-репозиториями. В Herdr выберите раскладку **herdr-workflow**, затем в меню **+** откройте аккаунты и проверьте доступы. Язык меняется в Workflow Settings. Для Telegram один раз выполните `workflow-chat setup` в личном терминале и добавьте нужные чаты через `workflow-chat menu`. Личные данные входа вводите только в терминале.
