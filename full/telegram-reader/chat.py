from contextlib import closing, nullcontext
import asyncio
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from project import archive_path, check_progress, has_desktop, outside_git, plain, private
from project_link import control, require


HELP = """Из корня проекта, после выбора папки хранения:
  workflow-chat без аргументов или menu - управление чатами в терминале
  root - показать папку проекта
  setup | start | stop | forget
  reauth                          повторный вход в тот же аккаунт с сохранением привязок
  panel --json
  inbox [NAME TAG [BEFORE]]        список или страница локальных сообщений
  inbox NAME TAG --find TEXT|--date YYYY-MM-DD [BEFORE]
  inbox NAME TAG --at ID|--after ID|--before ID|--ids ID,ID
  preview|open-file NAME TAG ID    просмотр локального вложения
  import-ui NAME TAG               сверка и импорт из Telegram Desktop
  reply-ui NAME TAG ID             подготовка ответа с подтверждением на Mac
  fetch NAME TAG                   обновить подключенный чат из списка inbox
  bind NAME
  check NAME ID [--type TYPE]      сверить привязку имени с ID чата
  revoke NAME
  revoke-all
  list [--json] [--all]
  hide NAME
  restore NAME
  info NAME
  share NAME
  recent NAME [--limit N]
  sync NAME [--full | --tail | --forwards] [--quota-mib N]
                                   --forwards: только содержимое ранее пропущенных пересылок
  import NAME --account-id ID [--apply] [--quota-mib N] FILE...
  jsonl NAME
  md NAME [--days N] [--limit N]   Markdown из местной копии в stdout
  read NAME [--query TEXT] [--limit N]
TYPE: personal_chat, private_group, private_supergroup, public_supergroup.
NAME: до 24 символов a-z, 0-9, _ и -, начинать с буквы или цифры.
Лимит сообщений от 1 до 100. Вход в Telegram через setup или временно через share."""

FLAGS = {"bind": (), "revoke": (), "info": (), "share": (), "hide": (), "restore": (), "recent": ("--limit",),
         "sync": ("--full", "--tail", "--forwards", "--quota-mib"), "read": ("--limit", "--query")}
MODES = {"--full", "--tail", "--forwards"}
NAME = r"[a-z0-9][a-z0-9_-]{0,23}"
STATES = {"idle": "обход завершен", "partial": "продолжить загрузку", "unstarted": "нет сохраненных страниц",
          "busy": "занят", "unavailable": "недоступен", "hidden": "убран", "linked": "подключен, копии нет"}
HIDDEN = b"workflow-chat hidden v1\n"


def options(action, args):
    allowed = set(FLAGS[action])
    result = []
    items = iter(args)
    for token in items:
        flag, eq, value = token.partition("=")
        if flag not in allowed:
            raise ValueError()
        allowed.remove(flag)
        if flag in MODES:
            if eq or not MODES.isdisjoint(result):
                raise ValueError()
            result.append(flag)
            continue
        if not eq:
            value = next(items, "")
            if value.startswith("-"):
                raise ValueError()
        if not value:
            raise ValueError()
        if flag != "--query":
            if not re.fullmatch("[0-9]+", value):
                raise ValueError()
            if flag == "--limit" and not 1 <= int(value) <= 100:
                raise ValueError()
        result.append(flag + "=" + value)
    return result


def summary(db):
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4 * 1024**2 + 1024)
    count, = db.execute("SELECT count(*) FROM messages").fetchone()
    progress = db.execute("SELECT scope, head, stop, top, cursor FROM progress LIMIT 2").fetchall()
    if not progress:
        require(not count)
        return "unstarted", 0, None, None
    row, = progress
    check_progress(row)
    last = None
    if count:
        mid, encoded = db.execute("""
            SELECT id, CASE WHEN length(CAST(data AS BLOB)) <= 4194304 THEN data END
            FROM messages ORDER BY id DESC LIMIT 1
        """).fetchone()
        require(0 < mid < 2**31 and isinstance(encoded, str))
        record = json.loads(encoded)
        require(isinstance(record, dict) and type(record.get("id")) is int and record["id"] == mid)
        stamp = record.get("date")
        require(type(stamp) is int and stamp > 0)
        dt = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=stamp)
        last = dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return "partial" if row[4] is not None else "idle", count, last, row[0]


