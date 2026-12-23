# Herdr Workflow build: names of mods, keys and state folders were changed from the source.
"""Publish only the session identity and live context fields from status-line stdin."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import quote


def safe_model(v):
    return isinstance(v, str) and 0 < len(v) <= 100 and v.isprintable() and not any(c in v for c in "/\\~")


def count(n, low=0):
    return n if type(n) is int and low <= n <= 2**53 - 1 else None


def percent(n):
    return n if type(n) in (float, int) and 0 <= n <= 100 else None


def profile_name(kind, directory):
    path = Path(directory)
    if path.parent == Path.home() and re.fullmatch(r"\." + kind + r"(?:-[a-zA-Z0-9_-]{1,32})?", path.name):
        return path.name[1:]
    return None


def quota(pct, reset, at):
    if percent(pct) is not None and count(reset, 1) and count(at, 1):
        return {"pct": pct, "reset": reset, "at": at}
    return None


def reading(kind, data):
    if not isinstance(data, dict):
        return {}
    sid = data.get("session_id")
    if not isinstance(sid, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", sid):
        return {}
    model = data.get("model") or {}
    c = data.get("context_window") or {}
    if not isinstance(c, dict) or not isinstance(model, dict):
        return {"sid": sid}
    name = model.get("display_name") or model.get("id")
    size = count(c.get("context_window_size"), 1)
    pct = percent(c.get("used_percentage"))
    threshold_pct = None
    if kind == "grok":
        used = count(c.get("context_tokens"))
        threshold_pct = percent(c.get("auto_compact_threshold_percent"))
    else:
        usage = c.get("current_usage") or {}
        if not isinstance(usage, dict):
            usage = {}
        parts = [count(usage.get(k, 0)) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")]
        used = sum(parts) if "input_tokens" in usage and None not in parts else None
        if used is None and (pct == 0 or count(c.get("total_input_tokens")) == 0):
            pct = None
    values = {
        "sid": sid, "model": name if safe_model(name) else None,
        "modelId": model.get("id") if safe_model(model.get("id")) else None,
        "used": used, "window": size, "percent": pct,
        "thresholdPercent": threshold_pct,
    }
    directory = Path(os.environ.get("CLAUDE_CONFIG_DIR" if kind == "claude" else "GROK_HOME") or Path.home()/("."+kind))
    if kind == "claude":
        values["profile"] = profile_name(kind, directory)
        rates = data.get("rate_limits")
        absent = []
        for key, field in (("short", "five_hour"), ("week", "seven_day")):
            item = rates.get(field) if isinstance(rates, dict) else None
            if isinstance(item, dict):
                reset = count(item.get("resets_at"), 1)
                values[key] = quota(item.get("used_percentage"), reset * 1000 if reset else None,
                                    time.time_ns() // 1_000_000)
            elif item is None and (rates is None or isinstance(rates, dict)):
                absent.append(key)
        values["absent"] = absent or None
    else:
        transcript = data.get("transcript_path")
        path = Path(transcript) if isinstance(transcript, str) else None
        if path and path.name == "updates.jsonl" and path.parent.name == sid and path.parent.parent.parent == directory/"sessions":
            values["profile"] = profile_name(kind, directory)
    return {key: value for key, value in values.items() if value is not None}


class BSDInfo(ctypes.Structure):
    # Darwin's proc_bsdinfo (sys/proc_info.h), including both short process names.
    _fields_ = [
        ("flags_status_exit_pid", ctypes.c_uint32 * 4),
        ("ppid", ctypes.c_uint32),
        ("credentials_reserved", ctypes.c_uint32 * 7),
        ("comm", ctypes.c_char * 16),
        ("name", ctypes.c_char * 32),
        ("files_groups_tty_nice", ctypes.c_uint32 * 6),
        ("start_sec", ctypes.c_uint64),
        ("start_usec", ctypes.c_uint64),
    ]


def process(pid):
    info = BSDInfo()
    size = ctypes.sizeof(info)
    proc = ctypes.CDLL("/usr/lib/libproc.dylib")
    if proc.proc_pidinfo(pid, 3, 0, ctypes.byref(info), size) != size:
        return None
    birth = info.start_sec * 1_000_000 + info.start_usec
    return info.ppid, birth, os.fsdecode(info.name or info.comm).lower()


def sample_path(kind, address):
    if kind not in ("claude", "grok") or not re.fullmatch(r"t[0-9a-z]+", address):
        raise ValueError()
    return Path.home() / ".local/state/herdr-workflow-context" / f"{kind}-{address}.json"


def grok_week(directory):
    try:
        with (directory/"grok-quota.json").open() as stream:
            report = json.loads(stream.read(4096))
        item = report["sample"]
        value = quota(item["pct"], item["reset"], item["at"])
        now = time.time_ns() // 1_000_000
        if value and value["at"] <= report["checked"] <= now < value["reset"] <= value["at"] + 604860000:
            return value
    except (OSError, KeyError, ValueError, TypeError):
        pass
    return None


def covers(kind, sample, header, now):
    # The header shows a missing limit as n/a: hide only what the status line lacks too.
    absent = header.get("absent")
    if not isinstance(absent, list):
        return False
    if kind == "grok":
        # The Grok adapter reads this cache whichever window runs it.
        line, shown = grok_week(Path.home() / ".config/herdr-app"), header.get("week")
        return line is None or (isinstance(shown, dict) and all(shown.get(k) == line[k] for k in ("pct", "reset")))
    lacks = sample.get("absent") if isinstance(sample.get("absent"), list) else []
    return all(k in lacks for k in absent) and all(
        0 < (sample.get(k) or {}).get("at", 0) <= now < (sample.get(k) or {}).get("reset", 0)
        for k in ("short", "week") if k not in absent)


def header_visible(kind, path, record):
    sid = record["sample"].get("sid")
    if not sid or not record["sample"].get("profile") or not any(key in record["sample"] for key in ("used", "percent")):
        return False
    try:
        with path.with_name("header-" + path.name).open("rb") as f:
            raw = f.read(1025)
        if len(raw) > 1024:
            return False
        header = json.loads(raw)
        now = time.time_ns() // 1_000_000
        return (isinstance(header, dict) and header.get("sid") == sid and header.get("profile") == record["sample"]["profile"]
                and all(type(header.get(k)) is int and header[k] == record[k] for k in ("pid", "birth"))
                and type(header.get("expires")) is int and now < header["expires"] <= now + 12000
                and covers(kind, record["sample"], header, now))
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        return False


def publish(kind, address, data):
    started = time.time_ns()
    path = sample_path(kind, address)
    pid = os.getppid()
    for _ in range(8):
        if pid <= 1:
            return
        info = process(pid)
        if not info:
            return
        parent, birth, exe = info
        registry = Path.home() / ".claude-sessions" / f"{pid}.json"
        if exe == kind or exe.startswith(kind + "-") or (kind == "claude" and registry.is_file()):
            break
        pid = parent
    else:
        return
    record = dict(pid=pid, birth=birth, sample=reading(kind, data))
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        # A slower callback must not replace the next session's reading.
        fcntl.flock(directory, fcntl.LOCK_EX)
        try:
            old = json.loads(path.read_text())
        except (OSError, ValueError):
            old = {}
        if isinstance(old, dict) and type(old.get("started")) is int and started < old["started"] <= time.time_ns():
            return
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
            try:
                json.dump(dict(record, started=started), f, allow_nan=False)
                f.close()
                os.replace(f.name, path)
            finally:
                Path(f.name).unlink(missing_ok=True)
    finally:
        os.close(directory)
    return header_visible(kind, path, record)



def small_json(path):
    if not path.is_file() or path.is_symlink():
        raise ValueError()
    with path.open("rb") as stream:
        raw = stream.read(65537)
    if len(raw) > 65536:
        raise ValueError()
    return json.loads(raw)


def turn_context(path, sid, birth):
    if not path.is_file() or path.is_symlink():
        return
    limit = 512 * 1024
    with path.open("rb") as stream:
        start = max(0, os.fstat(stream.fileno()).st_size - limit)
        stream.seek(start)
        lines = stream.read(limit).split(b"\n")
    now = time.time_ns() // 1000
    for line in reversed(lines[int(start > 0):-1]):
        if not line:
            continue
        row = json.loads(line)
        params = row["params"]
        stamp = count(row.get("timestamp_us"), 1)
        if params.get("sessionId") != sid or not stamp or not birth <= stamp <= now:
            return
        event = params["update"]["sessionUpdate"]
        if event == "hook_execution":
            continue
        if row.get("method") != "session/update" or event not in (
                "tool_call", "tool_call_update", "agent_message_chunk", "agent_thought_chunk"):
            return
        # The completed turn's usage sums multiple calls, unlike the current context.
        used = count(params["_meta"]["totalTokens"])
        if used is not None:
            return used, stamp // 1000
        return


def active_context(kind, record):
    s = record["sample"]
    profile = s.get("profile", kind)
    home = Path.home()/("." + profile)
    sid = s.get("sid")
    if profile_name(kind, home) != profile or not sid or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", sid):
        return {}
    try:
        entries = small_json(home/"active_sessions.json")
        matches = [e for e in entries if e.get("pid") == record["pid"] and e.get("pid_start") == record["birth"]]
        if not matches:
            return s
        if len(matches) != 1 or matches[0].get("session_id") != sid:
            return {}
        if sum(e.get("session_id") == sid for e in entries) != 1:
            return s
        entry = matches[0]
        cwd = entry["cwd"]
        if not Path(cwd).is_absolute():
            return s
        folder = home/"sessions"/quote(cwd, safe="")/sid
        if folder.resolve() != folder:
            return s
        summary = small_json(folder/"summary.json")
        if summary["grok_home"] != str(home) or summary["info"]["id"] != sid or summary["info"]["cwd"] != cwd:
            return s
        s["profile"] = profile
        current = turn_context(folder/"updates.jsonl", sid, record["birth"])
        if current and count(s.get("window"), 1) and current[0] <= s["window"]:
            s["used"], s["measured"] = current
            s.pop("percent", None)
    except (OSError, KeyError, TypeError, ValueError, AttributeError, RecursionError, RuntimeError):
        pass
    return s


def read_sample(kind, address, pid):
    path = sample_path(kind, address)
    with path.open() as f:
        record = json.loads(f.read(4096))
    if record.get("pid") != pid:
        return {}
    info = process(pid)
    if not info or info[1] != record.get("birth"):
        return {}
    s = record["sample"]
    started = record.get("started")
    if type(started) is int:
        s["measured"] = started // 1_000_000
    if kind == "claude":
        session = Path.home() / ".claude-sessions" / f"{pid}.json"
        if session.exists() and json.loads(session.read_text()).get("sessionId") != s.get("sid"):
            return {}
    else:
        s = active_context(kind, record)
        if not s:
            return {}
    return dict(s, birth=info[1])


if __name__ == "__main__":
    try:
        visible = publish(sys.argv[1], os.environ.get("HC_TERMINAL_ID", ""), json.load(sys.stdin))
        if visible and sys.argv[2:] == ["--header"]:
            print("hide")
    except (OSError, TypeError, ValueError, AttributeError):
        pass
