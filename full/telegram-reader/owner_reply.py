import asyncio
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
import errno
import hashlib
import json
import logging
import os
from pathlib import Path
import pwd
import re
import resource
import secrets
import signal
import sys
import time
import unicodedata

import account
from access_book import Book, Permission
from background import Service
from chat import NAME, storage_path
from desktop import database, merged_row, positive
import inbox
from login_key import Keychain
import project
from project_link import require
from transcript import short

HELPER = Path(__file__).resolve().with_suffix(".swift")
LIMIT = 4096
DIALOG = 360
CHECK = 45
FINAL = 75
PATIENCE = 20
JOINERS = "\u200c\u200d"
FIELDS = ("id", "chat_id", "date", "text", "reply_to")


class Cancelled(Exception):
    pass


class Attempt:
    started = False
    confirmed = False


def clean(text):
    text = re.sub("\r\n|[\r\u2028\u2029]", "\n", text)
    return "".join(c for c in text if c in "\n\t" + JOINERS or unicodedata.category(c) not in ("Cc", "Cf", "Cs"))


def content(row):
    return [row.get(name) for name in FIELDS] + [row["author"]["id"]]


def seal(request, text):
    parts = [request[name] for name in ("nonce", "account", "chat", "mid", "expires")]
    return hashlib.sha256("\n".join([*parts, text]).encode()).hexdigest()


def accept(request, raw):
    answer = json.loads(raw)
    require(isinstance(answer, dict) and set(answer) == {"text", "proof"})
    text = answer["text"]
    require(isinstance(text, str) and text.strip() and clean(text) == text)
    require(len(text.encode("utf-16-le")) <= LIMIT * 2)
    require(answer["proof"] == seal(request, text))
    return text


