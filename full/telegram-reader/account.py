import argparse
import asyncio
import grp
import json
import logging
import os
from pathlib import Path
import pwd
import re
import resource
import select
import time
import stat
import sys
import termios

HERE = Path(__file__).resolve().parent
COLLECT_SECONDS = 900
MAX_EXPORT_WAIT = 120


def require(ok):
    if not ok:
        raise ValueError()


def tty():
    require(all(os.isatty(fd) for fd in (0, 1, 2)))
    require(os.ttyname(0) == os.ttyname(1) == os.ttyname(2))
    require(os.tcgetpgrp(0) == os.getpgrp())


def secret(prompt):
    return _read_line(prompt, echo=False)


def visible(prompt):
    return _read_line(prompt, echo=True)


def _read_line(prompt, *, echo):
    tty()
    before = termios.tcgetattr(0)
    mode = before.copy()
    mode[3] |= termios.ICANON
    if echo:
        mode[3] |= termios.ECHO
    else:
        mode[3] &= ~(termios.ECHO | termios.ECHONL)
    try:
        termios.tcsetattr(0, termios.TCSAFLUSH, mode)
        mask = termios.ICANON | termios.ECHO | termios.ECHONL
        require((termios.tcgetattr(0)[3] & mask) == (mode[3] & mask))
        os.write(2, prompt.encode())
        end = time.monotonic() + 180
        while not select.select([0], [], [], 0.2)[0]:
            require(time.monotonic() < end and not asyncio.current_task().cancelling())
        line = os.read(0, 1024)
        tty()
        require(time.monotonic() < end and not asyncio.current_task().cancelling())
        require(line.endswith(b"\n") and (echo or len(line) > 1))
        return line[:-1].decode()
    finally:
        termios.tcsetattr(0, termios.TCSAFLUSH, before)
        if not echo:
            os.write(2, b"\n")


def trusted(path):
    path = Path(path).resolve(strict=True)
    for p in (path, *path.parents):
        st = p.stat()
        require(st.st_uid in (0, os.getuid()) and not st.st_mode & 0o022)
    return path


def private(path):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) == 0o700)
    require(path.resolve() == path)
    return path


def environment(probe):
    require(sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode)
    require(os.getuid() == os.geteuid() and os.getuid() != 0)
    tty()
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    require(sys.version_info[:2] == (3, 12))
    logging.disable(logging.CRITICAL)
    user = pwd.getpwuid(os.getuid())
    home = Path(user.pw_dir)
    if probe:
        deps = Path(sys.executable).parent.parent / "lib" / "python3.12" / "site-packages"
        node = root = None
    else:
        require(user.pw_name == "tgreader")
        kit = private(trusted(home) / "reader-kit")
        require(HERE == kit / "telegram-reader" and trusted(HERE) == HERE)
        require(Path(sys.executable).absolute() == trusted(sys.executable))
        require(grp.getgrnam("admin").gr_gid not in os.getgroups())
        for directory in sys.path:
            if os.path.exists(directory):
                trusted(directory)
        deps = trusted(kit / "deps")
        node = trusted(kit / "node")
        require(node == kit / "node" and deps == kit / "deps")
        for tree in (HERE, deps):
            for folder, dirs, files in os.walk(tree):
                for name in dirs + files:
                    p = Path(folder) / name
                    require(not p.is_symlink() and trusted(p) == p)
        root = home / ".telegram-reader"
    sys.path[:0] = [str(HERE), str(deps)]
    return root, node


