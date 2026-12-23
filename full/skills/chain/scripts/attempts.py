"""Local history of executor attempts. One immutable assignment and at most one result."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
import time
from contextlib import closing, contextmanager
from pathlib import Path

import herdr
import kinds
import state
import team

DB = state.STATE_FILE.with_name("attempts.sqlite")
OUTCOMES = ("accepted", "failed", "handoff")
WINDOWS = ("five_hour", "seven_day")
REASONS = {"manual": "явно", "take": "открытая вкладка", "priority": "приоритет", "balance": "баланс",
           "weighted": "по весам", "prefer": "предпочтение", "pool": "пул"}
NAMES = {"accepted": "принято", "failed": "не принято", "handoff": "передано",
         "unknown": "нет итога", "start_failed": "сбой старта"}


def fingerprint(path):
    return hashlib.sha256(os.fsencode(os.path.realpath(path))).hexdigest()


def label(value):
    return value if isinstance(value, str) and re.fullmatch(r"[\w.@+\[\]-]{1,128}", value) else None


@contextmanager
def database(create=False, readonly=False):
    if create:
        DB.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(DB, os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY | os.O_NONBLOCK, 0o600)
        os.close(fd)
    meta = DB.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077 or meta.st_nlink != 1:
        raise ValueError("проверьте права на файл статистики")
    mode = "ro" if readonly else "rw"
    with closing(sqlite3.connect(DB.as_uri() + "?mode=" + mode, uri=True, timeout=5)) as db, db:
        if create:
            db.execute("""CREATE TABLE IF NOT EXISTS attempts (
                id TEXT PRIMARY KEY, terminal TEXT, project TEXT, started REAL, assignment TEXT, result TEXT)""")
            db.execute("CREATE INDEX IF NOT EXISTS by_terminal ON attempts(terminal)")
        yield db


def sample(program, entry, now):
    if not entry:
        return None
    try:
        kind = kinds.kind_or_basic(program, entry)
        usage = kinds.grok_usage(entry, now) if kind is kinds.BASIC else kind.usage(entry, now)
        if not usage or not 0 <= now - usage["at"] <= 1800:
            return None
        result = {"at": usage["at"], "kind": kind.name}
        if kind is not kinds.BASIC:
            result["profile"] = fingerprint(kind.config_dir(entry))
        for key in WINDOWS:
            w = kinds.live_window(usage.get(key), now)
            if w and w.get("resets") and 0 <= w["used"] <= 100:
                result[key] = {"used": w["used"], "resets": w["resets"]}
        return result
    except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
        return None


def changes(before, after, started):
    delta = dict.fromkeys(WINDOWS)
    if (not before or not after or not before["at"] <= started < after["at"]
            or before["kind"] != after["kind"] or before.get("profile") != after.get("profile")):
        return delta
    # Codex can round the reset timestamp differently on consecutive calls.
    slack = 2 if before["kind"] == kinds.Codex.name else 0
    for key in WINDOWS:
        a, b = before.get(key), after.get(key)
        if (a and b and a["resets"] > after["at"] and abs(a["resets"] - b["resets"]) <= slack
                and b["used"] >= a["used"]):
            delta[key] = b["used"] - a["used"]
    return delta


def assignment(folder, spec, program, entry, *, route=None, manual=False, preferred=False,
               handoff=False, complexity=None, category=None):
    now = time.time()
    if route is None:
        complexity, category = team.task(spec.read_text())
    actual = (route or {}).get("actual") or {}
    reason = "take" if route is None else "manual" if manual else route.get("strategy") or (
        "prefer" if preferred else "pool")
    queue = (route or {}).get("queue") or []
    winner = next((r for r in queue if r.get("chosen")), {})
    options = []
    for r in queue:
        target = r["target"]
        options.append(dict(provider=label(target.get("provider")), model=label(target.get("model")),
                            unavailable=bool(r.get("out")), score=r["score"], weight=r["weight"]))

    return dict(project=fingerprint(folder), task=fingerprint(spec), started=now, program=label(program) or "?",
                model=label(actual.get("model")), effort=label(actual.get("effort")), complexity=label(complexity),
                category=label(category), reason=reason, handoff=handoff,
                position=winner["index"] + 1 if winner else None, queue=options,
                scope=label((route or {}).get("scope")), pool=label(((route or {}).get("pool") or {}).get("strategy")),
                before=sample(program, entry, now))


def record(attempt, data, terminal, failed=False):
    if not attempt or data is None:
        return False
    row = dict(data, id=attempt, terminal=label(terminal))
    result = {"outcome": "start_failed", "ended": time.time()} if failed else None
    with database(create=True) as db:
        db.execute("INSERT INTO attempts VALUES (?,?,?,?,?,?)",
                   (attempt, row["terminal"], row["project"], row["started"], json.dumps(row),
                    json.dumps(result) if result else None))
    return True


def reminder(terminal):
    return {"outcome_hint": f"До закрытия или нового задания: chain outcome {terminal} "
                            "и один итог (accepted, failed или handoff). При доработке пока не отмечай."}


def start_failure(attempt):
    with database() as db:
        db.execute("UPDATE attempts SET result=? WHERE id=? AND result IS NULL",
                   (json.dumps({"outcome": "start_failed", "ended": time.time()}), attempt))


def finish(term, outcome):
    attempt = (term.get("labels") or {}).get("chain.attempt")
    if not attempt:
        raise ValueError("нет метки попытки")
    with database() as db:
        match = db.execute("SELECT assignment, result FROM attempts WHERE id=?", (attempt,)).fetchone()
        if not match:
            raise ValueError("нет такой попытки для терминала")
        row = json.loads(match[0])
        now = time.time()
        after = None
        if not match[1] and row.get("before"):
            program = row["program"]
            after = sample(program, herdr.registry()[0].get(program), now)
        db.execute("BEGIN IMMEDIATE")
        # A failed label update after take can leave the terminal pointing at its previous job.
        latest = db.execute("SELECT id, result FROM attempts WHERE terminal=? ORDER BY rowid DESC LIMIT 1",
                            (term["address"],)).fetchone()
        if not latest or latest[0] != attempt:
            raise ValueError("устаревшая метка попытки терминала")
        if latest[1]:
            result = json.loads(latest[1])
        else:
            result = dict(outcome=outcome, ended=now, after=after)
            db.execute("UPDATE attempts SET result=? WHERE id=?", (json.dumps(result), attempt))
        if result["outcome"] != outcome:
            raise ValueError("у попытки уже есть другой итог")
        return {"id": attempt, "outcome": outcome}


def optional(func, *args, **kwargs):
    # A statistics failure must not change the result of a launch or close.
    try:
        return func(*args, **kwargs)
    except Exception:
        print("chain: не удалось записать статистику исполнителя", file=sys.stderr)


def report(days, cwd):
    if not 1 <= days <= 3650:
        raise ValueError("период от 1 до 3650 дней")
    history, groups = [], {}
    sql = "SELECT assignment, result FROM attempts WHERE started>=?"
    values = [time.time() - days * 86400]
    if cwd:
        sql += " AND project=?"
        values.append(fingerprint(Path(cwd).expanduser()))
    try:
        with database(readonly=True) as db:
            for data, result in db.execute(sql + " ORDER BY started DESC, rowid DESC", values):
                row = json.loads(data)
                row.update(json.loads(result) if result else {"outcome": "unknown"})
                elapsed = max(0, round(row["ended"] - row["started"])) if result else None
                row["elapsed_s"] = elapsed
                row["account_delta_pp"] = changes(row.pop("before"), row.pop("after", None), row["started"])
                history.append(row)
                program = row["program"]
                if program not in groups:
                    groups[program] = dict(program=program, attempts=0, **dict.fromkeys(NAMES, 0))
                group = groups[program]
                group["attempts"] += 1
                group[row["outcome"]] += 1
    except FileNotFoundError:
        pass
    return {"days": days, "summary": list(groups.values()), "history": history}


def display(data):
    print(f"Исполнители за {data['days']} дн. По одной записи на попытку.")
    if not data["history"]:
        print("Нет запусков за период.")
        return
    for g in data["summary"]:
        print(f"{g['program']} ({g['attempts']})  " + ", ".join(f"{name} {g[k]}" for k, name in NAMES.items() if g[k]))
    print("Время до отметки итога. Изменение по аккаунту за 5 ч / неделю в п.п., включая другие задачи.")
    for row in data["history"]:
        when = time.strftime("%d.%m %H:%M", time.localtime(row["started"]))
        parts = [when, row["terminal"] or "-", row["task"][:8], row["program"], row["model"], row["effort"],
                 team.LEVELS.get(row["complexity"]), team.TYPES.get(row["category"]), REASONS[row["reason"]]]
        if row["handoff"]:
            parts.append("после передачи")
        if row["position"]:
            parts.append(f"место {row['position']}")
        missing = [o["model"] or o["provider"] or "?" for o in row["queue"] if o["unavailable"]]
        if missing:
            parts.append("недоступны " + ", ".join(missing))
        parts.append(NAMES[row["outcome"]])
        if row["elapsed_s"] is not None:
            parts.append(f"{row['elapsed_s']} с")
        parts.append("/".join("-" if n is None else f"+{n}" for n in row["account_delta_pp"].values()))
        print("  ".join(filter(None, parts)))