def hidden(folder):
    marker = folder / ".hidden"
    if not entry_info(marker):
        return False
    require(plain(marker).st_size == len(HIDDEN))
    with os.fdopen(os.open(marker, os.O_RDONLY | os.O_NOFOLLOW), "rb") as fp:
        require(fp.read(len(HIDDEN) + 1) == HIDDEN)
    return True


def existing_archive(folder, report=False, change=None, scopes=None, describe=summary):
    private(folder, False)
    outside_git(folder)
    lock = folder / "writer"
    plain(lock)
    with os.fdopen(os.open(lock, os.O_RDONLY | os.O_NOFOLLOW), "rb") as fp:
        mode = fcntl.LOCK_EX if change else fcntl.LOCK_SH
        fcntl.flock(fp, mode | fcntl.LOCK_NB)
        require(hidden(folder) == (change == "restore"))
        dbpath = folder / "history.sqlite"
        plain(dbpath)
        if report or change:
            require(not entry_info(folder / "history.sqlite-journal"))
        for entry in folder.iterdir():
            plain(entry)
            if not re.fullmatch(r"writer|\.hidden|history\.sqlite(?:-journal)?|[0-9a-f]{64}\.blob|\.part-[a-z0-9_]+", entry.name):
                raise ValueError()
        # A preview must not create SQLite side files or recover an interrupted write.
        with closing(sqlite3.connect(dbpath.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            has_desktop(db)
            if report or change:
                *result, scope = describe(db)
                if scopes is not None:
                    scopes[folder] = scope
                if report:
                    return result
        marker = folder / ".hidden"
        if change == "hide":
            with os.fdopen(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as out:
                os.fchmod(out.fileno(), 0o600)
                out.write(HIDDEN)
        elif change == "restore":
            require(hidden(folder))
            marker.unlink()


def entry_info(path):
    # exists() can hide a permission error on newer Python versions.
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def storage_key(storage, root):
    if not re.fullmatch(r"\.?[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}", storage):
        sys.exit("Укажите одно имя папки хранения внутри проекта.")
    base = root / storage
    suffix = hashlib.sha256(os.fsencode(base)).hexdigest()[:32]
    return base, suffix


def storage_path(storage, root=None):
    if root is None:
        root = Path.cwd()
    base, suffix = storage_key(storage, root)
    info = entry_info(base)
    if not info or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or not str(root).isprintable():
        sys.exit("Запустите из корня проекта с собственной папкой хранения без ссылок.")
    dest = base / "comms"
    outside_git(base)
    if entry_info(dest):
        try:
            private(dest, False)
            outside_git(dest)
            ignore = dest / ".gitignore"
            if plain(ignore).st_size != 2 or ignore.read_bytes() != b"*\n":
                raise ValueError()
        except (OSError, ValueError):
            sys.exit("Папка comms несовместима. Нужны личная папка 0700 и .gitignore 0600 со строкой *.")
    return dest, suffix


def project_root(storage):
    cwd = Path.cwd()
    home = Path.home()
    for folder in (cwd, *cwd.parents):
        if folder in (home, Path("/")):
            break
        base, _ = storage_key(storage, folder)
        if entry_info(base):
            storage_path(storage, folder)
            return folder
    sys.exit("Не нашел проект. Запустите workflow-chat из папки проекта с настроенным хранилищем.")


def visibility(folder):
    try:
        private(folder, False)
        outside_git(folder)
        return "hidden" if hidden(folder) else None
    except (OSError, ValueError):
        return "unavailable"


def archives(dest, suffix, include_hidden, scopes, describe):
    rows = []
    pattern = re.compile("telegram-(" + NAME + ")-" + suffix)
    for folder in dest.iterdir() if entry_info(dest) else ():
        match = pattern.fullmatch(folder.name)
        if not match:
            continue
        is_dir = False
        state = count = last = None
        try:
            mode = folder.lstat().st_mode
            if stat.S_ISREG(mode):
                continue
            is_dir = stat.S_ISDIR(mode)
            marker = visibility(folder) if is_dir else None
            if not marker:
                state, count, last = existing_archive(folder, report=True, scopes=scopes, describe=describe)
        except BlockingIOError:
            state = "busy"
        except (OSError, ValueError, sqlite3.Error, OverflowError, RecursionError):
            state = "unavailable"
        if state in ("busy", "unavailable"):
            marker = visibility(folder) if is_dir else None
        if marker:
            if not include_hidden:
                continue
            state = marker
        rows.append(dict(name=match[1], state=state, messages=count, last_utc=last))
    return rows


def snapshot(storage, include_hidden=False, panel=False, *, describe=summary):
    from access_book import Book
    book = Book()
    _, suffix = storage_key(storage, Path.cwd())
    service = "setup"
    linked, reserved, scopes = {}, set(), {}
    if book.exists():
        data = book.read()
        linked = {k[:-33]: v["serial"] for k, v in data["links"].items() if v and k.endswith("-" + suffix)}
        reserved = {k[:-33] for k, v in data["links"].items() if v is None and k.endswith("-" + suffix)}
        if panel and data["login"] is not None:
            from mac_service import status
            service = status()
    try:
        dest, _ = storage_path(storage)
        rows = archives(dest, suffix, include_hidden, scopes, describe)
    except (OSError, ValueError, SystemExit):
        if not (panel and linked):
            raise
        rows = [dict(name=name, state="unavailable", messages=None, last_utc=None) for name in linked]
    known = {row["name"] for row in rows}
    for name in linked.keys() - known:
        folder = dest / ("telegram-" + name + "-" + suffix)
        if entry_info(folder) and not include_hidden:
            continue
        rows.append(dict(name=name, state="linked", messages=None, last_utc=None))
    rows.sort(key=lambda item: item["name"])
    if panel:
        for row in rows:
            row["access"] = row["name"] in linked
    return dict(service=service, chats=rows, reserved=sorted(reserved)), linked, scopes


def list_chats(storage, as_json, include_hidden=False, panel=False):
    data, _, _ = snapshot(storage, include_hidden, panel)
    rows = data["chats"]
    if panel:
        print(json.dumps(data))
        return
    if as_json:
        print(json.dumps(rows))
    elif not rows:
        print("Именованных копий в этом проекте нет.")
    else:
        print(f"{'Чат':24} {'Сообщений':>9}  {'Последнее (UTC)':24}  Загрузка")
        for item in rows:
            n = item["messages"]
            print(f"{item['name']:24} {n if n is not None else '-':>9}  {item['last_utc'] or '-':24}  {STATES[item['state']]}")


def location(storage, name, change=None):
    dest, suffix = storage_path(storage)
    project = name + "-" + suffix
    folder = dest / ("telegram-" + project)
    if change or entry_info(folder):
        try:
            existing_archive(folder, change=change)
        except BlockingIOError:
            sys.exit("Архив занят. Повторите после завершения обновления.")
        except (OSError, ValueError, sqlite3.Error, OverflowError, RecursionError):
            sys.exit("Архив недоступен. Проверьте список с --all, состав файлов и права.")
    return project, folder if change else archive_path(dest, project)


def confirm_binding(storage, args):
    name, chat, *rest = args
    require(re.fullmatch(NAME, name))
    if rest:
        flag, kind = rest
        require(flag == "--type")
        from desktop import chat_id
        chat = chat_id(dict(type=kind, id=chat))
    require(re.fullmatch("-?[1-9][0-9]{0,18}", chat) and abs(int(chat)) < 2**63)
    dest, suffix = storage_path(storage)
    key = name + "-" + suffix
    folder = dest / ("telegram-" + key)
    require(not entry_info(folder) or visibility(folder) is None)
    from access_book import Book
    link = Book().read()["links"].get(key)
    require(link and link["chat"] == chat)


def check(storage, args):
    # One refusal for every cause: the reason itself would tell what the name is bound to.
    try:
        confirm_binding(storage, args)
    except (Exception, SystemExit):
        sys.exit("Привязка не подтверждена.")
    print("Привязка подтверждена.")


def main(args):
    if not args or args in (["-h"], ["--help"]):
        print("chat.py STORAGE ACTION NAME [OPTIONS]\nSTORAGE - имя папки хранения внутри проекта.")
        print(HELP)
        return
    storage, *args = args
    if args and args[0] in ("inbox", "fetch", "preview", "open-file", "import-ui", "reply-ui"):
        from inbox import run
        return run(storage, *args)
    if args[:1] == ["check"]:
        return check(storage, args[1:])
    if args == ["root"]:
        print(project_root(storage))
        return
    if not args or args == ["menu"]:
        if not all(os.isatty(fd) for fd in (0, 1, 2)):
            if args:
                sys.exit("Для меню нужен личный интерактивный терминал.")
            print(HELP)
            return
        from chat_menu import menu
        return menu(storage)
    if args in (["-h"], ["--help"]):
        print(HELP)
        return
    if args == ["version"]:
        print("workflow-chat 2")
        return
    if len(args) == 1 and args[0] in ("setup", "reauth", "start", "stop", "forget"):
        from mac_service import manage
        try:
            manage(args[0])
        except (Exception, KeyboardInterrupt):
            if args[0] == "reauth":
                sys.exit("Повторный вход прерван. Проверьте службу и Связку ключей. Не пересылайте данные входа.")
            sys.exit("Проверьте Связку ключей и службу. Повторите setup в личном Terminal. Не пересылайте данные входа.")
        return
    if args == ["panel", "--json"]:
        return list_chats(storage, True, True, True)
    if args == ["revoke-all"]:
        from access_book import Book
        Book().revoke()
        print("Все постоянные разрешения отозваны. Копии сохранены.")
        return
    if args[0] == "list":
        if set(args[1:]) - {"--json", "--all"} or len(args) != len(set(args)):
            sys.exit("Для списка доступны только --json и --all.")
        return list_chats(storage, "--json" in args, "--all" in args)
    if len(args) >= 2 and args[0] in ("import", "jsonl", "md") and re.fullmatch(NAME, args[1]):
        from desktop import run
        return run(*location(storage, args[1]), args[0], args[2:])
    if len(args) < 2 or args[0] not in FLAGS or not re.fullmatch(NAME, args[1]):
        sys.exit(HELP)
    action, name, *rest = args
    try:
        flags = options(action, rest)
    except ValueError:
        sys.exit(HELP)
    _, suffix = storage_key(storage, Path.cwd())
    project = name + "-" + suffix
    from access_book import Book
    book = Book()
    if action == "revoke":
        book.revoke(project)
        print("Постоянный доступ отозван. Копия сохранена.")
        return
    if action == "bind":
        location(storage, name)
        outcome = asyncio.run(control(dict(bind=str(Path.cwd()), storage=storage, name=name), 265))
        code = outcome["code"]
        require(type(code) is int and code in (0, 2, 3, 4))
        sys.exit(code)
    if action in ("hide", "restore"):
        with book.lock(project + ".lock") if book.exists() else nullcontext():
            if book.exists():
                require(not book.read()["links"].get(project))
            location(storage, name, change=action)
        return
    project, folder = location(storage, name)
    if action == "info":
        print(json.dumps({"project": project, "archive": str(folder)}, ensure_ascii=False))
        return
    if action == "share":
        if book.exists():
            if project in book.read()["links"]:
                sys.exit("Имя закреплено за фоновой службой. Подключите чат через workflow-chat или выберите другое имя.")
        print(f"Проект {Path.cwd()}, папка {storage}, имя чата {name}.", file=sys.stderr, flush=True)
        cmd = [HERE / "account.py", "share", project, "--files", "256"]
    else:
        if action in ("recent", "sync") and book.exists():
            links = book.read()["links"]
            if project in links:
                if not links[project]:
                    sys.exit("Доступ отозван. Подключите чат через workflow-chat.")
                flags.append("--background")
        cmd = [HERE / "project.py", action, project, folder.parent, *flags]
    os.execve(sys.executable, [sys.executable, "-I", "-S", "-B", *cmd],
              {"PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"})


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, EOFError, sqlite3.Error, OverflowError):
        sys.exit("Не удалось проверить проект или запустить команду.")
