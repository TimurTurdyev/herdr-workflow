import asyncio
import ctypes
import hashlib
import json
import os
import re
import socket
import struct
import sys


def require(ok):
    if not ok:
        raise ValueError()


def project_name(name):
    require(isinstance(name, str) and re.fullmatch("[a-z0-9][a-z0-9_-]{0,63}", name))
    return name


def address(owner, user, project):
    key = f"{owner}/{user}/{project_name(project)}".encode("ascii")
    return "/tmp/reader-" + hashlib.sha256(key).hexdigest()[:40] + ".sock"


def peer_uid(sock):
    if sys.platform == "darwin":
        uid, gid = ctypes.c_uint(), ctypes.c_uint()
        require(ctypes.CDLL(None).getpeereid(sock.fileno(), ctypes.byref(uid), ctypes.byref(gid)) == 0)
        return uid.value
    if sys.platform == "linux":
        return struct.unpack("iII", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
    raise ValueError()


def frame(msg):
    raw = json.dumps(msg, ensure_ascii=False, allow_nan=False).encode()
    require(len(raw) <= 4 * 1024**2)
    return struct.pack(">I", len(raw)) + raw


async def receive(reader, limit=4 * 1024**2):
    size, = struct.unpack(">I", await reader.readexactly(4))
    require(0 < size <= limit)
    obj = json.loads(await reader.readexactly(size))
    require(type(obj) is dict)
    return obj


async def connect(owner, project):
    reader, writer = await asyncio.wait_for(
        asyncio.open_unix_connection(address(owner, os.getuid(), project)), 5)
    try:
        require(peer_uid(writer.get_extra_info("socket")) == owner)
        return reader, writer
    except BaseException:
        writer.close()
        raise


BACKGROUND = "workflow-chat-background-v2"
# Messages asked by number at once: the request has to fit the 512 bytes the service reads.
BATCH = 20


async def control(message, timeout=3):
    reader, writer = await connect(os.getuid(), BACKGROUND)
    try:
        writer.write(frame(message))
        await asyncio.wait_for(writer.drain(), 3)
        answer = await asyncio.wait_for(receive(reader, 512), timeout)
        if "bind" in message and set(answer) == {"confirm"}:
            writer.write(frame({"commit": answer["confirm"]}))
            await asyncio.wait_for(writer.drain(), 2)
            answer = await asyncio.wait_for(receive(reader, 512), 6)
        return answer
    finally:
        writer.close()
