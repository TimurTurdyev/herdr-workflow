// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The kit's words in English and Russian. One file copied into every mod that shows them
// (as chain-cli.js): the copies stay identical, so a word reads the same everywhere.
import { home, readTextFile, setShared, shared } from "herdr";

export const LANGUAGE = "workflow.language";
export const LANGUAGES = ["en", "ru"];
// The personal kit deploy leaves this record; a clean or Gallery profile has none.
const MARK = "/.local/state/herdr-workflow/deployed.json";

let guess = null;
let looking = null;

export function chosen() {
  const value = shared(LANGUAGE);
  return LANGUAGES.includes(value) ? value : null;
}

export const language = () => chosen() ?? guess ?? "en";

export const setLanguage = value => { if (LANGUAGES.includes(value)) setShared(LANGUAGE, value); };

// An unchosen language follows the install, looked up once per load and never written:
// an install from before the setting keeps the Russian it had.
export function settle(cx) {
  if (guess) return;
  looking ??= readTextFile(home() + MARK).then(text => (text == null ? "en" : "ru"), () => "en");
  cx.spawn(async cx => {
    const before = language();
    guess = await looking;
    if (language() !== before) cx.notify();
  });
}

// Russian plural forms: 1, 21 / 2-4, 22 / 5-20, 25.
export function pluralForm(n) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return 2;
  if (b === 1) return 0;
  return b >= 2 && b <= 4 ? 1 : 2;
}

const fill = (text, vars) => vars ? text.replace(/\{(\w+)\}/g, (all, key) => (key in vars ? String(vars[key]) : all)) : text;

export function tr(text, vars) {
  const ru = language() === "ru" ? RU[text] : null;
  return fill(typeof ru === "string" ? ru : text, vars);
}

// `one` is the key: its Russian entry is [one, few, many].
export function trn(n, one, other, vars) {
  const values = { n, ...vars };
  const ru = language() === "ru" ? RU[one] : null;
  if (Array.isArray(ru)) return fill(ru[pluralForm(n)], values);
  return fill(n === 1 ? one : other, values);
}