def new_client(credentials, login):
    from telethon import TelegramClient, __version__
    from telethon.sessions import MemorySession, StringSession
    require(__version__ == "1.45.0")

    class ReaderClient(TelegramClient):
        async def __call__(self, request, *args, **kwargs):
            if login:
                from telethon.tl import functions as fn, types
                if isinstance(request, fn.users.GetUsersRequest):
                    require(len(request.id) == 1 and isinstance(request.id[0], types.InputUserSelf))
                else:
                    from telethon_source.adapter import READ_REQUESTS
                    stage = getattr(self, "export_stage", None)
                    allowed = ()
                    if stage == "catalog":
                        allowed = (fn.messages.GetDialogsRequest,)
                    if stage == "history":
                        allowed = tuple(t for t in READ_REQUESTS if t not in
                                        (fn.messages.GetDialogsRequest, fn.messages.GetDialogFiltersRequest))
                    require(isinstance(request, allowed + (fn.auth.SendCodeRequest, fn.auth.SignInRequest,
                            fn.auth.CheckPasswordRequest, fn.account.GetPasswordRequest, fn.auth.LogOutRequest,
                            fn.updates.GetStateRequest, fn.help.GetConfigRequest)))
            return await super().__call__(request, *args, **kwargs)

        # The default callback requests update differences even with receive_updates=False.
        async def _on_login(self, user):
            self._mb_entity_cache.set_self_user(user.id, user.bot, user.access_hash)
            self._authorized = True
            return user

    logger = logging.getLogger("local-reader")
    logger.setLevel(logging.CRITICAL + 1)
    session = MemorySession() if login else StringSession(credentials["session"])
    if not login:
        require(session.auth_key is not None)
    return ReaderClient(session, credentials["id"], credentials["hash"], receive_updates=False, catch_up=False,
                        device_model="Local Reader", request_retries=0, raise_last_call_error=True, auto_reconnect=False,
                        connection_retries=0, flood_sleep_threshold=0, base_logger=logger)


async def timed(op):
    return await asyncio.wait_for(op, 30)


def app_keys():
    app = secret("API ID: ")
    token = secret("API hash: ")
    require(re.fullmatch(r"[1-9][0-9]{0,9}", app) and int(app) < 2**31 and re.fullmatch("[0-9a-f]{32}", token))
    return {"id": int(app), "hash": token}


async def authorize(client):
    from telethon.errors import SessionPasswordNeededError, PhoneMigrateError, NetworkMigrateError
    from telethon.tl import functions, types
    phone = secret("Phone (+...): ")
    require(re.fullmatch(r"\+[1-9][0-9]{5,14}", phone))
    req = functions.auth.SendCodeRequest(phone[1:], client.api_id, client.api_hash, types.CodeSettings())
    dc = client.session.dc_id
    try:
        ticket = await timed(client(req))
    except (PhoneMigrateError, NetworkMigrateError) as err:
        require(dc != err.new_dc and client.session.dc_id == err.new_dc)
        ticket = await timed(client(req))
    code = secret("Telegram code: ")
    require(re.fullmatch("[0-9]{4,12}", code))
    try:
        user = await timed(client.sign_in(phone=phone, code=code, phone_code_hash=ticket.phone_code_hash))
    except SessionPasswordNeededError:
        user = await timed(client.sign_in(password=secret("Telegram 2FA: ")))
    require(user and user.is_self and not user.bot)
    return str(user.id)


def save_new(path, data):
    import secrets
    tmp = path.with_name("." + secrets.token_hex(16))
    with tmp.open("x", encoding="utf-8") as f:
        try:
            os.fchmod(f.fileno(), 0o600)
            json.dump(data, f)
            f.flush()
            os.fsync(f.fileno())
            os.link(tmp, path)
        finally:
            tmp.unlink()


def load(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1
                and stat.S_IMODE(st.st_mode) == 0o600 and 0 < st.st_size < 65536)
        return json.load(f)


async def close(client):
    if client.session is not None:
        await asyncio.wait_for(client.disconnect(), 10)


async def end_session(client, announce):
    # Ctrl-C during terminal input can deliver its cancellation at the first await here.
    logout = asyncio.create_task(asyncio.wait_for(client.log_out(), 10))
    cancelled = False
    try:
        try:
            result = await asyncio.shield(logout)
        except asyncio.CancelledError:
            cancelled = True
            result = await logout
        require(result is True)
    except BaseException:
        print("Выход не подтвержден. Проверьте раздел Устройства в Telegram, завершите Local Reader.", file=sys.stderr)
        raise
    if announce:
        print("Сеанс Telegram завершен.", flush=True)
    if cancelled:
        raise asyncio.CancelledError()


