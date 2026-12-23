"""Programs out of work (a limit, a lost login or a blocked account), failed starts, handoff progress and how long a screen stays
the same; the panels read them too."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import time
from contextlib import contextmanager
from pathlib import Path

STATE_FILE = Path.home() / ".local/state/chain/exhausted.json"
# A limit without a known reset keeps the program out for this long.
UNKNOWN_RESET_S = 5 * 3600
LOGIN = "вход"
# The provider holds the account until a person passes its check; nothing chain sees can tell when that happens.
BLOCKED = "блок"
FAILED_STARTS = STATE_FILE.with_name("failed-starts.jsonl")
# The error of a block a person has cleared: an old tab read again must not block the account anew.
CLEARED_FILE = STATE_FILE.with_name("cleared-blocks.json")
FAILED_KEEP = 50
PROGRESS_KEEP_S = 7 * 86400
WINDOW_OF = {"5ч": "five_hour", "неделя": "seven_day"}
WINDOW_SLACK_S = 600
ROTATION_FILE = STATE_FILE.with_name("rotation.json")
WEIGHTS_FILE = STATE_FILE.with_name("weights.json")
# A reservation outlives a slow start; a chain process that died frees it at once.
RESERVE_S = 15 * 60


def load() -> dict:
    try:
        data = json.loads(STATE_FILE.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}")
    tmp.write_text(text)
    os.replace(tmp, path)


def save(state: dict) -> None:
    write(STATE_FILE, json.dumps(state, ensure_ascii=False, indent=1) + "\n")


def failed_start(entry: dict) -> None:
    """Keeps why a new agent did not start and its screen: the command's answer alone gets lost."""
    try:
        lines = FAILED_STARTS.read_text().splitlines()
    except OSError:
        lines = []
    lines = lines[-(FAILED_KEEP - 1):] + [json.dumps({"at": int(time.time()), **entry}, ensure_ascii=False)]
    try:
        write(FAILED_STARTS, "\n".join(lines) + "\n")
    except OSError:
        pass


def progress_path(terminal: str) -> Path:
    return STATE_FILE.with_name(f"handoff-{terminal}.json")


