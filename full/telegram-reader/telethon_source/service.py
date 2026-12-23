# The owner's service: takes an authorized Telethon client made by the owner, starts the Reader as an MCP server
# on this process's stdio and answers it over a socketpair the Reader inherits. No port, no socket path, no RPC menu.
import asyncio
import fcntl
import json
import os
import re
import select
import shutil
import signal
import socket
import stat
import struct

from .adapter import Closed, TelethonSource, Unfit

PROTOCOL = 1
MAX_FRAME = 4 * 1024 * 1024
TIMEOUT = 10
EXPORT_TIMEOUT = 25
GRACE = 5
SERVER = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.mjs")
SESSION_CHARS = set("0123456789abcdef")


class Gone(Exception):
    pass


def _quiet(loop, context):
    pass


def _say(text):
    try:
        os.write(2, f"telegram-reader service: {text}\n".encode())
    except OSError:
        pass


async def _recv(loop, sock):
    head = b""
    while len(head) < 4:
        part = await loop.sock_recv(sock, 4 - len(head))
        if not part:
            raise Gone()
        head += part
    n = struct.unpack(">I", head)[0]
    if n == 0 or n > MAX_FRAME:
        raise Gone()
    body = bytearray()
    while len(body) < n:
        part = await loop.sock_recv(sock, min(65536, n - len(body)))
        if not part:
            raise Gone()
        body += part
    try:
        msg = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise Gone() from None
    if not isinstance(msg, dict):
        raise Gone()
    return msg


