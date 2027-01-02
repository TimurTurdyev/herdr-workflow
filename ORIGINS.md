# Происхождение и лицензии

Часть модов взята из Herdr Power Tools (Stefano Ginella, Apache 2.0, коммит 2905dda) и из самого Herdr (Apache 2.0). Что откуда взято и что изменено до сборки, описано в `third_party/herdr-powertools/README.md` под именами исходного репозитория. Текст Apache 2.0 и NOTICE лежат там же.

## Имена

| В исходниках | В архиве | Копия мода |
| --- | --- | --- |
| `agent-usage` | `workflow-usage` |  |
| `back-and-forward` | `workflow-navigation` |  |
| `chain-accounts` | `workflow-agents` |  |
| `changes-repos` | `workflow-git` | Herdr, changes 0.1.20 |
| `close-confirm` | `workflow-close` |  |
| `context-bar` | `workflow-context` |  |
| `file-editor` | `workflow-editor` |  |
| `files-repos` | `workflow-files` | Herdr, files 0.1.20 |
| `git-diff` | `workflow-diff` |  |
| `go-to-file` | `workflow-goto` |  |
| `hide-names` | `workflow-privacy` | Herdr, workspace-status 0.1.19 |
| `key-help` | `workflow-keys` |  |
| `new-menu-chain` | `workflow-new` |  |
| `pane-names` | `workflow-pane` | Herdr, sheet-pane 0.1.19 |
| `project-search` | `workflow-search` |  |
| `sheet-tabs-git` | `workflow-tabs` | Herdr, sheet-tabs 0.1.21 |
| `side-names` | `workflow-sidebar` | Herdr, sheet-side 0.1.21 |
| `telegram-chats` | `workflow-telegram-chats` |  |
| `telegram-inbox` | `workflow-telegram` |  |
| `telegram-menu` | `workflow-telegram-menu` |  |
| `toast-names` | `workflow-toast` | Herdr, toast 0.1.18 |
| `workflow-settings` | `workflow-preferences` |  |

## Тексты лицензий

- `LICENSE`
- `NOTICE`
- `mods/workflow-files/icons/LICENSE`
- `mods/workflow-navigation/LICENSE`
- `third_party/herdr-powertools/LICENSE`
- `third_party/herdr-powertools/NOTICE`

На собственный код и изменения Herdr Workflow распространяется Apache License 2.0 (см. `LICENSE` и `NOTICE`). Заимствованные компоненты сохраняют свои лицензии. Для навигации и иконок файлов действует MIT, если они входят в пакет.

## Что изменила сборка

