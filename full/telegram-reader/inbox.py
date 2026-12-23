import asyncio
from contextlib import closing
from datetime import datetime, timedelta, timezone
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from types import SimpleNamespace

from access_book import Book
from chat import NAME, entry_info, existing_archive, snapshot, storage_path
from desktop import database, merged_row, positive, stamp
import project
from project_link import require
from transcript import local_date, short

PAGE = 20


class Changed(ValueError):
    pass


def progress(db):
    rows = db.execute("SELECT scope, head, stop, top, cursor FROM progress LIMIT 2").fetchall()
    if not rows:
        return None
    row, = rows
    project.check_progress(row)
    return row


def ids(extended, where=""):
    sql = "SELECT id FROM messages" + where
    return sql + " UNION SELECT id FROM desktop" + where if extended else sql


def revision(folder):
    return stamp(project.plain(folder / "history.sqlite"))


def describe(db):
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4 * project.MIB + 1024)
    db.execute("PRAGMA temp_store=MEMORY")
    extended = project.has_desktop(db)
    saved = progress(db)
    count, mid = db.execute("SELECT count(*), max(id) FROM (" + ids(extended) + ")").fetchone()
    folder = Path(db.execute("PRAGMA database_list").fetchone()[2]).parent
    checkpoint = (saved, revision(folder))
    if not saved:
        require(not count)
        return "unstarted", 0, None, checkpoint
    last = None
    if count:
        row = merged_row(db, extended, mid)
        stamp = positive(row["date"])
        dt = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=stamp)
        last = dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return "partial" if saved[4] is not None else "idle", count, last, checkpoint


def tag(key, serial, saved, state):
    raw = json.dumps([key, serial, saved, state]).encode()
    return hashlib.sha256(raw).hexdigest()


def listing(storage):
    dest, suffix = storage_path(storage)
    view, links, checkpoints = snapshot(storage, describe=describe)
    rows = view["chats"]
    require(len(rows) <= 500)
    for row in rows:
        name, state = row["name"], row["state"]
        key = name + "-" + suffix
        serial = links.get(name)
        checkpoint = checkpoints.get(dest / ("telegram-" + key))
        saved = checkpoint and checkpoint[0]
        row.update(access=bool(serial), mode=None, tag=None)
        if state in ("busy", "unavailable"):
            continue
        row["tag"] = tag(key, serial, checkpoint, state)
        if serial:
            row["mode"] = "tail" if saved and (saved[1] or saved[4]) else "history"
    return dict(chats=rows)


def serial_for(key):
    book = Book()
    if book.exists():
        link = book.read()["links"].get(key)
        if link:
            return link["serial"]
    return None


def attachment(row, folder):
    if row["fwd_from"]:
        return None, "none"
    missing = None
    for file in (row["file"], *row.get("desktop_files", [])):
        if file["status"] == "none":
            continue
        missing = missing or file
        if file["status"] not in ("saved", "local") or not project.fingerprint(file.get("sha256")):
            continue
        try:
            if project.plain(folder / (file["sha256"] + ".blob")).st_size == positive(file.get("size")):
                return file, "ready"
        except (OSError, ValueError):
            continue
    return missing, "missing" if missing else "none"


def visible(row):
    if row["fwd_from"]:
        return "", "", False
    author = (row["author"] or {}).get("name") or ""
    raw = row["text"] or row["action"] or ""
    require(isinstance(raw, str) and isinstance(author, str))
    text = "".join(c if c == "\n" or c.isprintable() else " " for c in raw[:8192])
    return short(author, 100), text, len(raw) > len(text)


def message(row, folder):
    when = local_date(row)
    service = row["type"] == "service"
    author, text, truncated = visible(row)
    file, status = attachment(row, folder)
    name = ""
    if file:
        base = re.split(r"[/\\]", file.get("name") or "")[-1]
        name = short(base, 180) or "..."
    return dict(id=positive(row["id"], 2**31), day=when.date().isoformat(), time=when.strftime("%H:%M"),
                author=author, text=text, attachment=name, service=service, truncated=truncated,
                file_state=status, file_source=file["status"] if status == "ready" else None,
                can_reply=bool(row["source"] == "telegram" and row["type"] == "message" and text.strip() and not row["fwd_from"]))


def validate_page(folder, key, expected, db):
    saved = progress(db)
    require(saved)
    state = "partial" if saved[4] is not None else "idle"
    if tag(key, serial_for(key), (saved, revision(folder)), state) != expected:
        raise Changed()
    return saved


def number(value):
    return positive(value, 2**31)