def _frame(msg):
    body = json.dumps(msg, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_FRAME:
        body = json.dumps({"id": msg["id"], "ok": False}).encode()
    return struct.pack(">I", len(body)) + body


def _int(v, lo, hi):
    return isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi


def _str(v):
    return isinstance(v, str) and 0 < len(v) <= 20


MS_MAX = 8_640_000_000_000_000


async def _dispatch(src, op, a):
    if not isinstance(a, dict):
        raise ValueError()
    if src.export_chat is not None and (op not in ("archivePage", "verify", "document") or a.get("chat") != src.export_chat):
        raise Closed()
    if op == "chats" and set(a) == {"ids"} and isinstance(a["ids"], list) and len(a["ids"]) <= 1000 and all(map(_str, a["ids"])):
        return await src.chats(a["ids"])
    if op == "archivePage" and set(a) == {"chat", "since", "until", "limit", "before"} and _str(a["chat"]):
        if (_int(a["limit"], 1, 100) and _int(a["since"], 0, MS_MAX) and _int(a["until"], 1, MS_MAX)
                and 0 < a["until"] - a["since"] <= 31 * 86400000
                and (a["before"] is None or _int(a["before"], 1, 2**31 - 1))):
            return await src.archive_page(a["chat"], a["since"], a["until"], a["limit"], a["before"])
    if op == "verify" and set(a) == {"chat", "ids"} and _str(a["chat"]):
        ids = a["ids"]
        if isinstance(ids, list) and len(ids) <= 100 and all(_int(i, 1, 2**31 - 1) for i in ids) and len(set(ids)) == len(ids):
            return await src.verify(a["chat"], ids)
    if op == "document" and set(a) == {"chat", "id", "signature", "offset", "maximum"} and _str(a["chat"]):
        if (_int(a["id"], 1, 2**31 - 1) and isinstance(a["signature"], str) and re.fullmatch("[0-9a-f]{64}", a["signature"])
                and _int(a["maximum"], 1, 256 * 1024**2) and _int(a["offset"], 0, a["maximum"] - 1)):
            return await src.document(a["chat"], a["id"], a["signature"], a["offset"], a["maximum"])
    if op == "history" and set(a) == {"chat", "since", "until", "limit"} and _str(a["chat"]) and _int(a["limit"], 1, 100) \
            and _int(a["since"], 0, MS_MAX) and _int(a["until"], 1, MS_MAX) and a["since"] < a["until"]:
        return await src.history(a["chat"], a["since"], a["until"], a["limit"])
    if op == "search" and set(a) == {"chat", "since", "until"} and _str(a["chat"]) \
            and _int(a["since"], 0, MS_MAX) and _int(a["until"], 1, MS_MAX) and a["since"] < a["until"]:
        return await src.search(a["chat"], a["since"], a["until"])
    if op == "context" and set(a) == {"chat", "message", "neighbors"} and _str(a["chat"]) \
            and _int(a["message"], 1, 2**53) and _int(a["neighbors"], 0, 10):
        return await src.context(a["chat"], a["message"], a["neighbors"])
    if op == "folderChats" and set(a) == {"folder"} and _int(a["folder"], 2, 2**31):
        return await src.folder_chats(a["folder"])
    raise ValueError()


async def _answer(src, rid, op, a):
    try:
        timeout = EXPORT_TIMEOUT if src.export_chat is not None else TIMEOUT
        try:
            result = await asyncio.wait_for(_dispatch(src, op, a), timeout)
        except Exception as exc:
            pause = getattr(src.client, "export_pause", None) if src.export_chat is not None else None
            if not pause or not await pause(op, exc):
                raise
            result = await asyncio.wait_for(_dispatch(src, op, a), timeout)
        return {"id": rid, "ok": True, "result": result}
    except Exception as exc:
        report = getattr(src.client, "export_error", None) if src.export_chat is not None else None
        if report:
            report(op, exc)
        if isinstance(exc, Closed):
            return {"id": rid, "ok": False, "closed": True}
        return {"id": rid, "ok": False}


async def _cancel(tasks):
    for task in tasks:
        task.cancel()
    done, pending = await asyncio.wait(tasks, timeout=1)
    for task in pending:
        task.cancel()
    await asyncio.gather(*done, return_exceptions=True)


async def _serve(sock, src, proc, lost):
    loop = asyncio.get_running_loop()
    lock = asyncio.Lock()
    tasks = {}

    async def send(msg):
        async with lock:
            await loop.sock_sendall(sock, _frame(msg))

    async def one(rid, op, a):
        try:
            msg = await _answer(src, rid, op, a)
        except asyncio.CancelledError:
            msg = {"id": rid, "ok": False}
        finally:
            tasks.pop(rid, None)
        try:
            if not lost.done():
                await send(msg)
        except OSError:
            pass

    async def reader():
        while True:
            msg = await _recv(loop, sock)
            if lost.done():
                return
            if set(msg) == {"cancel"} and _int(msg["cancel"], 1, 2**53):
                t = tasks.get(msg["cancel"])
                if t:
                    t.cancel()
                continue
            if set(msg) != {"id", "op", "args"} or not _int(msg["id"], 1, 2**53) or msg["id"] in tasks:
                raise Gone()
            tasks[msg["id"]] = asyncio.ensure_future(one(msg["id"], msg["op"], msg["args"]))

    read = asyncio.ensure_future(reader())
    done = asyncio.ensure_future(proc.wait())
    try:
        await asyncio.wait({read, done, lost}, return_when=asyncio.FIRST_COMPLETED)
        # The Reader closes the link right before it exits on its own.
        if not done.done() and not lost.done():
            await asyncio.wait({done, lost}, timeout=GRACE, return_when=asyncio.FIRST_COMPLETED)
        if lost.done() and proc.returncode is None:
            for task in list(tasks.values()):
                task.cancel()
            proc.terminate()
            await asyncio.wait({done}, timeout=2)
    finally:
        if proc.returncode is None:
            proc.kill()
        await _cancel([read, *tasks.values()])
        await done
    return 1 if lost.done() else proc.returncode


async def run_service(client, *, session, state_dir=None, node=None, owner_fd=None, private_io=None, export_chat=None):
    """Serves the Reader on stdio for one session until the MCP client closes it. Returns the exit code."""
    if not (isinstance(session, str) and len(session) == 32 and set(session) <= SESSION_CHARS):
        raise ValueError("session: the 32-hex ID printed by owner.mjs session add")
    if state_dir is not None and not (isinstance(state_dir, str) and os.path.isabs(state_dir)):
        raise ValueError("state_dir: an absolute path")
    if export_chat is not None and (private_io is None or not _str(export_chat)):
        raise ValueError("private export requires a dedicated channel")
    node = node or shutil.which("node")
    if not node or not os.path.isabs(node):
        raise RuntimeError("node is not found")
    loop = asyncio.get_running_loop()
    lost = loop.create_future()

    def disconnect():
        loop.remove_reader(owner_fd)
        if not lost.done():
            lost.set_result(None)

    if owner_fd is not None:
        if (type(owner_fd) is not int or owner_fd < 3 or not stat.S_ISFIFO(os.fstat(owner_fd).st_mode)
                or fcntl.fcntl(owner_fd, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY):
            raise ValueError("owner_fd: expected the read end of a dedicated pipe")
        if select.select([owner_fd], [], [], 0)[0]:
            return 1
        loop.add_reader(owner_fd, disconnect)
    handler = loop.get_exception_handler()
    loop.set_exception_handler(_quiet)
    try:
        return await _run(loop, client, session, state_dir, node, lost, private_io, export_chat)
    finally:
        loop.set_exception_handler(handler)
        if owner_fd is not None:
            loop.remove_reader(owner_fd)


async def _run(loop, client, session, state_dir, node, lost, private_io, export_chat):
    try:
        opening = asyncio.create_task(TelethonSource.open(client))
        try:
            await asyncio.wait({opening, lost}, timeout=TIMEOUT, return_when=asyncio.FIRST_COMPLETED)
            if lost.done():
                return 1
            if not opening.done():
                raise asyncio.TimeoutError()
            src = opening.result()
            src.export_chat = export_chat
        finally:
            await _cancel([opening])
    except Exception as exc:
        report = getattr(client, "export_error", None) if export_chat is not None else None
        if report:
            report("open", exc)
        elif isinstance(exc, asyncio.TimeoutError):
            _say("Telegram did not answer")
        elif isinstance(exc, Unfit):
            _say(str(exc))
        else:
            _say("the source did not open")
        return 1
    ours, theirs = socket.socketpair()
    try:
        ours.setblocking(False)
        proc = await asyncio.create_subprocess_exec(
            node, SERVER, "--source-fd", str(theirs.fileno()),
            stdin=private_io, stdout=private_io, stderr=None if private_io is None else asyncio.subprocess.DEVNULL,
            pass_fds=(theirs.fileno(),), env={}, cwd="/")
    finally:
        theirs.close()
    stop = lambda: proc.returncode is None and proc.kill()  # noqa: E731
    def interrupt():
        if not lost.done():
            lost.set_result(None)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        loop.add_signal_handler(sig, interrupt)
    try:
        if lost.done():
            stop()
            await proc.wait()
            return 1
        hello = {"type": "hello", "protocol": PROTOCOL, "kind": "telethon", "account": src.account,
                 "session": session, "state": state_dir}
        if export_chat is not None:
            hello["exportChat"] = export_chat
        await loop.sock_sendall(ours, _frame(hello))
        code = await _serve(ours, src, proc, lost)
    except (Gone, OSError):
        stop()
        code = await proc.wait()
        _say("the link to the reader broke")
    finally:
        ours.close()
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            loop.remove_signal_handler(sig)
    return 0 if code == 0 else 1
