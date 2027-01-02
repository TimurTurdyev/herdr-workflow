# Herdr Workflow

A [Herdr](https://herdr.dev/) layout for macOS. Take a bug report from Telegram, split the work between coding agents and check the patch in Git Log.

[Full Setup](FULL-SETUP.md) · [Layout and components v0.5.0](https://github.com/TimurTurdyev/herdr-workflow/releases/tag/v0.5.0) · [Install](INSTALL.md) · [Recipe for agents](RECIPE.md) · [Licenses](ORIGINS.md) · [По-русски](#о-раскладке)

![A coordinator follows two fixes and a code review in the same window](preview.png)

*Mockups with fictional data. The team features need `chain`. Telegram needs `workflow-chat`. Full Setup includes both.*

## One bug, three agents

“I tapped Pay twice.” The UI agent locks the button. The reviewer tries two requests at once and still gets a duplicate. The coordinator sends that test to the API agent.

Click a name on the left to join that terminal. **Needs you** flags a decision in another project. **Usage → Executors** shows who took each task, how long it took to report back and what changed on the account during that time. Other jobs can spend the same quota.

## Track Codex profiles

**Usage** reads local sessions from `~/.codex` and `~/.codex-<name>`. For example, sessions under `~/.codex-studio` appear as **Codex studio**. Each profile has its own weekly chart and, when reported, a five-hour limit. You can use this feature without Chain.

## From Telegram to a task

Find the report by author, date or a few words. Tick the report and the expected behavior in the local archive. Click **Copy request for these**, paste into the terminal and add the task. This puts a request with the selected IDs on the clipboard. Nothing goes out to Telegram.

![Two messages selected in the checkout chat, with a local attachment available for preview](screenshots/telegram.png)

## Check the fix in Git Log

In **Git → Log**, pick the API repository. Follow the merge or search by branch, commit message or hash prefix. Click the commit, then a file on the right. The diff opens above the graph so you can see exactly where the retry logic landed.

![Local and remote branches, the checkout merge and a diff for checkout.ts](screenshots/git.png)

## Closing tabs and panes

Click the x on a tab or pane with an agent to confirm before closing it. This works as soon as you select the layout. Tabs without an agent close immediately unless you close the last tab. Herdr then asks before closing the space. The right-click Close command and closing a space skip this dialog. Setup leaves `keys.json` alone. To enable the prompt for Cmd+W and Cmd+Shift+W, merge both sections below into your existing bindings.

```json
{
  "layout:herdr-workflow": {
    "cmd-w": "workflow-tabs.close-tab",
    "cmd-shift-w": "workflow-tabs.close-pane"
  },
  "mod:workflow-close": {
    "cmd-w": "workflow-close.tab",
    "cmd-shift-w": "workflow-close.pane"
  }
}
```

## Pick a package

Choose **herdr-workflow-full.zip** for the guided installation with both helpers. Choose **herdr-workflow.zip** for just the layout and mods. To keep your current layout, choose a feature ZIP from the release. Packages include the mods they need and describe where to place them. Usage and Agents include the same three mods with different entry points.

Check a ZIP against an existing profile before copying files. The check is read-only and requires Python 3.9 or later.

```sh
python3 preflight.py "$HOME/.config/herdr-app" herdr-workflow.zip
```

Review files marked as conflicts. Only copy new folders. Keep your current shortcuts. The Git link handler can change how Cmd-click opens files in other layouts.

## Requirements

For the full layout use Herdr with hc, Git, ripgrep, Node.js 18+, Python 3.11+ and Perl. Weekly CLI quota measurement uses tmux. Team management and Telegram require compatible external tools, `chain` and `workflow-chat`, included in Full Setup. English and Russian are available in Workflow Settings.

Mods may run programs and access project files or local session metadata. Review their code before using them with trusted projects. See [the recipe](RECIPE.md) for network access and shared settings.

Original Workflow code is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE) and [ORIGINS.md](ORIGINS.md) for third-party components.

## О раскладке

В демонстрационном проекте покупатель дважды нажал «Оплатить» и получил два заказа. В [Telegram](screenshots/telegram.png) выбираем два сообщения и копируем запрос агенту. [Координатор](preview.png) делит работу между исполнителями и отправляет задачу на независимую проверку. В [Git Log](screenshots/git.png) выбираем репозиторий, находим коммит в графе веток и открываем изменения файла.

На иллюстрациях вымышленные данные. Для координации нужен `chain`, для Telegram нужен `workflow-chat`. Оба входят в [Full Setup](FULL-SETUP.md). Поиск, редактор и история Git работают и без них.

В разделе **Расход** видны профили Codex с локальными сеансами в `~/.codex` и `~/.codex-<имя>`. Например, для `~/.codex-studio` появится строка **Codex studio**. У каждого профиля свой график недели. Лимит за пять часов появится, если Codex записал его в сеанс. Для этого не нужен chain.

## Как открыть

Для полной установки следуйте [инструкции](FULL-SETUP.md). Для установки одной раскладки сначала проверьте совпадения в профиле. Перенесите только новые папки из mods/ и файл layouts/herdr-workflow.json, если его еще нет. Выберите herdr-workflow (layout.switch).

## Моды

- `workflow-usage`: нужны workflow-agents, workflow-preferences
- `workflow-navigation`
- `workflow-agents`: нужны workflow-usage, workflow-preferences
- `workflow-git`: нужны workflow-editor, workflow-diff
- `workflow-close`
- `workflow-context`: нужны workflow-pane
- `workflow-editor`
- `workflow-files`: нужны workflow-git, workflow-editor, workflow-diff, workflow-preferences
- `workflow-diff`: нужны workflow-editor, workflow-preferences
- `workflow-goto`: нужны workflow-editor
- `workflow-privacy`
- `workflow-keys`
- `workflow-new`
- `workflow-pane`: нужны workflow-close, workflow-context
- `workflow-search`: нужны workflow-editor, workflow-preferences
- `workflow-tabs`: нужны workflow-git, workflow-close, workflow-editor, workflow-diff, workflow-new, workflow-preferences
- `workflow-sidebar`: нужны workflow-preferences
- `workflow-telegram-chats`: нужны workflow-preferences
- `workflow-telegram`: нужны workflow-telegram-menu, workflow-preferences
- `workflow-telegram-menu`: нужны workflow-preferences
- `workflow-toast`
- `workflow-preferences`

Моды с одинаковым именем в разных архивах этой сборки совпадают до байта.

## Раскладка

`layouts/herdr-workflow.json`. Ваши раскладки и клавиши архив не меняет.

## Клавиши

Справка по клавишам (workflow-keys) и окно чатов Telegram (workflow-telegram-chats) открываются только клавишей, в палитре их нет. Крестик вкладки или панели с агентом спрашивает сразу после установки. Без агента вкладка закрывается сразу, кроме последней: Herdr спросит о закрытии пространства. Пункт Close в контекстном меню и закрытие пространства обходят диалог. Для Cmd+W и Cmd+Shift+W добавьте обе секции в keys.json. Установщик клавиши не меняет.

```json
{
  "layout:herdr-workflow": {
    "cmd-/": "mod.open:workflow-keys",
    "cmd-alt-t": "mod.open:workflow-telegram-chats",
    "cmd-w": "workflow-tabs.close-tab",
    "cmd-shift-w": "workflow-tabs.close-pane"
  },
  "mod:workflow-close": {
    "cmd-w": "workflow-close.tab",
    "cmd-shift-w": "workflow-close.pane"
  }
}
```

`cmd-/` обычно открывает встроенную справку Herdr (app.help). В примере в этой раскладке вместо нее откроется workflow-keys. Если сочетание занято, возьмите другое.

## Общее с chain и другими сборками

Эти имена сборка не меняет:

- `<агент>-quota.json, <агент>-quota.lock`: Замер недельного лимита в папке Herdr и его блокировка. Пишет workflow-usage, читают workflow-context и chain, поэтому имена прежние. Для отдельного профиля задайте chain переменную HERDR_APP_HOME.
- `workflow.language`: Язык. По умолчанию en, выбирается в Workflow Settings (мод workflow-preferences). Одно значение для всех сборок Workflow в профиле. Метку ~/.local/state/herdr-workflow/deployed.json, с которой по умолчанию был бы русский, архивы не создают.
- `workflow.opening`: Чем открывать файлы, выбирается в Workflow Settings. Одно значение для всех сборок Workflow в профиле.
- `workflow.telegram`: Метка терминала, в котором загружаются сообщения проекта.
- `chain.command`: Путь к chain, если он не в ~/.local/bin. Одно значение для всех сборок Workflow в профиле.
- `chain.agents`: Какой агент в каком аккаунте работает: пишет workflow-agents, читает боковая колонка.
- `chain.teamDraft, chain.areasDraft`: Несохраненные правки команды и папок. Одно значение для всех сборок Workflow в профиле.
- `chain.role, chain.program и другие метки chain.*`: Метки терминалов, общие с chain: кто координатор, чей аккаунт, кому передано.
- `~/.local/state/chain/handoff-*.json`: Ход передачи координатора. Пишет chain, мод только читает.
- `external-apps.json`: Список внешних программ в папке Herdr, общий с Herdr Power Tools. Мод только читает.

## Перехват ссылок

`workflow-git`: Herdr сам добавит мод в `link_handlers` личной раскладки, и щелчок по файлу в терминале пойдет через него. Совместная работа с другими такими модами не проверялась.

## Чего нет без других модов

- `workflow-search` без `powertools-settings`: Нет пункта Configure external apps... в меню результата. Это мод Herdr Power Tools, в архивах его нет. Свой список программ можно задать в external-apps.json в папке Herdr.

## Нужны программы

- Herdr для macOS с hc
- git
- node 18+
- python3 3.11+
- perl
- ripgrep
- tmux для замера недельного лимита, без него остальной расход считается
- chain в ~/.local/bin/chain или файл, выбранный в аккаунтах: команда проекта, роли, история назначений
- workflow-chat в ~/.local/bin для Telegram

## Лицензия

Собственный код Herdr Workflow распространяется по Apache-2.0. Условия и сведения об авторстве находятся в `LICENSE`, `NOTICE` и `ORIGINS.md`.

## Файлы

Состав и связи - в `manifest.json`, контрольные суммы - в `SHA256SUMS` (`shasum -a 256 -c SHA256SUMS`), происхождение и лицензии - в `ORIGINS.md`.