export const RU = {
  // workflow-preferences
  "Workflow Settings": "Настройки Workflow",
  "Close": "Закрыть",
  "General": "Общие",
  "File opening": "Открытие файлов",
  "Files": "Файлы",
  "Agents": "Агенты",
  "Language": "Язык",
  "Language of the sidebar and Workflow settings.": "Язык боковой панели и настроек Workflow.",
  "The language was picked automatically. One you choose by hand is kept.": "Язык выбран автоматически. Вручную выбранный язык сохранится.",
  "Accounts and team": "Аккаунты и команда",
  "Which agent accounts a project may use, their limits, who takes which role.": "Какие аккаунты агентов можно брать в проекте, их лимиты и кто какую роль берет.",
  "Connect chats and update this project's local archives.": "Подключить чаты и обновить архивы проекта.",
  "Usage": "Расход",
  "Tokens, cost and pace by agent and project.": "Токены, стоимость и темп по агентам и проектам.",
  "Not installed": "Не установлено",
  "Checking...": "Проверка...",
  "Without chain these panels still open and say what is missing.": "Без chain панели все равно откроются и скажут, чего не хватает.",
  "Herdr's own settings, in its window.": "Собственные настройки Herdr, в его окне.",
  "Look": "Вид",
  "Keyboard": "Клавиатура",
  "Machines": "Машины",
  "Alerts": "Оповещения",
  "Updates": "Обновления",
  "Privacy": "Приватность",
  "Update ready": "Обновление готово",
  "Couldn't show this section: {error}": "Не удалось показать раздел: {error}",
  "Couldn't open: {error}": "Не удалось открыть: {error}",

  // workflow-sidebar
  "Workflow settings": "Настройки Workflow",
  "Herdr settings": "Настройки Herdr",
  "Expand sidebar": "Развернуть панель",
  "Hide sidebar": "Скрыть панель",
  "Fold sidebar": "Свернуть панель",
  "Search or run": "Поиск или команда",
  "{n} needs you": ["{n} ждет вас", "{n} ждут вас", "{n} ждут вас"],
  "This computer": "Этот компьютер",
  "Spaces": "Пространства",
  "New space": "Новое пространство",
  "Sort agents: {order}": "Порядок агентов: {order}",
  "Grouped by space": "по пространствам",
  "Priority": "по срочности",
  "Older versions and agents inside tmux may not report it.": "Старые версии и агенты внутри tmux могут его не сообщать.",
  "Agents show up here once they report their status.": "Агенты появятся здесь, когда сообщат свой статус.",
  "Needs you": "Ваш ход",
  "Done": "Готово",
  "Working": "В работе",
  "Idle": "Свободны",
  "Pinned": "Закрепленные",
  "This project": "Этот проект",
  "Show helpers": "Показать помощников",
  "Hide helpers": "Скрыть помощников",
  "Unpin": "Открепить",
  "Pin to the top": "Закрепить сверху",
  "terminal": "терминал",
  "<1m": "<1м",
  "{n}m": "{n}м",
  "{n}h": "{n}ч",
  "{n}d": "{n}д",
  "executor": "исполнитель",
  "reviewer": "ревьюер",
  "coordinator": "координатор",
  "former coordinator": "бывший координатор",
  "Loading…": "Загрузка…",
  "{machine} needs a login: run {command}. Click for Copy.": "{machine} ждет входа: выполните {command}. Нажмите, чтобы скопировать.",
  "connected": "подключена",
  "online": "в сети",
  "connecting": "подключается",
  "reconnecting": "переподключается",
  "asleep": "спит",
  "needs login": "нужен вход",
  "offline": "не в сети",
  "Agents stop when you disconnect. Click for the fix.": "Агенты останавливаются при отключении. Нажмите, чтобы исправить.",
  "rebuilt ·": "пересоздана ·",
  "This machine was rebuilt or replaced. Click to connect to the new one.": "Машину пересоздали или заменили. Нажмите, чтобы подключиться к новой.",
  "Connecting…": "Подключение…",
  "Connect": "Подключить",
  "New space on {machine}": "Новое пространство на {machine}",
  "New space on this computer": "Новое пространство на этом компьютере",
  "New space there": "Новое пространство здесь",
  "needs a login: run": "нужен вход, выполните:",
  "Copied": "Скопировано",
  "Copy": "Копировать",
  "Couldn't connect.": "Не удалось подключиться.",
  "(detached)": "(без ветки)",
  "Add machine": "Добавить машину",
  "Manage machines": "Управление машинами",
  "Rename": "Переименовать",
  "New worktree": "Новый worktree",
  "Open worktree": "Открыть worktree",
  "Remove worktree": "Удалить worktree",
  "Color": "Цвет",
  "Cyan": "Голубой",
  "Yellow": "Желтый",
  "Blue": "Синий",
  "Magenta": "Пурпурный",
  "Green": "Зеленый",
  "Red": "Красный",

  // workflow-agents: team areas
  "Team areas": "Области команды",
  "Which folders share a set of team rules, and where the common rules apply.": "Какие папки делят набор правил команды и где действуют общие правила.",
  "Set up areas": "Настроить области",
  "This chain has no team areas yet. Update chain to set them up.": "Эта версия chain не знает областей команды. Обновите chain, чтобы их настроить.",
  "Couldn't read the team areas.": "Не удалось прочитать области команды.",
  "Loading...": "Загрузка...",
  "Not set up yet. Nothing changes until you save.": "Еще не настроено. До сохранения ничего не меняется.",
  "Unsaved changes to the areas": "Есть несохраненные изменения областей",
  "Team rules do not apply here: the folder is outside the team areas": "Здесь правила команды не действуют: папка вне областей команды",
  "Set {set}, folder {root}": "Набор {set}, папка {root}",
  "Common rules: {root} is bound to them": "Общие правила: к ним привязана {root}",
  "Common rules for your other projects": "Общие правила для остальных ваших проектов",
  "After saving: set {set}": "После сохранения: набор {set}",
  "After saving: common rules": "После сохранения: общие правила",
  "After saving: common rules, if this is a Git project or has a kitchen": "После сохранения: общие правила, если это проект Git или с кухней",
  "After saving: no team rules here": "После сохранения: правила команды здесь не действуют",
  "Set {n}": "Набор {n}",
  "Set name": "Название набора",
  "This chain cannot save team areas": "Эта версия chain не сохраняет области команды",
  "new": "новая",
  "set changed": "набор изменен",
  "Common rules directly": "Прямо общие",
  "Unbind": "Снять",
  "The folder leaves the areas; its set and the set's rules stay": "Папка уходит из областей, набор и его правила остаются",
  "Apply": "Применить",
  "Cancel": "Отмена",
  "folders: {n}": "папок: {n}",
  "Names are hidden": "Имена скрыты",
  "Remove": "Убрать",
  "Back": "Назад",
  "Folders share a set of team rules. The nearest bound folder decides; a project's own rules come first.": "Папки делят набор правил команды. Решает ближайшая привязанная папка, свои правила проекта важнее.",
  "Team areas are not available": "Области команды недоступны",
  "A remote space: pick a folder on this computer": "Удаленное пространство: выберите папку на этом компьютере",
  "Sets": "Наборы",
  "Add set": "Добавить набор",
  "No sets yet. A set holds the queues of the folders bound to it.": "Наборов пока нет. Набор хранит очереди папок, привязанных к нему.",
  "A set's queues are edited in the team editor of a project under one of its folders.": "Очереди набора правятся в редакторе команды проекта внутри одной из его папок.",
  "Folders": "Папки",
  "Add this project": "Добавить этот проект",
  "Already in the list": "Уже в списке",
  "Choose folder...": "Выбрать папку...",
  "No folders bound yet.": "Привязанных папок пока нет.",
  "Common rules for my other projects": "Общие правила для остальных моих проектов",
  "On: Git projects and projects with a kitchen in your home folder outside the folders above take the common rules. A plain folder without Git needs a binding. Separate closed places keep their own rules.": "Включено: проекты Git и проекты с кухней в домашней папке вне папок выше берут общие правила. Обычной папке без Git нужна привязка. Отдельные закрытые места сохраняют свои правила.",
  "Accounts found": "Найденные аккаунты",
  "No agent accounts found": "Аккаунты агентов не найдены",
  "A set grants no access: which accounts a project may use stays with the project's marks.": "Набор не дает допуска: какие аккаунты можно брать в проекте, решают отметки проекта.",
  "Folder for the team areas": "Папка для областей команды",
  "Couldn't pick a folder: {error}": "Не удалось выбрать папку: {error}",
  "Saved. New tasks already use these rules": "Сохранено. Новые задачи уже используют эти правила",
  "An unsaved draft was restored: check it, then save or cancel": "Восстановлен несохраненный черновик: проверьте и сохраните или отмените",
  "The areas changed elsewhere. Your draft is kept: update, check and save again": "Области изменились в другом месте. Черновик на месте: обновите, проверьте и сохраните снова",
  "Changed both here and elsewhere: {n}. Your draft is on top, check before saving": "Изменено и здесь, и в другом месте: {n}. Черновик поверх, проверьте перед сохранением",
  "Not saved: {error}. The draft is kept, you can try again": "Не сохранено: {error}. Черновик на месте, можно повторить",
  "Changes are not saved": "Изменения не сохранены",
  "No changes": "Нет изменений",
  "Update, keeping the draft": "Обновить, сохранив черновик",
  "Cancel changes": "Отменить изменения",
  "Saving...": "Сохраняю...",
  "Save areas": "Сохранить области",
  "A nested folder can take the rows it does not set from the nearest folder above. Reset a row in the team editor to bring that rule back.": "Вложенная папка может брать строки, которых у нее нет, у ближайшей папки выше. Сброс строки в редакторе команды возвращает это правило.",
  "Missing rows come from the folder above.": "Недостающие строки берутся у папки выше.",
  "Take missing rows from the folder above": "Брать недостающие строки у папки выше",
  "Inherit missing rows": "Наследовать недостающие строки",
  "Take missing rows from {folder} ({set}). Reset a row in the team editor to bring that rule back.": "Недостающие строки берутся из {folder} ({set}). Сброс строки в редакторе команды возвращает это правило.",
  "Take missing rows from the common rules of {folder}. Reset a row in the team editor to bring that rule back.": "Недостающие строки берутся из общих правил {folder}. Сброс строки в редакторе команды возвращает это правило.",
  "Inheritance is off: this set stops the chain. Turn it on to take missing rows from {folder} ({set}).": "Наследование выключено: этот набор останавливает цепь. Включите, чтобы брать недостающие строки из {folder} ({set}).",
  "Inheritance is off: this set stops the chain. Turn it on to take missing rows from the common rules of {folder}.": "Наследование выключено: этот набор останавливает цепь. Включите, чтобы брать недостающие строки из общих правил {folder}.",
  "A plain folder without Git and a kitchen becomes another project when its binding root changes. Rule files and counters are not moved.": "Обычная папка без Git и кухни при смене корня привязки становится другим проектом. Файлы правил и счетчики не переносятся.",
  "This chain cannot save inherited folders. Update chain, then save. The draft is kept.": "Эта версия chain не сохраняет наследование папок. Обновите chain и сохраните снова. Черновик на месте.",
  "Without a folder above, the common rules apply. Turn this off before going back to an older chain.": "Без папки выше действуют Общие. Снимите флаг перед возвратом к старому chain.",
  "Without a folder above, the common rules apply.": "Без папки выше действуют Общие.",
  "no such projects": "нет",
  "Found projects that will receive at least one of the changed rows: {list}": "Найденные проекты, которым достанется хотя бы одна из измененных строк: {list}",
  "Found projects for the exceptions list: {list}": "Найденные проекты по списку особых правил: {list}",
  "Found projects for the selected row: {list}": "Найденные проекты по выбранной строке: {list}",
  "Saving writes only this area. Projects with their own row or their own list of rules stay out of the list. Reset brings the parent's rule back.": "Сохранение пишет только эту область. Проекты со своей строкой или своим списком правил в список не попадают. Сброс возвращает правило родителя.",
  "Your own list, even an empty one, replaces the parent's rules entirely. If a rule id is missing, the launch stops.": "Свой список, даже пустой, полностью заменяет правила родителя. Если id правила нет в списке, запуск останавливается",
  "The parent's full queue is not known yet": "Полная очередь родителя пока неизвестна",
  "Inherit all": "Наследовать все",
  "Custom settings": "Свои настройки",
  "Common rules": "Общие",
  "Finish or cancel the open edit first.": "Сначала завершите правку или отмените ее.",
  "Some project rules are unknown. Update the panel before resetting.": "Есть неизвестные правила проекта. Перед сбросом обновите панель.",
  "New project rules remain. Review them before choosing Inherit all again.": "В проекте появились новые правила. Проверьте их перед повторным сбросом.",
  "These rules apply across projects. To change just this project, choose This project.": "Здесь вы меняете правила для всех проектов. Для местных правок выберите \"Этот проект\".",
  "Save to remove all project rules. Cancel all keeps your saved rules.": "Сохраните, чтобы убрать все правила проекта. Чтобы оставить прежние правила, нажмите \"Отменить все\".",
  "No project rules. Changes to inherited rules apply here automatically.": "Своих правил нет. Изменения родительских правил применяются автоматически.",
  "Only the rules you change here override inherited rules.": "Задайте только отличия от родительских правил.",
  "Choose a rule to override. Until then, all rules are inherited.": "Измените нужную строку. Пока все правила наследуются.",
};