async def login(root, export=None):
    from telethon.errors import FloodError
    from telethon.sessions import StringSession
    if root is not None:
        require(not os.path.lexists(root / "account.json"))
    keys = app_keys()
    client = new_client(keys, True)
    attempt = saved = False
    try:
        await timed(client.connect())
        attempt = True
        account = await authorize(client)
        if export is not None:
            result = await export_once(client, account, export, getattr(export, "node", None))
            if export.action == "export":
                summary(result)
        elif root is not None:
            session = StringSession.save(client.session)
            require(session)
            save_new(root / "account.json", dict(keys, account=account, session=session))
            saved = True
    except FloodError as exc:
        if export is None:
            raise
        print("Загрузка прервана.", source_problem("open", exc), file=sys.stderr)
        raise ExportStopped() from None
    finally:
        try:
            if attempt and not saved:
                await end_session(client, export is not None)
        finally:
            await close(client)
    if export is None:
        print("Вход сохранен." if saved else "Вход проверен. Пробный сеанс завершен.")



def policy(node, folder, args, account):
    import subprocess
    data = {"action": args.action, "root": str(folder), "account": account, "project": args.project,
            "chat": args.chat, "maximum": getattr(args, "files", 0)}
    if args.action == "export":
        data["dest"] = str(args.export_dir)
    result = subprocess.run([node, HERE / "binding.mjs"], input=json.dumps(data).encode(), cwd="/", env={},
                            capture_output=True, timeout=10, check=True)
    require(not result.stderr)
    return result.stdout.decode("ascii")


class ExportStopped(Exception):
    pass


def source_problem(op, exc):
    from telethon import errors
    from telethon_source.adapter import Closed, Confused
    stage = {"archivePage": "История", "verify": "Проверка страницы", "document": "Вложение"}.get(op, "Источник")
    if isinstance(exc, errors.FloodError):
        wait = getattr(exc, "seconds", None)
        reason = "Telegram просит сделать паузу"
        if type(wait) is int and wait > 0:
            reason += f" минимум {wait} с"
    elif isinstance(exc, (TimeoutError, errors.TimedOutError, errors.TimeoutError)):
        reason = "истекло время ожидания ответа"
    elif isinstance(exc, Closed):
        reason = "не удалось подтвердить доступ или версию сообщения"
    elif isinstance(exc, Confused):
        reason = "данные Telegram не прошли проверку"
    elif isinstance(exc, errors.RPCError):
        reason = "Telegram отклонил запрос"
    elif isinstance(exc, OSError):
        reason = "нет связи с Telegram"
    else:
        reason = "сбой чтения из Telegram"
    return f"{stage}. {reason}."


async def pages(stream, args):
    reader, writer = await asyncio.open_unix_connection(sock=stream, limit=262144)
    try:
        async def rpc(i, method, params):
            req = dict(jsonrpc="2.0", id=i, method=method, params=params)
            writer.write(json.dumps(req).encode() + b"\n")
            await writer.drain()
            reply = json.loads(await reader.readline())
            require(reply["id"] == i)
            return reply["result"]

        await rpc(0, "initialize", {"protocolVersion": "2025-11-25"})
        query = {"chat_id": args.chat}
        if args.until:
            from datetime import datetime, timedelta, timezone
            end = datetime.strptime(args.until, "%Y-%m-%d").replace(tzinfo=timezone.utc)
            query.update(since=(end - timedelta(days=31)).isoformat(), until=end.isoformat())
        totals = dict(added=0, updated=0)
        calls = 0
        exporting = args.action == "export"
        for i in range(1, 21):
            for attempt in range(34 if exporting else 1):
                calls += 1
                if exporting:
                    args.position = f"Страница {i}, проход {attempt + 1}."
                res = await rpc(calls, "tools/call", {"name": "sync_history", "arguments": query})
                if exporting and res["isError"] and not args.problem:
                    args.problem = {
                        "busy": "Файл архива или блокировки уже существует.",
                        "space": "Недостаточно места на диске.",
                        "archive": "Ошибка чтения, проверки или записи локального архива.",
                        "changed": "Состав или версия сообщений изменились при загрузке.",
                        "No access, or no such chat.": "Не удалось подтвердить доступ.",
                    }.get(res["content"][0]["text"], "Не удалось проверить данные страницы.")
                require(not res["isError"])
                page = json.loads(res["content"][1]["text"])
                require(page["chat_id"] == args.chat)
                for key in ("added", "updated"):
                    value = page[key]
                    require(type(value) is int and 0 <= value <= 100)
                    totals[key] += value
                if exporting:
                    saved = page["files"]["saved"]
                    require(type(saved) is int and 0 <= saved <= 100)
                    print(f'{args.position} Новых сообщений {totals["added"]}, '
                          f'вложений в архиве {totals.get("saved", 0) + saved}.', flush=True)
                if not page.get("files", {}).get("deferred"):
                    break
                query.update(page["period"])
            for key in ("saved", "deferred", "unavailable", "storage_full", "too_large"):
                value = page.get("files", {}).get(key, 0)
                require(type(value) is int and 0 <= value <= 100)
                totals[key] = totals.get(key, 0) + value
            before = page["next_before_id"]
            more = page["more"]
            if not more or before is None:
                break
            require(type(before) is int and 0 < before < query.get("before_id", 2**31))
            query.update(page["period"], before_id=before)
        return dict(totals, pages=i, more=more, incomplete=True)
    finally:
        if writer.can_write_eof():
            writer.write_eof()
        writer.close()
        await writer.wait_closed()


