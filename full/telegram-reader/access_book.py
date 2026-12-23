from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import secrets

from account import load
from project import outside_git, plain, private
from project_link import require


def directory():
    return Path(pwd.getpwuid(os.getuid()).pw_dir) / ".workflow-chat"


def token():
    return secrets.token_hex(16)


def checked(value):
    require(type(value) is str and re.fullmatch("[0-9a-f]{32}", value))
    return value


def validate(data):
    require(isinstance(data, dict) and set(data) == {"login", "revision", "links"})
    require(isinstance(data["links"], dict))
    if data["login"] is None:
        require(not any(data["links"].values()))
    else:
        checked(data["login"])
    checked(data["revision"])
    for key, link in data["links"].items():
        require(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,23}-[0-9a-f]{32}", key))
        if link is not None:
            require(isinstance(link, dict) and set(link) == {"chat", "access", "serial"})
            require(isinstance(link["chat"], str))
            require(re.fullmatch("-?[1-9][0-9]{0,18}", link["chat"]))
            require(type(link["access"]) is int and -(2**63) <= link["access"] < 2**63)
            checked(link["serial"])
    return data


class Book:
    def __init__(self, root=None):
        self.root = root if root is not None else directory()
        self.path = self.root / "access.json"

    def exists(self):
        try:
            self.root.lstat()
        except FileNotFoundError:
            return False
        private(self.root, False)
        require(self.root.resolve() == self.root)
        outside_git(self.root)
        try:
            self.path.lstat()
        except FileNotFoundError:
            return False
        plain(self.path)
        return True

    @contextmanager
    def lock(self, name="access.lock"):
        private(self.root, False)
        require(self.root.resolve() == self.root)
        outside_git(self.root)
        path = self.root / name
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            fd = os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            fd = os.open(path, flags)
            created = False
        else:
            created = True
        try:
            if created:
                os.fchmod(fd, 0o600)
            require(os.path.samestat(plain(path), os.fstat(fd)))
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)

    def read(self):
        require(self.exists())
        return validate(load(self.path))

    def write(self, data):
        private(self.root, False)
        outside_git(self.root)
        data["revision"] = token()
        raw = json.dumps(validate(data), separators=(",", ":")).encode()
        require(len(raw) < 65536)
        temp = self.root / ("." + token())
        with temp.open("xb") as out:
            try:
                os.fchmod(out.fileno(), 0o600)
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
                os.replace(temp, self.path)
            finally:
                temp.unlink(missing_ok=True)

    def reset(self, login):
        with self.lock():
            data = self.read() if self.exists() else {"links": {}}
            if data.get("login") != login:
                self.write(dict(login=login, links=dict.fromkeys(data["links"])))

    def forget(self):
        with self.lock():
            if not self.exists():
                return
            try:
                data = self.read()
            except (ValueError, RecursionError):
                self.path.rename(self.root / ("damaged-" + token()))
                print("Поврежденный список отложен в папке службы.")
                return
            self.write(dict(login=None, links=dict.fromkeys(data["links"])))

    def revoke(self, key=None, expected_serial=None):
        with self.lock():
            data = self.read()
            if expected_serial is not None:
                link = data["links"].get(key)
                require(link and link["serial"] == expected_serial)
            if key is None:
                data["links"] = dict.fromkeys(data["links"])
            elif key in data["links"]:
                data["links"][key] = None
            self.write(data)

    def grant(self, key, revision, chat, access):
        with self.lock():
            data = self.read()
            require(data["revision"] == revision and not data["links"].get(key))
            data["links"][key] = dict(chat=chat, access=access, serial=token())
            self.write(data)


class Permission:
    def __init__(self, book, key, login, serial):
        self.book, self.key, self.login, self.serial = book, key, login, checked(serial)

    def check(self):
        data = self.book.read()
        require(data["login"] == self.login)
        link = data["links"].get(self.key)
        require(link and link["serial"] == self.serial)
        return link

    @contextmanager
    def output(self):
        with self.book.lock():
            self.check()
            yield
