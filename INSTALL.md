# Layout and individual components v0.1.0

For the combined archive with both helpers, use [Full Setup](FULL-SETUP.md).

A macOS workspace for Herdr with project search, editor and diff tabs, Git changes, agent status and usage in one layout. English and Russian are available in Workflow Settings.

## Choose a download

- **herdr-workflow.zip** contains the complete layout with 21 mods.
- **usage** and **agents** share three mods and open different views. Choose either one.
- **git**, **editor**, **search** and **context** include their UI dependencies. See the package README for required blocks in your layout.
- **telegram** is an interface for a separate workflow-chat installation. The CLI and account data are excluded.

## Install

1. Download SHA256SUMS and the ZIP you need. Compare its hash with the corresponding entry using `shasum -a 256 <archive.zip>`.
2. Run `python3 preflight.py "$HOME/.config/herdr-app" <archive.zip>` with the correct profile path. This checks for overlaps without writing anything. Inspect conflicts before proceeding.
3. Unpack outside Herdr. Review the code. Copy only new mod folders into the profile's mods directory. For the full release, also copy layouts/herdr-workflow.json if absent. Select herdr-workflow in Herdr. Keep your existing key bindings.

## Requirements and scope

Use Herdr with hc on macOS, Git, ripgrep, Node.js 18+, Python 3.11+ and Perl. Install tmux for weekly CLI quota measurement. Team management and Telegram require external helpers. These packages exclude personal configuration, credentials and chat archives.

Mods can run commands and read or change files. Git operations can run hooks and contact remotes. The Git link handler may affect Cmd-click in other layouts.

The original Workflow code is licensed under Apache-2.0. See LICENSE, NOTICE and ORIGINS.md for attribution and third-party terms.