Переименованы моды, их команды, ключи и папки состояния. В измененных .js, .mjs и .py первая строка (после #!) говорит об этом. В JSON такой строки быть не может, поэтому полный список здесь:

- `layouts/herdr-workflow.json`
- `mods/workflow-usage/alias.js`
- `mods/workflow-usage/chain-cli.js`
- `mods/workflow-usage/collect.mjs`
- `mods/workflow-usage/glance.js`
- `mods/workflow-usage/grok-quota.js`
- `mods/workflow-usage/i18n.js`
- `mods/workflow-usage/main.js`
- `mods/workflow-usage/mod.json`
- `mods/workflow-usage/model-rules.js`
- `mods/workflow-usage/navigation.js`
- `mods/workflow-usage/panel.js`
- `mods/workflow-usage/project-week.js`
- `mods/workflow-usage/remote-run.js`
- `mods/workflow-usage/sh.js`
- `mods/workflow-usage/usage-agents.js`
- `mods/workflow-navigation/alias.js`
- `mods/workflow-navigation/main.js`
- `mods/workflow-navigation/mod.json`
- `mods/workflow-agents/alias.js`
- `mods/workflow-agents/chain-cli.js`
- `mods/workflow-agents/grok-quota.js`
- `mods/workflow-agents/i18n.js`
- `mods/workflow-agents/main.js`
- `mods/workflow-agents/mod.json`
- `mods/workflow-agents/names.js`
- `mods/workflow-agents/project-week.js`
- `mods/workflow-agents/team.js`
- `mods/workflow-git/alias.js`
- `mods/workflow-git/backup.js`
- `mods/workflow-git/codenav.js`
- `mods/workflow-git/drafts.js`
- `mods/workflow-git/editor-tab.js`
- `mods/workflow-git/git.js`
- `mods/workflow-git/gitlog.js`
- `mods/workflow-git/gitops.js`
- `mods/workflow-git/gittab.js`
- `mods/workflow-git/graph.js`
- `mods/workflow-git/launch.js`
- `mods/workflow-git/main.js`
- `mods/workflow-git/menu.js`
- `mods/workflow-git/repos.js`
- `mods/workflow-git/stash.js`
- `mods/workflow-git/tabs.js`
- `mods/workflow-git/viewer.js`
- `mods/workflow-close/i18n.js`
- `mods/workflow-close/main.js`
- `mods/workflow-context/main.js`
- `mods/workflow-context/status_sample.py`
- `mods/workflow-editor/editor-tab.js`
- `mods/workflow-editor/fieldkeys.js`
- `mods/workflow-editor/main.js`
- `mods/workflow-editor/mod.json`
- `mods/workflow-editor/preview.js`
- `mods/workflow-editor/shortcut.js`
- `mods/workflow-files/actions.js`
- `mods/workflow-files/alias.js`
- `mods/workflow-files/editor-tab.js`
- `mods/workflow-files/icons.js`
- `mods/workflow-files/main.js`
- `mods/workflow-files/menu.js`
- `mods/workflow-files/open-with.js`
- `mods/workflow-diff/editor-tab.js`
- `mods/workflow-diff/file-picker.js`
- `mods/workflow-diff/git-guard.js`
- `mods/workflow-diff/images.js`
- `mods/workflow-diff/main.js`
- `mods/workflow-diff/mod.json`
- `mods/workflow-diff/open-with.js`
- `mods/workflow-diff/review.js`
- `mods/workflow-diff/sh.js`
- `mods/workflow-goto/editor-tab.js`
- `mods/workflow-goto/fieldkeys.js`
- `mods/workflow-goto/main.js`
- `mods/workflow-goto/mod.json`
- `mods/workflow-goto/ops.js`
- `mods/workflow-goto/sh.js`
- `mods/workflow-privacy/alias.js`
- `mods/workflow-privacy/main.js`
- `mods/workflow-privacy/mod.json`
- `mods/workflow-keys/list.js`
- `mods/workflow-keys/main.js`
- `mods/workflow-keys/shortcut.js`
- `mods/workflow-new/chain-cli.js`
- `mods/workflow-new/main.js`
- `mods/workflow-pane/alias.js`
- `mods/workflow-pane/context.js`
- `mods/workflow-pane/main.js`
- `mods/workflow-search/alias.js`
- `mods/workflow-search/editor-tab.js`
- `mods/workflow-search/fieldkeys.js`
- `mods/workflow-search/main.js`
- `mods/workflow-search/menu.js`
- `mods/workflow-search/mod.json`
- `mods/workflow-search/open-with.js`
- `mods/workflow-search/ops.js`
- `mods/workflow-search/sh.js`
- `mods/workflow-tabs/alias.js`
- `mods/workflow-tabs/editor-tab.js`
- `mods/workflow-tabs/follow.js`
- `mods/workflow-tabs/i18n.js`
- `mods/workflow-tabs/main.js`
- `mods/workflow-tabs/sync.js`
- `mods/workflow-sidebar/alias.js`
- `mods/workflow-sidebar/chain-cli.js`
- `mods/workflow-sidebar/chain.js`
- `mods/workflow-sidebar/i18n.js`
- `mods/workflow-sidebar/main.js`
- `mods/workflow-sidebar/sidebar.js`
- `mods/workflow-sidebar/spaces.js`
- `mods/workflow-telegram-chats/i18n.js`
- `mods/workflow-telegram/i18n.js`
- `mods/workflow-telegram/inbox.js`
- `mods/workflow-telegram/main.js`
- `mods/workflow-telegram/mod.json`
- `mods/workflow-telegram-menu/i18n.js`
- `mods/workflow-telegram-menu/mod.json`
- `mods/workflow-toast/alias.js`
- `mods/workflow-toast/main.js`
- `mods/workflow-preferences/alias.js`
- `mods/workflow-preferences/i18n.js`
- `mods/workflow-preferences/main.js`
- `mods/workflow-preferences/mod.json`
- `mods/workflow-preferences/open-with.js`
- `third_party/herdr-powertools/README.md`
