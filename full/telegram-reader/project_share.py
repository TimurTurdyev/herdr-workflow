import asyncio
import hashlib
import json
import os
import socket
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path

from telethon import errors

from project_link import BATCH, address, frame, peer_uid, receive, require
from telethon_source.adapter import CHUNK, Closed, TelethonSource


class ReadFailure(Exception):
    pass


class Grant:
    def __init__(self, path, load):
        self.path = path
        self.load = load
        self.expected = load(path / "state.json")

    def check(self):
        require(self.load(self.path / "state.json") == self.expected)

    @contextmanager
    def output(self):
        # The same lock as revoke. Nothing new enters the socket after withdrawal.
        lock = self.path / "state.lock"
        with lock.open("xb") as f:
            try:
                self.check()
                yield
            finally:
                if os.path.samestat(os.fstat(f.fileno()), lock.lstat()):
                    lock.unlink()


class Share:
    def __init__(self, src, project, chat, user, files, grant=None):
        require(0 <= files <= 256 and src.export_chat is None)
        self.src, self.project, self.chat = src, project, chat
        self.user, self.maximum, self.grant = user, files * CHUNK, grant
        self.scope = hashlib.sha256(json.dumps([src.account, project, chat]).encode()).hexdigest()
        self.active = None
        self.blocked = False
        self.ready = asyncio.Event()
        src.export_chat = chat

    def check(self):
        if self.grant:
            self.grant.check()

    async def send(self, writer, data):
        packet = frame(data)
        with self.grant.output() if self.grant else nullcontext():
            writer.write(packet)
        await asyncio.wait_for(writer.drain(), 2)

    async def restore(self):
        client = self.src.client
        self.check()
        await client.disconnect()
        self.check()
        await client.connect()
        self.check()
        fresh = await TelethonSource.open(client)
        self.check()
        require(fresh.account == self.src.account)
        fresh.export_chat = self.chat
        await fresh.dialog(self.chat)
        self.check()
        self.src = fresh

    async def fetch(self, writer, call):
        if self.blocked:
            raise ReadFailure("restart")
        for attempt in range(2):
            self.check()
            try:
                return await asyncio.wait_for(call(), 25)
            except (errors.FloodWaitError, errors.FloodPremiumWaitError) as exc:
                delay = exc.seconds
                if attempt or type(delay) is not int or not 1 <= delay <= 120:
                    raise
                await self.send(writer, {"wait": delay + 1})
                await asyncio.sleep(delay + 1)
            except errors.FloodError:
                raise
            except ConnectionError:
                if attempt or self.src.client.is_connected():
                    raise ReadFailure("offline") from None
                # A cancelled handshake must also block the next local client.
                self.blocked = True
                try:
                    await asyncio.wait_for(self.restore(), 25)
                except Exception:
                    raise ReadFailure("restart") from None
                self.blocked = False
            except asyncio.TimeoutError:
                raise ReadFailure("timeout") from None
            except Exception:
                raise ReadFailure("source") from None

    def offer(self, page, docs):
        docs.clear()
        for row in page["messages"]:
            require(row["chat_id"] == self.chat)
            if self.maximum and row["document"]:
                docs[row["id"]] = row["signature"], row["document"]
            elif not self.maximum:
                row["document"] = None
        return page

    async def answer(self, request, writer, docs):
        if set(request) == {"before"}:
            before = request["before"]
            require(before is None or type(before) is int and 0 < before < 2**31)
            until = int(time.time() * 1000) + 1000
            page = await self.fetch(writer, lambda: self.src.archive_page(self.chat, 0, until, 100, before))
            return self.offer(page, docs)
        if set(request) == {"ids"}:
            ids = request["ids"]
            require(type(ids) is list and 0 < len(ids) <= BATCH and len(set(ids)) == len(ids))
            require(all(type(mid) is int and 0 < mid < 2**31 for mid in ids))
            page = await self.fetch(writer, lambda: self.src.verify(self.chat, ids))
            return self.offer(page, docs)
        hashes = set(request) == {"hashes", "offset"}
        require((hashes or set(request) == {"file", "offset"}) and self.maximum)
        mid, offset = request["hashes" if hashes else "file"], request["offset"]
        require(type(mid) is int and mid in docs and type(offset) is int and
                0 <= offset < self.maximum and (hashes or offset % CHUNK == 0))
        sig, key = docs[mid]

        async def read_part():
            try:
                opts = {"hashes": True} if hashes else {}
                part = await self.src.document(self.chat, mid, sig, offset, self.maximum, **opts)
            except Closed:
                self.check()
                await self.src.dialog(self.chat)
                return {"status": "changed"}
            require((part["chat_id"], part["id"], part["signature"], part["document"]) == (self.chat, mid, sig, key))
            return part["file"]

        return await self.fetch(writer, read_part)

    async def exchange(self, reader, writer):
        intro = await asyncio.wait_for(receive(reader, 512), 5)
        require(intro == {"project": self.project})
        await self.send(writer, {"scope": self.scope, "maximum": self.maximum, "hashes": 1, "forwards": 1})
        docs = {}
        while True:
            req = await asyncio.wait_for(receive(reader, 512), 180)
            # One request at a time. EOF during a pause must cancel the Telegram call.
            closed = asyncio.create_task(reader.read(1))
            task = asyncio.create_task(self.answer(req, writer, docs))
            try:
                done, _ = await asyncio.wait({task, closed}, return_when=asyncio.FIRST_COMPLETED)
                require(closed not in done)
                reply = task.result()
            finally:
                closed.cancel()
                task.cancel()
                await asyncio.gather(closed, task, return_exceptions=True)
            await self.send(writer, reply)

    async def accept(self, reader, writer):
        try:
            require(peer_uid(writer.get_extra_info("socket")) == self.user and self.active is None)
            self.active = asyncio.current_task()
            try:
                await self.exchange(reader, writer)
            except ReadFailure as exc:
                await self.send(writer, {"error": exc.args[0]})
            except errors.FloodError as exc:
                delay = getattr(exc, "seconds", None)
                await self.send(writer, {"pause": delay if type(delay) is int and delay > 0 else None})
        except Exception:
            pass
        finally:
            writer.close()
            if self.active is asyncio.current_task():
                self.active = None

    async def run(self):
        self.check()
        path = Path(address(os.getuid(), self.user, self.project))
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(path))
            created = path.lstat()
            try:
                path.chmod(0o600 if self.user == os.getuid() else 0o666)
                server = await asyncio.start_unix_server(self.accept, sock=sock, backlog=4)
                async with server:
                    print("Чтение доступно. Для остановки нажмите Ctrl+C.", flush=True)
                    self.ready.set()
                    while True:
                        await asyncio.sleep(1)
                        self.check()
            finally:
                if self.active:
                    task = self.active
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                if path.exists() and os.path.samestat(path.lstat(), created):
                    path.unlink()
