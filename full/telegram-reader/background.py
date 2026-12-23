import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import re
import signal
import socket
import stat

import account
from access_book import Book, Permission, checked, token
from chat import NAME, entry_info, existing_archive, storage_path
from login_key import Keychain
from owner_picker import choose
from project import check_scope
from project_link import BACKGROUND, address, frame, peer_uid, receive, require


def target(request):
    root, name = Path(request["bind"]), request["name"]
    require(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir())
    require(re.fullmatch(NAME, name) and str(root).isprintable())
    try:
        dest, suffix = storage_path(request["storage"], root)
    except SystemExit as exc:
        raise ValueError() from exc
    key = name + "-" + suffix
    uid = os.getuid()
    require(not entry_info(Path(address(uid, uid, key))))
    folder = dest / ("telegram-" + key)
    if entry_info(folder):
        state, _, _ = existing_archive(folder, report=True)
        if state != "unstarted":
            return key, dest
    return key, None


async def reply(writer, message):
    writer.write(frame(message))
    await asyncio.wait_for(writer.drain(), 2)


class Service:
    def __init__(self, book, vault, picker=choose):
        self.book, self.vault, self.picker = book, vault, picker
        self.locked = False
        self.expired = False
        self.active = None
        self.clients = set()

    def credentials(self):
        try:
            keys = self.vault.read()
            require(keys and checked(keys["login"]) == self.book.read()["login"])
            self.locked = False
            return keys
        except Exception:
            self.locked = True
            raise

    @asynccontextmanager
    async def source(self, keys):
        from telethon.errors import UnauthorizedError
        from telethon_source.adapter import TelethonSource
        client = account.new_client(keys, False)
        try:
            await account.timed(client.connect())
            src = await account.timed(TelethonSource.open(client))
            require(src.account == keys["account"])
            self.expired = False
            yield src
        except UnauthorizedError:
            self.expired = True
            raise
        finally:
            await account.close(client)

    async def bind(self, request, keys, *, browse=None):
        from project_share import Share
        from telethon_source.adapter import DialogPages, catalog
        try:
            key, _ = target(request)
            state = self.book.read()
            require(state["login"] == keys["login"] and not state["links"].get(key))
        except (OSError, ValueError):
            return 4
        async with self.source(keys) as src:
            if browse:
                pages = DialogPages(src)
                chat = await browse(request["bind"], request["name"], pages)
                allowed = pages.rows
            else:
                page = await account.timed(catalog(src.client, include_folders=False))
                require(page["account"] == src.account)
                chat = await self.picker(request["bind"], request["name"], page["chats"])
                allowed = {row["id"] for row in page["chats"]}
            if not chat:
                return 2
            require(chat in allowed)
            dialog = await account.timed(src.dialog(chat))
            access = getattr(dialog.peer, "access_hash", 0)
            scope = Share(src, key, chat, os.getuid(), 256).scope
        return key, state["revision"], chat, access, scope

    def commit(self, request, pending):
        key, revision, chat, access, scope = pending
        try:
            with self.book.lock(key + ".lock"):
                actual, dest = target(request)
                require(actual == key)
                if dest:
                    check_scope(dest, key, scope)
                self.book.grant(key, revision, chat, access)
        except (OSError, ValueError):
            return 4
        return 0

    async def read(self, request, reader, writer, keys):
        from project_share import Share
        key = request["read"]
        permission = Permission(self.book, key, keys["login"], request["serial"])
        link = permission.check()
        async with self.source(keys) as src:
            chat = link["chat"]
            account.restore_peer(src.client, dict(link, account=src.account), src.account, chat)
            permission.check()
            share = Share(src, key, chat, os.getuid(), 256, permission)
            await share.send(writer, {"ready": True})
            task = asyncio.create_task(share.accept(reader, writer))
            try:
                while not task.done():
                    await asyncio.wait({task}, timeout=0.5)
                    permission.check()
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def pick(self, request, reader, writer, keys):
        gone = asyncio.create_task(reader.read(1))
        task = asyncio.create_task(self.bind(request, keys))
        try:
            done, _ = await asyncio.wait({task, gone}, timeout=250, return_when=asyncio.FIRST_COMPLETED)
            require(gone not in done and task in done)
            pending = task.result()
        finally:
            gone.cancel()
            task.cancel()
            await asyncio.gather(gone, task, return_exceptions=True)
        if isinstance(pending, int):
            return await reply(writer, {"code": pending})
        require(not reader.at_eof() and not writer.is_closing())
        challenge = token()
        await reply(writer, {"confirm": challenge})
        ack = await asyncio.wait_for(receive(reader, 512), 5)
        require(ack == {"commit": challenge} and not reader.at_eof() and not writer.is_closing())
        await reply(writer, {"code": self.commit(request, pending)})

    async def accept(self, reader, writer):
        task = asyncio.current_task()
        self.clients.add(task)
        try:
            require(peer_uid(writer.get_extra_info("socket")) == os.getuid())
            request = await asyncio.wait_for(receive(reader, 8192), 5)
            if request == {"status": 1}:
                status = "locked" if self.locked else "ready"
                if self.expired:
                    status = "expired"
                if self.active:
                    status = "busy"
                return await reply(writer, {"service": status, "menu": 1})
            bind = set(request) == {"bind", "name", "storage"}
            require(bind or set(request) == {"read", "serial"})
            if self.active:
                return await reply(writer, {"code": 3} if bind else {"error": "busy"})
            self.active = task
            try:
                with self.book.lock("session.lock"):
                    keys = self.credentials()
                    if bind:
                        await self.pick(request, reader, writer, keys)
                    else:
                        await self.read(request, reader, writer, keys)
            except BlockingIOError:
                await reply(writer, {"code": 3} if bind else {"error": "busy"})
        except Exception:
            pass
        finally:
            if self.active is task:
                self.active = None
            self.clients.discard(task)
            writer.close()

    async def serve(self, path, ready, stop):
        with self.book.lock("daemon.lock"), socket.socket(socket.AF_UNIX) as sock:
            previous = entry_info(path)
            if previous:
                require(stat.S_ISSOCK(previous.st_mode) and previous.st_uid == os.getuid())
                path.unlink()
            sock.bind(str(path))
            created = path.lstat()
            try:
                path.chmod(0o600)
                server = await asyncio.start_unix_server(self.accept, sock=sock, backlog=8)
                async with server:
                    ready.set()
                    await stop.wait()
            finally:
                for task in self.clients:
                    task.cancel()
                await asyncio.gather(*self.clients, return_exceptions=True)
                if entry_info(path) and os.path.samestat(path.lstat(), created):
                    path.unlink()


async def run():
    service = Service(Book(), Keychain())
    try:
        service.credentials()
    except Exception:
        pass
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda *_: None)
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    path = Path(address(os.getuid(), os.getuid(), BACKGROUND))
    await service.serve(path, asyncio.Event(), stop)