def selection(db, extended, args):
    def window(edge, newer, size):
        sql = " WHERE id > :id" if newer else " WHERE id < :id"
        query = ids(extended, sql) + (" ORDER BY id ASC" if newer else " ORDER BY id DESC")
        if size:
            query += " LIMIT :n"
        return (number(i) for i, in db.execute(query, {"id": edge, "n": size}))

    def exists(mid):
        require(db.execute(ids(extended, " WHERE id=:mid"), {"mid": mid}).fetchone())
        return mid

    if args[:1] == ["--ids"]:
        _, values = args
        selected = values.split(",")
        require(0 < len(selected) <= PAGE and len(set(selected)) == len(selected))
        return sorted(exists(number(mid)) for mid in selected), {"next": None}

    if args and args[0] in ("--at", "--after", "--before"):
        kind, value = args
        mid = exists(number(value))
        if kind == "--at":
            left = list(window(mid, False, PAGE // 2))
            right = list(window(mid, True, PAGE - len(left) - 1))
            if len(left) + len(right) + 1 < PAGE:
                left = list(window(mid, False, PAGE - len(right) - 1))
            found = left[::-1] + [mid] + right
        else:
            found = sorted(window(mid, kind == "--after", PAGE))
        return found, dict(next=found[0] if found and next(window(found[0], False, 1), None) else None,
                           after=found[-1] if found and next(window(found[-1], True, 1), None) else None)

    kind = None
    if args and args[0] in ("--find", "--date"):
        kind, value, *args = args
        if kind == "--date":
            require(datetime.strptime(value, "%Y-%m-%d").date().isoformat() == value)
        else:
            require(1 <= len(value) <= 160 and value.strip() and value.isprintable())
            query = value.strip().casefold()
    require(len(args) <= 1)
    before = number(args[0]) if args else 2**31
    found = []
    for mid in window(before, False, None if kind else PAGE+1):
        if kind:
            row = merged_row(db, extended, mid)
            if kind == "--date":
                if local_date(row).date().isoformat() != value:
                    continue
            else:
                author, text, _ = visible(row)
                if query not in author.casefold() and query not in text.casefold():
                    continue
        if len(found) == PAGE:
            return found[::-1], {"next": found[-1]}
        found.append(mid)
    return found[::-1], {"next": None}


def page(folder, key, name, expected, before=None, *, args=None):
    existing_archive(folder)
    with database(folder, False) as (db, extended, scope):
        saved = validate_page(folder, key, expected, db)
        require(saved[0] == scope)
        db.execute("PRAGMA temp_store=MEMORY")
        if args is None:
            args = [] if before in (None, 2**31) else [before]
        found, bounds = selection(db, extended, args)
        items = [message(merged_row(db, extended, mid), folder) for mid in found]
        validate_page(folder, key, expected, db)
    return dict(name=name, tag=expected, items=items, **bounds)


def fetch(folder, key, expected):
    serial = serial_for(key)
    if not serial:
        raise Changed()
    checkpoints = {}
    state = "linked"
    if entry_info(folder):
        if entry_info(folder / ".hidden"):
            raise Changed()
        state, _, _ = existing_archive(folder, report=True, scopes=checkpoints, describe=describe)
    checkpoint = checkpoints.get(folder)
    saved = checkpoint and checkpoint[0]
    if tag(key, serial, checkpoint, state) != expected:
        raise Changed()

    def guard(current):
        # The service handshake can outlive a revoke, hide or archive replacement.
        if current != folder or serial_for(key) != serial or entry_info(folder / ".hidden"):
            raise Changed()
        path = folder / "history.sqlite"
        if state == "linked":
            if entry_info(path):
                raise Changed()
            return
        project.plain(path)
        for suffix in ("-journal", "-wal", "-shm"):
            if entry_info(folder / (path.name + suffix)):
                raise Changed()
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            project.has_desktop(db)
            if (progress(db), revision(folder)) != checkpoint:
                raise Changed()

    args = SimpleNamespace(action="sync", dest=folder.parent, project=key, owner=None, background=True,
                           create=state == "linked", tail=bool(saved and (saved[1] or saved[4])),
                           full=False, quota_mib=4096)
    try:
        asyncio.run(project.main(args, expected_serial=serial, on_lock=guard))
    except (ValueError, KeyError, OSError, asyncio.IncompleteReadError) as error:
        # Revocation can also close the service socket before the writer lock.
        if serial_for(key) != serial:
            raise Changed() from None
        if isinstance(error, FileNotFoundError) and error.filename is None:
            raise ConnectionError() from None
        raise


def execute(storage, action, args):
    if action == "inbox" and not args:
        return listing(storage)
    name, expected, *rest = args
    require(re.fullmatch(NAME, name) and project.fingerprint(expected))
    dest, suffix = storage_path(storage)
    key = name + "-" + suffix
    folder = project.archive_path(dest, key)
    if action == "fetch":
        require(not rest)
        os.umask(0o077)
        return fetch(folder, key, expected)
    if action == "inbox":
        return page(folder, key, name, expected, args=rest)
    if action == "reply-ui":
        mid, = rest
        number(mid)
        from owner_reply import run as compose
        try:
            code = compose(storage, name, expected, mid)
            return code if type(code) is int and code in range(8) else 7
        except (Exception, KeyboardInterrupt, SystemExit):
            return 7
    from archive_ui import act
    return act(action, folder, key, name, expected, rest)


def run(storage, action, *args):
    code = 1
    try:
        result = execute(storage, action, args)
        if type(result) is int:
            code = result
        else:
            if result is not None:
                print(json.dumps(result, ensure_ascii=False))
            return
    except (BlockingIOError, project.ServiceBusy):
        code = 2
    except Changed:
        code = 3
    except project.NoSpace:
        code = 4
    except (ConnectionError, asyncio.IncompleteReadError, TimeoutError):
        code = 5
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            code = 4
        elif error.errno == errno.ENOENT:
            code = 3
    except (Exception, KeyboardInterrupt, SystemExit):
        code = 1
    if code == 0:
        return
    if code == 7:
        print("Итог отправки неизвестен. Проверьте Telegram перед повтором.", file=sys.stderr)
    elif code not in (6, 8):
        print("Операция не выполнена. Обновите список и проверьте доступ.", file=sys.stderr)
    sys.exit(code)