async def collect(client, folder, node, session, args):
    import socket
    from telethon import errors
    from telethon_source.service import EXPORT_TIMEOUT, run_service
    deadline = time.monotonic() + COLLECT_SECONDS

    async def pause(op, exc):
        if not isinstance(exc, (errors.FloodWaitError, errors.FloodPremiumWaitError)):
            return False
        seconds = exc.seconds
        if type(seconds) is not int or not 1 <= seconds <= MAX_EXPORT_WAIT:
            return False
        delay = seconds + 1
        if time.monotonic() + delay + EXPORT_TIMEOUT >= deadline:
            return False
        print(f"{args.position} {source_problem(op, exc)} Через {delay} с продолжу автоматически.", flush=True)
        await asyncio.sleep(delay)
        return time.monotonic() + EXPORT_TIMEOUT < deadline

    if args.action == "export":
        client.export_pause = pause
    local, remote = socket.socketpair()
    with local, remote:
        worker = asyncio.create_task(run_service(client, session=session, node=str(node),
            state_dir=str(folder / "policy"), private_io=remote, export_chat=args.chat if args.action == "export" else None))
        request = asyncio.create_task(pages(local, args))
        try:
            done, _ = await asyncio.wait({worker, request}, timeout=COLLECT_SECONDS, return_when=asyncio.FIRST_COMPLETED)
            if not done and args.action == "export":
                args.problem = "Истекли 15 минут на загрузку."
            require(request in done)
            totals = request.result()
            require(await asyncio.wait_for(worker, 8) == 0)
            return totals
        finally:
            request.cancel()
            remote.close()
            if not worker.done():
                local.close()
            await asyncio.gather(request, return_exceptions=True)
            await asyncio.wait_for(asyncio.gather(worker, return_exceptions=True), 8)


def restore_peer(client, data, account, chat):
    from telethon.tl import types
    from telethon_source.adapter import parse_chat
    require(data["account"] == account and data["chat"] == chat)
    peer, raw = parse_chat(chat)
    key = data["access"]
    require(type(key) is int and -(2**63) <= key < 2**63)
    if isinstance(peer, types.PeerUser):
        entry = types.InputPeerUser(raw, key)
    elif isinstance(peer, types.PeerChannel):
        entry = types.InputPeerChannel(raw, key)
    else:
        require(key == 0)
        entry = types.InputPeerChat(raw)
    client.session.process_entities([entry])


