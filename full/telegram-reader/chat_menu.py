import asyncio
import os
from pathlib import Path
import re
import time
from types import SimpleNamespace

import account
from access_book import Book
from chat import NAME, STATES, location, snapshot, storage_key
import project
from project_link import control, require

STATUS = {
    "setup": "Нужен разовый вход. Получите API ID и API hash на https://my.telegram.org/apps",
    "ready": "Telegram подключен",
    "busy": "Служба занята. Нажмите Enter, чтобы обновить список.",
    "offline": "Служба остановлена. Нажмите s, чтобы запустить.",
    "locked": "Проверьте доступ к Связке ключей.",
    "expired": "Сеанс завершен. Для входа с сохранением привязок выполните workflow-chat reauth в личном Terminal.",
}


def ask(prompt):
    account.tty()
    value = input(prompt).strip()
    account.tty()
    return value


async def confirmed():
    return account.visible("Введите YES: ") == "YES"


SCREEN = 20


def matches(row, query):
    if not query:
        return True
    if not query.startswith("@") and query in row["title"].casefold():
        return True
    return any(query in ("@" + username.casefold()) for username in row["handles"])


def label(row, number):
    title = "".join(c if c.isprintable() else " " for c in row["title"][:90])
    username = " @" + row["handles"][0] if row["handles"] else ""
    return f'{number}. [{row["id"]}] {title}{username}'


async def fill_screen(pages, found, query, end):
    while len(found) < end and pages.more:
        batch = await pages.load()
        found.extend(row for row in batch if matches(row, query))


async def terminal_picker(root, name, pages):
    from telethon.errors import FloodWaitError, RPCError
    from telethon_source.adapter import Confused
    page, query, retry_at = 0, "", None
    while True:
        found = [row for row in pages.rows.values() if matches(row, query)]
        end = (page + 1) * SCREEN
        notice = ""
        if len(found) < end and pages.more:
            if retry_at is None:
                print("Ищу в диалогах..." if query else "Загружаю диалоги...", flush=True)
                try:
                    await account.timed(fill_screen(pages, found, query, end))
                except FloodWaitError as exc:
                    retry_at = time.monotonic() + exc.seconds + 1
                except (OSError, RPCError, Confused):
                    retry_at = 0
            if retry_at is not None:
                delay = retry_at - time.monotonic()
                notice = (f"Список неполный. Telegram просит подождать {int(delay) + 1} с. Затем нажмите n."
                          if delay > 0 else "Список неполный. Нажмите n для повтора.")
        if pages.incomplete:
            notice = "Список неполный. Telegram не дал продолжить. Откройте выбор заново."
        if page and len(found) <= page * SCREEN:
            page -= 1
            if not notice:
                notice = "Дальше диалогов нет."
        screen = found[page * SCREEN:(page + 1) * SCREEN]
        print(f"\n{'Результаты поиска' if query else 'Диалоги'} | Страница {page + 1}")
        for i, row in enumerate(screen, 1):
            print(label(row, i))
        if not screen and not notice:
            print("Совпадений нет." if query else "Доступных диалогов нет.")
        if notice:
            print(notice)
        print("n - следующая страница   p - предыдущая   / - сброс поиска   0 - назад")
        print("Для поиска введите / и часть имени или названия, например /анна или /@anna, и нажмите Enter.", flush=True)
        cmd = account.visible("Номер на этой странице или /поиск: ").strip()
        if not cmd:
            continue
        if cmd == "0":
            return None
        if cmd.startswith(("/", "@")):
            query = cmd.removeprefix("/").strip().casefold()
            page = 0
        elif cmd.casefold() == "n":
            if retry_at is not None and time.monotonic() >= retry_at:
                retry_at = None
            if len(screen) == SCREEN or not pages.more:
                page += 1
        elif cmd.casefold() == "p":
            page = max(page - 1, 0)
        elif re.fullmatch(r"[1-9][0-9]?", cmd) and int(cmd) <= len(screen):
            chosen = screen[int(cmd) - 1]
            print(f"Проект {root}\nИмя {name}\nЧат {label(chosen, int(cmd))}")
            print("Открыть доступ ко всей истории и вложениям до 256 МиБ каждое?")
            print("Программы вашего профиля смогут читать и сохранять их до отзыва.")
            print("Копии останутся. Отправка отключена.", flush=True)
            return chosen["id"] if await confirmed() else None
        else:
            print("Выберите номер с этой страницы или введите /текст.")


async def attach(storage, root, name, book, vault):
    from background import Service
    require(root == Path.cwd())
    request = dict(bind=str(root), storage=storage, name=name)
    service = Service(book, vault)
    try:
        with book.lock("manage.lock"), book.lock("session.lock"):
            status = await control({"status": 1})
            if status.get("menu") != 1:
                print("Обновите службу командами workflow-chat stop и workflow-chat start.")
                return
            if status.get("service") != "ready":
                print("Служба пока недоступна.")
                return
            pending = await service.bind(request, service.credentials(), browse=terminal_picker)
            if isinstance(pending, int):
                result = pending
            else:
                account.tty()
                require(str(Path.cwd()) == request["bind"])
                result = service.commit(request, pending)
                if result == 0:
                    key, _, chat, _, _ = pending
                    link = book.read()["links"][key]
                    require(link and link["chat"] == chat)
                    return link["serial"]
    except BlockingIOError:
        result = 3
    print({2: "Чат не выбран.",
           3: "Служба занята. Повторите позже.",
           4: "Проверьте имя, архив и доступ. Возможно, открыт временный сеанс."}[result])