async def native(request):
    home = pwd.getpwuid(os.getuid()).pw_dir
    proc = await asyncio.create_subprocess_exec(
        "/usr/bin/swift", str(HELPER), cwd="/", start_new_session=True,
        env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": home, "LANG": "en_US.UTF-8"},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        # stdin stays open: the helper quits on EOF if this process dies.
        proc.stdin.write(json.dumps(request).encode() + b"\n")
        await proc.stdin.drain()
        raw = await proc.stdout.read()
        code = await proc.wait()
    finally:
        if proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            await proc.wait()
    if code == 6:
        raise Cancelled()
    require(code == 0)
    return raw


async def ask(request):
    try:
        return accept(request, await asyncio.wait_for(native(request), DIALOG + 10))
    except TimeoutError:
        raise Cancelled() from None
    except OSError:
        raise ValueError() from None


async def hold(stack, make, patience):
    limit = time.monotonic() + patience
    while True:
        try:
            return stack.enter_context(make())
        except BlockingIOError:
            if time.monotonic() >= limit:
                raise
        await asyncio.sleep(0.5)


class Reply:
    def __init__(self, storage, name, tag, mid, attempt):
        require(re.fullmatch(NAME, name) and project.fingerprint(tag))
        dest, suffix = storage_path(storage)
        self.name, self.tag, self.mid = name, tag, positive(mid, 2**31)
        self.key = name + "-" + suffix
        self.folder = project.archive_path(dest, self.key)
        self.attempt = attempt
        self.book = Book()
        self.service = Service(self.book, Keychain())
        self.serial = self.link = self.login = None

    @contextmanager
    def original(self):
        with database(self.folder, False) as (db, extended, scope):
            serial = inbox.serial_for(self.key)
            saved = inbox.validate_page(self.folder, self.key, self.tag, db)
            require(saved[0] == scope and serial)
            if serial != (self.serial or serial):
                raise inbox.Changed()
            self.serial = serial
            if not db.execute("SELECT 1 FROM messages WHERE id=?", (self.mid,)).fetchone():
                raise ValueError()
            row = merged_row(db, extended, self.mid)
            require(row["source"] == "telegram" and row["type"] == "message" and not row["fwd_from"])
            require(isinstance(row["text"], str) and row["text"].strip())
            yield row, scope

    def check(self, permission):
        try:
            link = permission.check()
        except ValueError:
            raise inbox.Changed() from None
        if self.link not in (None, link):
            raise inbox.Changed()
        self.link = link
        return link

    def credentials(self):
        try:
            keys = self.service.credentials()
        except Exception:
            raise ConnectionError() from None
        if self.login not in (None, keys["login"]):
            raise inbox.Changed()
        self.login = keys["login"]
        return keys

    @asynccontextmanager
    async def verified(self, patience=0):
        from project_share import Share
        async with AsyncExitStack() as stack:
            await hold(stack, lambda: self.book.lock("session.lock"), patience)
            row, scope = await hold(stack, self.original, patience)
            keys = self.credentials()
            permission = Permission(self.book, self.key, self.login, self.serial)
            link = self.check(permission)
            chat = link["chat"]
            if row["chat_id"] != chat:
                raise inbox.Changed()
            src = await stack.enter_async_context(self.service.source(keys))
            account.restore_peer(src.client, dict(link, account=src.account), src.account, chat)
            require(Share(src, self.key, chat, os.getuid(), 0).scope == scope)
            dialog = await account.timed(src.dialog(chat))
            found = (await account.timed(src.verify(chat, [self.mid])))["messages"]
            if len(found) != 1 or found[0].get("fwd_from") or content(found[0]) != content(row):
                raise inbox.Changed()
            self.check(permission)
            yield src, dialog, found[0], permission

    async def run(self):
        with self.book.lock("reply.lock"):
            async with asyncio.timeout(CHECK):
                async with self.verified() as (src, dialog, seen, _):
                    from telethon_source.adapter import person
                    expires = int(time.time()) + DIALOG + FINAL
                    request = dict(
                        title=short(clean(dialog.title), 100), owner=short(clean(person(src.me)), 100),
                        author=short(clean(seen["author"]["name"]), 100), original=clean(seen["text"]),
                        account=src.account, chat=dialog.id, mid=str(self.mid), expires=str(expires),
                        nonce=secrets.token_hex(32), seconds=DIALOG)
            text = await ask(request)
            async with asyncio.timeout(FINAL):
                async with self.verified(PATIENCE) as (src, dialog, now, permission):
                    if content(now) != content(seen) or (src.account, dialog.id) != (request["account"], request["chat"]):
                        raise inbox.Changed()
                    await self.send(src.client, dialog.peer, text, permission, expires)

    async def send(self, client, peer, text, permission, expires):
        from telethon.tl import functions, types
        number = secrets.randbelow(2**63 - 1) + 1
        message = functions.messages.SendMessageRequest(
            peer, text, no_webpage=True, reply_to=types.InputReplyToMessage(self.mid), random_id=number)
        # Revoke takes the same lock: it is either seen here or refused until the answer.
        async with AsyncExitStack() as stack:
            await hold(stack, self.book.lock, PATIENCE)
            self.check(permission)
            if time.time() >= expires:
                raise Cancelled()
            self.attempt.started = True
            answer = await account.timed(client(message))
        if isinstance(answer, types.UpdateShortSentMessage):
            self.attempt.confirmed = answer.id > 0
        elif isinstance(answer, (types.Updates, types.UpdatesCombined)):
            self.attempt.confirmed = any(isinstance(item, types.UpdateMessageID) and item.random_id == number
                                         and item.id > 0 for item in answer.updates)


def outcome(error):
    from telethon.errors import RPCError
    from telethon_source.adapter import Closed
    if isinstance(error, (Cancelled, asyncio.CancelledError, KeyboardInterrupt)):
        return 6
    if isinstance(error, (BlockingIOError, project.ServiceBusy)):
        return 2
    if isinstance(error, (inbox.Changed, Closed)):
        return 3
    if isinstance(error, (ConnectionError, TimeoutError, asyncio.IncompleteReadError, RPCError)):
        return 5
    if isinstance(error, project.NoSpace):
        return 4
    if isinstance(error, OSError):
        return {errno.ENOSPC: 4, errno.EDQUOT: 4, errno.ENOENT: 3}.get(error.errno, 1)
    return 1


async def supervise(storage, name, tag, mid, attempt):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda *_: None)
    task = asyncio.current_task()
    for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        loop.add_signal_handler(number, task.cancel)
    await Reply(storage, name, tag, mid, attempt).run()


def run(storage, name, tag, mid):
    attempt = Attempt()
    try:
        require(sys.platform == "darwin" and os.getuid() == os.geteuid() != 0)
        os.umask(0o077)
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        logging.disable(logging.CRITICAL)
        sys.path.insert(1, str(Path(sys.executable).parent.parent / "lib" / "python3.12" / "site-packages"))
        asyncio.run(supervise(storage, name, tag, mid, attempt))
        code = 7
    except BaseException as error:
        try:
            code = outcome(error)
        except BaseException:
            code = 1
    if attempt.confirmed:
        return 0
    return 7 if attempt.started else code