def progress(path: Path, data: dict) -> None:
    write(path, json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    now = time.time()
    for old in path.parent.glob("handoff-*.json"):
        try:
            if now - old.stat().st_mtime > PROGRESS_KEEP_S:
                old.unlink()
        except OSError:
            pass


def quiet_path(terminal: str) -> Path:
    return STATE_FILE.with_name("quiet-" + re.sub(r"[^A-Za-z0-9_-]+", "_", terminal) + ".json")


def quiet_for(terminal: str, screen: str, now: float | None = None) -> float:
    """Seconds the terminal's screen has stayed the same, as seen by any chain process: a new screen starts at 0."""
    now = now or time.time()
    text = "\n".join(line.rstrip() for line in screen.splitlines()).strip()
    print_ = hashlib.sha256(text.encode()).hexdigest()
    path = quiet_path(terminal)
    try:
        seen = json.loads(path.read_text())
    except (OSError, ValueError):
        seen = {}
    if isinstance(seen, dict) and seen.get("print") == print_ and isinstance(seen.get("since"), (int, float)):
        return max(0.0, now - seen["since"])
    try:
        write(path, json.dumps({"print": print_, "since": now}) + "\n")
    except OSError:
        pass
    for old in path.parent.glob("quiet-*.json"):
        try:
            if now - old.stat().st_mtime > PROGRESS_KEEP_S:
                old.unlink()
        except OSError:
            pass
    return 0.0


def quiet_reset(terminal: str) -> None:
    """A message from the agent: its silence starts again."""
    try:
        quiet_path(terminal).unlink()
    except OSError:
        pass


def mark(program: str, agent: str | None, limit: str, resets: int | None = None, text: str = "",
         login_expires: str | None = None, now: float | None = None, source: str | None = None) -> dict:
    entry = {"agent": agent, "limit": limit, "at": int(now or time.time()), "resets": resets, "text": text[:300]}
    if source:
        entry["source"] = source
    if limit == LOGIN:
        entry["login_expires"] = login_expires
    if limit == BLOCKED:
        entry["resets"] = None
    state = load()
    state[program] = entry
    save(state)
    return entry


def clear(program: str) -> bool:
    state = load()
    if program not in state:
        return False
    gone = state.pop(program)
    save(state)
    if gone.get("limit") == BLOCKED and gone.get("source"):
        write(CLEARED_FILE, json.dumps({**cleared_blocks(), program: gone["source"]}, ensure_ascii=False) + "\n")
    return True


def cleared_blocks() -> dict:
    """{program: source of the block error chain clear lifted}."""
    try:
        data = json.loads(CLEARED_FILE.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def new_window(mark_resets: float | None, data_resets: float | None) -> bool:
    """Whether usage data is about another window than the mark: within the same one, something else holds."""
    return mark_resets is None or (data_resets is not None and abs(data_resets - mark_resets) > WINDOW_SLACK_S)


def held(entry: dict | None, now: float, login_expires: str | None, logged_in: bool | None = None,
         usage: dict | None = None, threshold: dict | None = None, program: str | None = None) -> str | None:
    """Why the program is still out, or None once the mark no longer holds.

    A blocked account holds until chain clear. A lost login holds until the login changes; where the agent gives
    no expiry, until a login check passes.
    A window mark (5ч, неделя) stops holding once usage data newer than the mark shows a new window under the threshold."""
    if not entry:
        return None
    limit = entry.get("limit") or "лимит"
    if limit == BLOCKED:
        return f"заблокирован: ждет проверки в Verification Portal, снять - chain clear {program or '<программа>'}"
    if limit == LOGIN:
        if login_expires and login_expires != entry.get("login_expires"):
            return None
        if not login_expires and logged_in:
            return None
        return "вход: нужен /login"
    resets = entry.get("resets") or (entry.get("at", 0) + UNKNOWN_RESET_S)
    if now >= resets:
        return None
    window = WINDOW_OF.get(limit)
    if window and "spend limit" in (entry.get("text") or "").lower():
        # A spend limit comes with the window type of its reset, and usage data doesn't show spend.
        limit, window = "траты", None
    w = (usage or {}).get(window) if window else None
    cap = (threshold or {}).get(window)
    if w and cap is not None and (usage.get("at") or 0) > entry.get("at", 0) and w["used"] < cap \
            and (w.get("resets") is None or w["resets"] > now) and new_window(entry.get("resets"), w.get("resets")):
        return None
    return f"{limit} до {time.strftime('%d.%m %H:%M', time.localtime(resets))}"


def why_out(entry: dict | None, held_why: str) -> str:
    """The reason a held mark gives in the table: a block speaks for itself, the rest are "исчерпан"."""
    return held_why if (entry or {}).get("limit") == BLOCKED else f"исчерпан: {held_why}"


def alive(pid) -> bool:
    if type(pid) is not int or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def rotation_read(now: float | None = None) -> dict:
    """Round robin pools: {cycles: {key: {last, seq, at}}, reservations: {id: {key, program, seq, pid, until}}}.
    Stale reservations are left out."""
    now = now or time.time()
    try:
        data = json.loads(ROTATION_FILE.read_text())
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    cycles, reservations = data.get("cycles"), data.get("reservations")
    return {
        "cycles": {k: v for k, v in (cycles if isinstance(cycles, dict) else {}).items()
                   if isinstance(v, dict) and isinstance(v.get("last"), str) and type(v.get("seq")) is int},
        "reservations": {k: v for k, v in (reservations if isinstance(reservations, dict) else {}).items()
                         if isinstance(v, dict) and isinstance(v.get("key"), str) and isinstance(v.get("program"), str)
                         and type(v.get("seq")) is int and isinstance(v.get("until"), (int, float))
                         and v["until"] > now and alive(v.get("pid"))}}


@contextmanager
def rotation():
    """The round robin state under an exclusive lock, written back when the block ends without an error."""
    ROTATION_FILE.parent.mkdir(parents=True, exist_ok=True)
    with ROTATION_FILE.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = rotation_read()
        yield data
        if data["cycles"] or data["reservations"]:
            write(ROTATION_FILE, json.dumps(data, ensure_ascii=False, indent=1) + "\n")
        else:
            ROTATION_FILE.unlink(missing_ok=True)


def weights_read(now: float | None = None) -> dict:
    """Weighted queues: {queues: {key: {credits: {target: n}, at}}, reservations: {id: {key, step, pid, until}}}.
    A step is {queue: [target], avail: {target: weight}, pick: target}. Stale reservations are left out."""
    now = now or time.time()
    try:
        data = json.loads(WEIGHTS_FILE.read_text())
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    queues, reservations = data.get("queues"), data.get("reservations")

    def counts(value, kind):
        return isinstance(value, dict) and all(isinstance(k, str) and type(v) is kind for k, v in value.items())

    def step(value):
        return (isinstance(value, dict) and isinstance(value.get("queue"), list)
                and all(isinstance(t, str) for t in value["queue"]) and counts(value.get("avail"), int)
                and value.get("pick") in value["avail"])
    return {
        "queues": {k: v for k, v in (queues if isinstance(queues, dict) else {}).items()
                   if isinstance(v, dict) and counts(v.get("credits"), int)},
        "reservations": {k: v for k, v in (reservations if isinstance(reservations, dict) else {}).items()
                         if isinstance(v, dict) and isinstance(v.get("key"), str) and step(v.get("step"))
                         and isinstance(v.get("until"), (int, float))
                         and v["until"] > now and alive(v.get("pid"))}}


@contextmanager
def weights():
    """The weighted queues under an exclusive lock, written back when the block ends without an error."""
    WEIGHTS_FILE.parent.mkdir(parents=True, exist_ok=True)
    with WEIGHTS_FILE.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = weights_read()
        yield data
        if data["queues"] or data["reservations"]:
            write(WEIGHTS_FILE, json.dumps(data, ensure_ascii=False, indent=1) + "\n")
        else:
            WEIGHTS_FILE.unlink(missing_ok=True)