async def operate(args, root, node):
    from telethon_source.adapter import TelethonSource, catalog, parse_chat
    keys = load(root / "account.json")
    account = keys["account"]
    if args.action != "dialogs":
        require(re.fullmatch("[a-z0-9][a-z0-9_-]{0,63}", args.project))
        parse_chat(args.chat)
        folder = root / (args.project + "." + args.chat)
        if args.action == "bind":
            require(0 <= args.files <= 256)
            folder.mkdir(mode=0o700, exist_ok=True)
        private(folder)
        peer = folder / "peer.json"
        if args.action == "revoke":
            policy(node, folder, args, account)
            print("Локальный доступ закрыт. Вход и копия сохранены.")
            return
        if args.action == "serve":
            from project_share import Grant
            grant = Grant(folder / "policy", load)
            sid = policy(node, folder, argparse.Namespace(action="sync", project=args.project, chat=args.chat), account)
            grant.check()
            require(sid in grant.expected["sessions"])
            bound, = grant.expected["grants"].values()
            require(0 <= args.files <= bound["archive"].get("maxMiB", 0))
        if args.action == "sync":
            sid = policy(node, folder, args, account)
            require(re.fullmatch("[a-f0-9]{32}", sid))
    client = new_client(keys, False)
    try:
        await timed(client.connect())
        source = await timed(TelethonSource.open(client))
        require(source.account == account)
        if args.action == "serve":
            restore_peer(client, load(peer), account, args.chat)
            await offer(source, args, pwd.getpwnam(args.to), grant)
            return
        if args.action == "sync":
            restore_peer(client, load(peer), account, args.chat)
            print(json.dumps(await collect(client, folder, node, sid, args)))
            return
        info = await timed(catalog(client, include_folders=False))
        require(info["account"] == account)
        if args.action == "dialogs":
            for chat in info["chats"]:
                title = "".join(c if c.isprintable() else " " for c in chat["title"])
                print(chat["id"], title)
            print("Показана первая страница, до 100 диалогов.")
            return
        require(args.action == "bind" and args.chat in [c["id"] for c in info["chats"]])
        dialog = await timed(source.dialog(args.chat))
        record = dict(account=account, chat=args.chat, access=getattr(dialog.peer, "access_hash", 0))
        try:
            save_new(peer, record)
        except FileExistsError:
            require(load(peer) == record)
        policy(node, folder, args, account)
        print("Чат подключен к локальному архиву.")
    finally:
        await close(client)


def export_preflight(args):
    import subprocess
    from datetime import date
    require(args.export_dir.is_absolute() and args.export_dir.parent.is_dir())
    require(args.export_dir.resolve() == args.export_dir)
    require((HERE / "server.mjs").is_file())
    require(args.node.is_absolute() and os.access(args.node, os.X_OK))
    require(re.fullmatch("[a-z0-9][a-z0-9_-]{0,63}", args.project))
    require(1 <= args.files <= 256)
    if args.until:
        require(date.fromisoformat(args.until).isoformat() == args.until)
    result = subprocess.run([args.node, HERE / "binding.mjs"], env={}, cwd="/",
                            input=json.dumps({"action": "check", "dest": str(args.export_dir)}).encode(),
                            capture_output=True, timeout=10, check=True)
    require(result.stdout == b"ok" and not result.stderr)


async def offer(src, args, user, grant=None):
    from project_share import Share
    require(user.pw_uid > 0)
    dialog = await timed(src.dialog(args.chat))
    title = "".join(c if c.isprintable() else " " for c in dialog.title)
    files = f"с документами и медиа до {args.files} МиБ" if args.files else "без файлов"
    print(f"Проект {args.project}. Чат [{args.chat}] {title}")
    print(f"Все программы пользователя {user.pw_name} смогут читать и сохранять всю доступную историю {files}.")
    print("После отключения уже полученные копии останутся у получателя. Отправка отключена.", flush=True)
    if visible("Чтобы открыть доступ, введите YES: ") != "YES":
        print("Выбор отменен.")
        return
    try:
        from contextlib import nullcontext
        lock = nullcontext()
        if grant is None:
            from access_book import Book
            book = Book()
            if book.exists():
                lock = book.lock(args.project + ".lock")
        with lock:
            if grant is None and book.exists():
                require(args.project not in book.read()["links"])
            await Share(src, args.project, args.chat, user.pw_uid, args.files, grant).run()
    except asyncio.CancelledError:
        print("Доступ закрыт.", flush=True)


