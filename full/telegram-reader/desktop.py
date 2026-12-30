import argparse
from collections import defaultdict
from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import sys

from project import (DESKTOP, MIB, RESERVE, NoSpace, check_progress, checked, fingerprint,
                     has_desktop, hollow, plain, private, staging)
from project_link import require


@contextmanager
def database(folder, apply):
    private(folder, False)
    writer = folder / "writer"
    plain(writer)
    with os.fdopen(os.open(writer, os.O_RDONLY | os.O_NOFOLLOW), "rb") as lock:
        fcntl.flock(lock, (fcntl.LOCK_EX if apply else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        require(os.path.samestat(plain(writer), os.fstat(lock.fileno())))
        path = folder / "history.sqlite"
        plain(path)
        for name in (".hidden", "history.sqlite-journal", "history.sqlite-wal", "history.sqlite-shm"):
            require(not os.path.lexists(folder / name))
        mode = "?mode=rw" if apply else "?mode=ro&immutable=1"
        with closing(sqlite3.connect(path.as_uri() + mode, uri=True)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4*MIB+1024)
            if apply:
                db.execute("PRAGMA synchronous=FULL")
                db.execute("PRAGMA max_page_count=131072")
                db.execute("BEGIN IMMEDIATE")
            extended = has_desktop(db)
            progress, = db.execute("SELECT * FROM progress LIMIT 2")
            check_progress(progress)
            require(fingerprint(progress[0]))
            with db:
                yield db, extended, progress[0]


def positive(value, limit=2**63):
    if isinstance(value, str):
        require(re.fullmatch("[1-9][0-9]{0,18}", value))
        value = int(value)
    require(type(value) is int and 0 < value < limit)
    return value


def chat_id(data):
    kind = data["type"]
    number = data["id"]
    if re.fullmatch("-[1-9][0-9]{0,18}", str(number)):
        require(kind != "personal_chat")
        number = -int(number)
        if kind in ("private_supergroup", "public_supergroup"):
            number -= 10**12
    number = positive(number, 10**12)
    if kind == "personal_chat":
        return str(number)
    if kind == "private_group":
        return str(-number)
    require(kind in ("private_supergroup", "public_supergroup"))
    return str(-10**12-number)


def unique(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs))
    return data


def stamp(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@contextmanager
def source_file(root, relative):
    require(isinstance(relative, str) and relative and "\\" not in relative)
    parts = relative.split("/")
    require(len(parts) <= 64 and all(p not in ("", ".", "..") and p.isprintable() for p in parts))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    directory, original = root
    parent = os.open(directory, flags | os.O_DIRECTORY)
    try:
        require(os.path.samestat(original, os.fstat(parent)))
        for part in parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
            os.close(parent)
            parent = child
        with os.fdopen(os.open(parts[-1], flags, dir_fd=parent), "rb") as fp:
            info = os.fstat(fp.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
            yield fp, info.st_size
            require(stamp(info) == stamp(os.fstat(fp.fileno())))
            require(stamp(info) == stamp(os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)))
            require(os.path.samestat(original, directory.lstat()))
    finally:
        os.close(parent)


def body(parts):
    if isinstance(parts, str):
        text = parts
    else:
        require(isinstance(parts, list))
        text = "".join(p if isinstance(p, str) else p["text"] for p in parts)
    require(len(text) <= 65536)
    return text or None


def normalize(row, chat):
    mid = positive(row["id"], 2**31)
    date = 1000*positive(row["date_unixtime"], 253402300800)
    edit = 1000*positive(row["edited_unixtime"], 253402300800) if row.get("edited_unixtime") else 0
    require(not edit or edit >= date)
    service = row["type"] == "service"
    require(service or row["type"] == "message")
    rec = dict(source="desktop", id=mid, chat_id=chat, date=date, edit=edit, type=row["type"], text=None)
    if service:
        if isinstance(row.get("action"), str) and re.fullmatch("[a-z_]{1,80}", row["action"]):
            rec["action"] = row["action"]
        return rec, None
    aid = row.get("from_id")
    if aid is not None:
        match = re.fullmatch("(user|channel|chat)([1-9][0-9]{0,18})", aid)
        require(match)
        who = positive(match[2])
        aid = str(who if match[1] == "user" else -who - (10**12 if match[1] == "channel" else 0))
    name = row.get("from") or ""
    require(isinstance(name, str) and len(name) <= 1024)
    rec["author"] = dict(id=aid, name=name)
    if row.get("reply_to_message_id") and not row.get("reply_to_peer_id"):
        rec["reply_to"] = {"chat_id":chat, "id":positive(row["reply_to_message_id"], 2**31)}
    if any(row.get(k) is not None for k in ("forwarded_from", "forwarded_from_id", "forwarded_from_name", "fwd_from")):
        rec["fwd_from"] = rec["fwd_content"] = True
    rec["text"] = body(row.get("text", row.get("text_entities", "")))
    if row.get("text_entities"):
        require(body(row["text_entities"]) == rec["text"])
    require(not (row.get("file") and row.get("photo")))
    return rec, row.get("file") or row.get("photo")


def digest_file(fp, size, target=None):
    digest = hashlib.sha256()
    remaining = size
    while remaining:
        part = fp.read(min(remaining, MIB))
        require(part)
        digest.update(part)
        if target is not None:
            target.write(part)
        remaining -= len(part)
    require(not fp.read(1))
    return digest.hexdigest()


def media(root, path, item, blobs):
    require(isinstance(path, str))
    if path.startswith("(") and path.endswith(")"):
        return dict(status="missing")
    try:
        with source_file(root, path) as (fp, size):
            if not size:
                return dict(status="missing")
            expected = item.get("file_size" if item.get("file") else "photo_file_size")
            if expected is not None:
                require(size == positive(expected))
            sha = digest_file(fp, size)
    except FileNotFoundError:
        return dict(status="missing")
    for key in ("sha256", "file_sha256"):
        if key in item:
            require(item[key] == sha)
    blobs[sha] = root, path, size
    return dict(status="local", size=size, sha256=sha, name=Path(path).name)


def publish(folder, blobs, apply, quota):
    used = sum(plain(p).st_size for p in folder.glob("*.blob"))
    pending = {sha: spec for sha, spec in blobs.items() if not checked(folder/(sha+".blob"), sha, spec[2])}
    extra = sum(spec[2] for spec in pending.values())
    if apply and extra:
        if used+extra > quota or shutil.disk_usage(folder).free < extra+RESERVE:
            raise NoSpace()
        for sha, (root, path, size) in pending.items():
            with staging(folder) as tmp:
                with source_file(root, path) as (fp, actual):
                    require(actual == size)
                    require(digest_file(fp, size, tmp) == sha)
                tmp.flush()
                os.fsync(tmp.fileno())
                target = folder / (sha + ".blob")
                if not checked(target, sha, size):
                    os.replace(tmp.name, target)
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    return dict(unique=len(blobs), existing=len(blobs)-len(pending), new=len(pending), bytes_needed=extra)


def encode(row):
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def versions(db, mid, extended):
    if not extended:
        return []
    return [json.loads(data) for data, in db.execute("SELECT data FROM desktop WHERE id=? ORDER BY version", (mid,))]


def identity(row):
    author = row.get("author", {}).get("id")
    reply = (row.get("reply_to") or {}).get("id")
    return (row.get("type","message"), row["date"], author, row.get("text"), reply,
            bool(row.get("fwd_from")), row.get("action"))


def media_conflict(rows):
    return len({r["file"]["sha256"] for r in rows if r.get("file", {}).get("sha256")}) > 1


def conflicts(rows):
    # A forward saved without its content says nothing about the text.
    return (media_conflict(rows) or len({identity(dict(r, text=None)) for r in rows}) > 1 or
            len({identity(r) for r in rows if not hollow(r)}) > 1)


def ingest(project, folder, args, *, verify=None):
    account = str(positive(args.account_id))
    quota = positive(args.quota_mib)*MIB
    require(len(args.files) <= 256)
    blobs, items, files, excluded = {}, defaultdict(dict), [], set()
    duplicates, services, missing = set(), set(), set()
    count = total = 0
    sources = []
    with database(folder, args.apply) as (db, extended, scope):
        if verify:
            verify(db, None)
        live_ids = {mid for mid, in db.execute("SELECT id FROM messages")}
        existing = {mid for mid, in db.execute("SELECT DISTINCT id FROM desktop")} if extended else set()
        local = existing | live_ids
        for file in args.files:
            original = file.parent.lstat()
            require(stat.S_ISDIR(original.st_mode))
            root = file.parent.resolve(strict=True), original
            with source_file(root, file.name) as (fp, size):
                total += size
                require(size <= 64*MIB and total <= 256*MIB)
                raw = fp.read(size+1)
                data = json.loads(raw, object_pairs_hook=unique)
                if verify:
                    sources.append(hashlib.sha256(raw).digest())
                del raw
            require(isinstance(data, dict))
            for owner in (data.get("account_id"), data.get("personal_information", {}).get("user_id")):
                if owner is not None:
                    require(str(positive(owner)) == account)
            embedded = data.get("account_id") is not None or data.get("personal_information", {}).get("user_id") is not None
            chat = chat_id(data)
            require(chat not in (account, "777000"))
            require(hashlib.sha256(json.dumps([account, project, chat]).encode()).hexdigest() == scope)
            records = data["messages"]
            require(isinstance(records, list))
            count += len(records)
            require(count <= 500000)
            ids = set()
            for item in records:
                mid = positive(item["id"], 2**31)
                if mid in ids or mid in items:
                    duplicates.add(mid)
                ids.add(mid)
                if any(item.get(k) for k in ("ttl_period", "self_destruct_period_seconds", "has_protected_content",
                                              "noforwards", "is_content_secret", "self_destruct", "is_protected")):
                    excluded.add(mid)
                    continue
                row, path = normalize(item, chat)
                if row["type"] == "service":
                    services.add(mid)
                if path:
                    row["file"] = media(root, path, item, blobs)
                encoded = encode(row)
                require(len(encoded) <= MIB)
                items[mid][hashlib.sha256(encoded.encode()).hexdigest()] = encoded
            files.append(dict(records=len(records), unique=len(ids), overlap=len(ids & local),
                              account="embedded" if embedded else "declared"))
        changed, clashes, overlap, new_versions = set(), set(), set(), []
        ambiguous = set()
        for mid, values in items.items():
            rows = versions(db, mid, extended)
            known = {encode(r) for r in rows}
            if mid in live_ids:
                live = json.loads(db.execute("SELECT data FROM messages WHERE id=?", (mid,)).fetchone()[0])
                require(live["id"] == mid and live["chat_id"] == chat)
                rows.append(live)
            if rows:
                overlap.add(mid)
            for version, encoded in values.items():
                if encoded not in known:
                    new_versions.append((mid, version, encoded))
                    rows.append(json.loads(encoded))
            if len({r["edit"] for r in rows}) > 1:
                changed.add(mid)
            if conflicts(rows):
                clashes.add(mid)
            if media_conflict(rows):
                ambiguous.add(mid)
            if any(r.get("file", {}).get("status") == "missing" for r in rows):
                missing.add(mid)
        if verify:
            versions_seen = tuple(sorted((mid, digest) for mid, versions_ in items.items() for digest in versions_))
            verify(db, (tuple(sources), versions_seen))
        storage = publish(folder, blobs, args.apply, quota)
        if args.apply and new_versions:
            if not extended:
                db.execute("CREATE TABLE "+DESKTOP)
            db.executemany("INSERT INTO desktop VALUES(?,?,?)", new_versions)
        return dict(applied=args.apply, files=files, records=count, unique=len(items), service=len(services),
                    new=len(items.keys()-local), new_versions=len(new_versions), overlap=len(overlap),
                    duplicate_ids=sorted(duplicates), conflict_ids=sorted(clashes), edited_ids=sorted(changed),
                    missing_file_ids=sorted(missing), file_conflict_ids=sorted(ambiguous),
                    excluded_ids=sorted(excluded), archive_only_ids=sorted(local-items.keys()),
                    desktop_only_ids=sorted(items.keys()-live_ids), blobs=storage)


def rank(row):
    return not hollow(row), row["edit"], row.get("file",{}).get("status") == "local", encode(row)


def describe(folder, value):
    file = dict(value)
    file["path"] = None
    if file["status"] in ("saved", "local"):
        sha = file["sha256"]
        require(fingerprint(sha))
        path = folder / (sha + ".blob")
        try:
            if checked(path, sha, positive(file["size"])):
                file["path"] = str(path)
            else:
                file["status"] = "missing"
        except (ValueError, OSError):
            file["status"] = "unverified"
    return file


def merged_rows(db, extended):
    query = "SELECT id FROM messages"
    if extended:
        query += " UNION SELECT id FROM desktop"
    for mid, in db.execute(query+" ORDER BY id"):
        yield merged_row(db, extended, mid)


def merged_row(db, extended, mid):
    desktop = versions(db, mid, extended)
    live = db.execute("SELECT data FROM messages WHERE id=?", (mid,)).fetchone()
    rows = desktop + ([json.loads(live[0])] if live else [])
    chosen = rows[-1] if live else max(desktop, key=rank)
    if desktop and hollow(chosen):
        best = max(desktop, key=rank)
        chosen = chosen if hollow(best) else best
    require(type(mid) is int and 0 < mid < 2**31 and chosen["id"] == mid)
    file = chosen.get("file", {"status":"none"})
    output = {k:chosen.get(k) for k in ("chat_id","id","date","edit","reply_to","author","text","fwd_from","fwd_content","action")}
    output.update(source="telegram" if live and chosen is rows[-1] else "desktop", type=chosen.get("type","message"),
                  file=file, conflict=conflicts(rows), versions=len(rows))
    other = {r["file"]["sha256"]:r["file"] for r in desktop
             if r.get("file", {}).get("status") == "local" and r["file"]["sha256"] != file.get("sha256")}
    if other:
        output["desktop_files"] = [other[key] for key in sorted(other)]
    return output


def with_paths(folder, row):
    row["file"] = describe(folder, row["file"])
    if "desktop_files" in row:
        row["desktop_files"] = [describe(folder, other) for other in row["desktop_files"]]
    return row


def export_jsonl(folder):
    with database(folder, False) as (db, extended, _):
        for row in merged_rows(db, extended):
            print(encode(with_paths(folder, row)))


def run(project, folder, action, argv):
    os.umask(0o077)
    try:
        if action == "md":
            from transcript import render
            return render(folder, argv)
        if action == "jsonl":
            require(not argv)
            return export_jsonl(folder)
        parser = argparse.ArgumentParser(prog="workflow-chat import", allow_abbrev=False)
        parser.add_argument("--account-id", required=True)
        parser.add_argument("--quota-mib", default=4096)
        parser.add_argument("--apply", action="store_true")
        parser.add_argument("files", nargs="+", type=Path)
        result = ingest(project, folder, parser.parse_args(argv))
        print(json.dumps(result, sort_keys=True))
    except NoSpace:
        sys.exit("Недостаточно места или квоты для файлов.")
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
        sys.exit("Проверьте начатый архив, аккаунт, чат, формат выгрузки и целостность файлов.")