def add(storage, root, rows):
    from login_key import Keychain
    print("Список диалогов будет виден в этом терминале. Используйте личный терминал.")
    print("Имя до 24 символов из a-z, 0-9, _ и -. Первый символ буква или цифра.")
    taken = {row["name"] for row in rows if row["access"] or row["state"] in ("hidden", "unavailable", "busy")}
    while True:
        name = ask("Имя чата в проекте (например checkout, Enter - назад): ")
        if not name:
            return
        if not re.fullmatch(NAME, name):
            print("Недопустимое имя. Используйте a-z, 0-9, _ и -.")
        elif name in taken:
            print("Это имя уже занято. Введите другое или нажмите Enter для возврата.")
        else:
            break
    require(root == Path.cwd())
    key, _ = location(storage, name)
    account.environment(True)
    serial = asyncio.run(attach(storage, root, name, Book(), Keychain()))
    if serial:
        print(f"Чат подключен под именем {name}.")
        offer_sync(storage, root, name, key, serial)


def readable(row):
    return row["state"] in ("idle", "partial")


def show(root, view):
    status = view["service"]
    print(f"\n{STATUS[status]}\nПроект {root}\n")
    if status in ("setup", "locked"):
        print("В личном Terminal выполните workflow-chat setup. Не передавайте данные входа агенту.\n")
    if not view["chats"]:
        print("Чатов проекта пока нет.")
    for i, row in enumerate(view["chats"], 1):
        state = row["state"]
        label = "подключен" if row["access"] else "без доступа"
        detail = "нет копии" if state == "linked" else STATES[state]
        n = row["messages"]
        count = "" if n is None else f"   {n:,} сообщ.".replace(",", " ")
        print(f'{i:3}. {row["name"]}   {label}   {detail}{count}')
    print()
    if status == "ready":
        print("+  Подключить чат     r  Обновить или продолжить архив")
    if any(readable(row) for row in view["chats"]):
        print("v  Последние сообщения из локальной копии")
    if any(row["access"] for row in view["chats"]):
        print("-  Отозвать доступ")
    if any(not row["access"] for row in view["chats"]):
        print("h  Убрать или вернуть локальную копию")
    print("Enter  Обновить список     q  Выход")


def action(storage, root, view, serials, scopes, command):
    status, rows = view["service"], view["chats"]
    if command == "s" and status == "offline":
        from mac_service import manage
        return manage("start")
    if command == "+" and status == "ready":
        return add(storage, root, rows)
    if (command not in ("-", "r", "h", "v") or not rows or (command == "r" and status != "ready")
            or (command == "v" and not any(readable(row) for row in rows))):
        print("Выберите действие из меню.")
        return
    number = ask("Номер чата (0 - назад): ")
    if number in ("", "0"):
        return
    if not re.fullmatch("[1-9][0-9]{0,4}", number) or int(number) > len(rows):
        print("Нет такого номера.")
        return
    row = rows[int(number) - 1]
    name = row["name"]
    key = name + "-" + storage_key(storage, root)[1]
    require(Path.cwd() == root)
    if command == "h":
        if row["access"]:
            print("Сначала отзовите доступ.")
            return
        from chat import main
        main([storage, "restore" if row["state"] == "hidden" else "hide", name])
        return
    if command == "v":
        if not readable(row):
            print("У этого чата нет открытой локальной копии.")
            return
        from transcript import preview
        actual, folder = location(storage, name)
        require(actual == key)
        preview(folder, name, scopes[folder])
        return
    if not row["access"]:
        print("Чат не подключен.")
        return
    serial = serials[name]
    if command == "-":
        print(f"Отозвать доступ к {name} в {root}? Копия останется.", flush=True)
        if asyncio.run(confirmed()):
            require(Path.cwd() == root)
            Book().revoke(key, expected_serial=serial)
            print("Доступ отозван.")
        else:
            print("Отменено.")
        return
    if row["state"] in ("busy", "unavailable", "hidden"):
        print("Архив занят или недоступен.")
        return
    offer_sync(storage, root, name, key, serial)


def offer_sync(storage, root, name, key, serial):
    print(f"Загрузить историю {name} с вложениями до 256 МиБ каждое в {root}?")
    if ask("y - начать сейчас, Enter - позже (r): ").casefold() != "y":
        return
    require(Path.cwd() == root)
    actual, folder = location(storage, name)
    require(actual == key)
    print("При обрыве повторите обновление. Сохраненные страницы останутся.", flush=True)
    args = SimpleNamespace(action="sync", dest=folder.parent, project=key, owner=None,
                           background=True, full=False, quota_mib=4096)
    asyncio.run(project.main(args, expected_serial=serial))


def menu(storage):
    os.umask(0o077)
    root = Path.cwd()
    require(str(root).isprintable())
    try:
        while True:
            account.tty()
            require(Path.cwd() == root)
            view, serials, scopes = snapshot(storage, include_hidden=True, panel=True)
            show(root, view)
            command = ask("Действие: ")
            if command == "q":
                return
            if not command:
                continue
            try:
                action(storage, root, view, serials, scopes, command)
            except project.NoSpace:
                print("Не хватает места или исчерпана квота. Проверьте диск и --quota-mib.")
            except (Exception, SystemExit):
                print("Не удалось выполнить команду. Проверьте службу, доступ и состояние архива.")
    except (EOFError, KeyboardInterrupt):
        print()