async def export_once(client, account, args, node):
    import tempfile
    from telethon_source.adapter import catalog, TelethonSource
    client.export_stage = "catalog"
    info = await timed(catalog(client, include_folders=False))
    require(info["account"] == account)
    choices = info["chats"]
    require(choices and len({c["id"] for c in choices}) == len(choices))
    print("Первая страница диалогов. Выберите строку по номеру, сверив ID.")
    for i, chat in enumerate(choices, 1):
        title = "".join(c if c.isprintable() else " " for c in chat["title"])
        print(f'{i:3}  [{chat["id"]}]  {title}')
    if args.action == "export":
        print(f"Сохраним до 31 дня, вложения до {args.files} МиБ.", flush=True)
    index = visible("Номер строки (0 - отмена): ")
    if index == "0":
        return None
    require(re.fullmatch(r"[1-9][0-9]{0,2}", index) and int(index) <= len(choices))
    args.chat = choices[int(index) - 1]["id"]
    client.export_stage = "history"
    src = await timed(TelethonSource.open(client))
    require(src.account == account)
    if args.action == "share":
        await offer(src, args, pwd.getpwuid(os.getuid()))
        return
    await timed(src.dialog(args.chat))
    with tempfile.TemporaryDirectory(prefix="reader-once-", dir="/tmp") as work:
        folder = private(Path(work).resolve())
        sid = policy(node, folder, args, account)
        require(re.fullmatch("[a-f0-9]{32}", sid))
        print("Идет загрузка. При остановке уже записанные страницы останутся на диске.", flush=True)
        args.problem = None
        args.position = "Запуск."

        def report(op, exc):
            args.problem = source_problem(op, exc)

        client.export_error = report
        try:
            return await collect(client, folder, node, sid, args)
        except BaseException as exc:
            reason = args.problem or "Прерван обмен с локальным процессом чтения."
            print(f"Загрузка прервана. {args.position} {reason} Архив может быть частичным.", file=sys.stderr)
            if isinstance(exc, Exception):
                raise ExportStopped() from None
            raise


def summary(totals):
    if totals is None:
        print("Выбор отменен.")
        return
    print(f'Новых сообщений {totals["added"]}, обновлено {totals["updated"]}, страниц {totals["pages"]}.')
    print(f'Вложений в архиве за период {totals["saved"]}, отложено {totals["deferred"]}, '
          f'недоступно {totals["unavailable"]}, слишком больших {totals["too_large"]}, '
          f'не хватило квоты для {totals["storage_full"]}.')
    if totals["more"]:
        print("Достигнут предел страниц. Осталась более ранняя история.")
    print("Копия может быть неполной. Повторный запуск пополнит архив.", flush=True)


def command():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="action", required=True)
    export = commands.add_parser("export")
    export.add_argument("export_dir", type=Path)
    export.add_argument("--node", type=Path, required=True)
    export.add_argument("--project", default="local")
    export.add_argument("--files", type=int, default=256)
    export.add_argument("--until")
    for name in ("serve", "share"):
        p = commands.add_parser(name)
        p.add_argument("project")
        p.add_argument("--files", type=int, default=0)
        if name == "serve":
            p.add_argument("chat")
            p.add_argument("--to", required=True)
    for name in ("probe", "login", "dialogs"):
        commands.add_parser(name)
    for name in ("bind", "sync", "revoke"):
        p = commands.add_parser(name)
        p.add_argument("project")
        p.add_argument("chat")
        if name == "bind":
            p.add_argument("--files", type=int, nargs="?", const=64, default=0)
        if name == "sync":
            p.add_argument("--until")
    return parser.parse_args()


async def run(args, root, node):
    asyncio.get_running_loop().set_exception_handler(lambda *_: None)
    if args.action in ("share", "serve"):
        from project_link import project_name
        project_name(args.project)
        require(0 <= args.files <= 256)
        if args.action == "share":
            print("Временная служба Telegram. Доверяйте всем программам своего профиля. При обрыве проверьте Устройства.")
            return await login(None, args)
    if args.action == "export":
        export_preflight(args)
        print("Разовая выгрузка. Программы вашего профиля могут читать копию. При обрыве проверьте Устройства в Telegram.", flush=True)
        return await login(None, args)
    if args.action == "probe":
        print("Проба на доверенной машине. Вход временный. При обрыве проверьте Устройства в Telegram.", flush=True)
        return await login(None)
    if args.action == "login":
        root.mkdir(mode=0o700, exist_ok=True)
        private(root)
        lock = root / "login.lock"
        with lock.open("x"):
            try:
                await login(root)
            finally:
                lock.unlink()
        return
    await operate(args, private(root), node)


if __name__ == "__main__":
    try:
        options = command()
        asyncio.run(run(options, *environment(options.action in ("probe", "export", "share"))))
    except ExportStopped:
        sys.exit(1)
    except (Exception, KeyboardInterrupt):
        print("Операция прервана. Проверьте профиль, терминал и настройки. Данные входа сюда не пересылайте.", file=sys.stderr)
        sys.exit(1)
