"""Read one terminal process's context and account limits."""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

from status_sample import count, grok_week, process, read_sample, safe_model, profile_name, quota, sample_path, covers

try:
    import tomllib
except ImportError:
    tomllib = None

TAIL = 2 * 1024 * 1024
HEADER = 128 * 1024
FILE = re.compile(r"rollout-[\dT:-]+-([a-fA-F0-9-]{36})\.jsonl")
RECORD = re.compile(rb'^\s*\{(?:(?:\s*"timestamp"\s*:\s*"[^"]+"|\s*"ordinal"\s*:\s*\d+)\s*,)*\s*"type"\s*:\s*"([^"]+)"')


def primaries(paths, cwd=None):
    found = []
    for path in set(paths):
        match = FILE.fullmatch(path.name)
        if not match:
            continue
        with path.open("rb") as stream:
            line = stream.readline(HEADER)
        if not line.endswith(b"\n"):
            return None
        row = json.loads(line)
        meta = row.get("payload") or {}
        if row.get("type") != "session_meta" or meta.get("id") != match[1]:
            return None
        source = meta.get("source")
        if cwd is not None and source != "cli":
            if isinstance(source, dict) and source.get("subagent"):
                continue
            if source not in ("exec", "vscode", "mcp"):
                return None
        if source == "cli" and meta.get("thread_source") in (None, "user") and not meta.get("parent_thread_id"):
            if cwd is not None:
                directory = meta.get("cwd")
                if not isinstance(directory, str) or not Path(directory).is_absolute():
                    return None
                if directory != str(cwd):
                    continue
            found.append((path, match[1]))
    return found


def rollout(paths, cwd=None):
    found = primaries(paths, cwd)
    return found[0] if found and len(found) == 1 else None


def session_names(home):
    index = home/"session_index.jsonl"
    if index.stat().st_size > 4*1024*1024:
        return None
    names = {}
    with index.open(encoding="utf-8") as f:
        for line in f:
            entry = json.loads(line)
            names[entry.get("id")] = entry.get("thread_name")
    return names


def named_rollout(home, paths, cwd, title):
    name = re.sub(r"^[\u2800-\u28ff] ", "", title).removesuffix(" | " + cwd.name).strip()
    if not name or name.endswith(("...", "\u2026")):
        return None
    names = session_names(home)
    if names is None:
        return None
    found = primaries([p for p in paths if home/"sessions" in p.parents], cwd)
    if not found:
        return None
    # An unnamed neighbor could match the same title.
    matched = []
    for item in found:
        label = names.get(item[1])
        if not isinstance(label, str) or not label:
            return None
        if label == name:
            matched.append(item)
    return matched[0] if len(matched) == 1 else None


def client_homes(paths):
    # Idle clients can close both SQLite databases and retain only the maintenance lock.
    return {p.parent for p in paths if p.name == ".sqlite-maintenance.lock"
            or re.fullmatch(r"(?:state|logs)_\d+\.sqlite(?:-wal|-shm)?", p.name)}


def daemon_session(address, pid, listing, paths):
    homes = client_homes(paths)
    if len(homes) != 1:
        return None
    home = homes.pop()
    if not profile_name("codex", home):
        return None
    server = count(json.loads((home/"app-server-daemon/daemon.pid").read_bytes()).get("pid"), 2)
    if not server or server == pid:
        return None
    peers = set(re.findall(rb"\x00n->(0x[0-9a-f]+)\x00", listing))
    if not peers:
        return None
    data = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-p", str(server), "-F0fntd"],
                          capture_output=True, timeout=1, check=True).stdout
    # Match the client's connected socket to this daemon before considering its open files.
    sockets = set(re.findall(rb"\x00tunix\x00d(0x[0-9a-f]+)\x00", data))
    if not peers.intersection(sockets):
        return None
    files = [Path(os.fsdecode(f[1:])) for f in data.split(b"\0") if f.startswith(b"n/")]
    if not any(p.parent == home and re.fullmatch(r"state_\d+\.sqlite", p.name) for p in files):
        return None
    info = json.loads(subprocess.run([str(Path.home()/".local/bin/hc"), "get", address, "--json"],
                                    capture_output=True, timeout=.5, check=True).stdout)
    fg = info.get("foreground") or {}
    if info.get("address") != address or fg.get("pid") != pid or fg.get("name") != "codex":
        return None
    cwd = Path(fg.get("cwd"))
    if not cwd.is_absolute() or b"fcwd\x00n" + os.fsencode(cwd) + b"\x00" not in listing:
        return None
    selected = named_rollout(home, files, cwd, info.get("title") or "")
    if selected:
        paths.extend(files)
    return selected


def reset(s):
    if s.get("used") is not None:
        s["before"] = [s["used"], s.get("total")]
    s.pop("used", None)
    s.pop("total", None)
    s.pop("measured", None)


def codex_rates(s, rates, at):
    if not isinstance(rates, dict) or not at:
        return
    # Agent Usage omits replay bursts and model-specific limits from the account reading.
    last = s.get("rateAt")
    if last and abs(at-last) <= 50:
        s["rates"] = s.get("priorRates", {})
    else:
        s["priorRates"] = s.get("rates", {})
        if not rates.get("limit_name") and rates.get("limit_id") in (None, "codex"):
            current = {}
            for item in (rates.get("primary"), rates.get("secondary")):
                if isinstance(item, dict):
                    key = {300: "short", 10080: "week"}.get(item.get("window_minutes"))
                    reset = count(item.get("resets_at"), 1)
                    value = quota(item.get("used_percent"), reset*1000 if reset else None, at)
                    if key and value:
                        current[key] = value
            if current:
                s["rates"] = current
    s["rateAt"] = at


def timestamp(row):
    try:
        return int(datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()*1000)
    except (AttributeError, KeyError, ValueError, OverflowError):
        return None


def update(s, line):
    match = RECORD.match(line[:160])
    if not match:
        return
    kind = match[1]
    if kind == b"compacted":
        reset(s)
        return
    if kind not in (b"event_msg", b"turn_context", b"token_usage_record"):
        return
    if kind == b"event_msg" and not re.search(
            rb'"type"\s*:\s*"(token_count|context_compacted|thread_rolled_back|task_started|thread_settings_applied)"', line[:220]):
        return
    row = json.loads(line)
    p = row.get("payload") or {}
    event = p.get("type")
    model = (p.get("thread_settings") or {}).get("model") if event == "thread_settings_applied" else p.get("model")
    if safe_model(model):
        if s.get("model") and model != s["model"]:
            reset(s)
            s.pop("window", None)
        s["model"] = model
    if event in ("context_compacted", "thread_rolled_back"):
        reset(s)
    elif event == "task_started":
        size = count(p.get("model_context_window"), 1)
        if size and size != s.get("window"):
            reset(s)
            s["window"] = size
    elif event == "token_count":
        at = timestamp(row)
        codex_rates(s, p.get("rate_limits"), at)
        info = p.get("info")
        if not isinstance(info, dict):
            return
        used = count((info.get("last_token_usage") or {}).get("total_tokens"))
        total = count((info.get("total_token_usage") or {}).get("total_tokens"))
        if [used, total] == s.get("before"):
            return
        s.pop("before", None)
        s.update(used=used, total=total, measured=at, window=count(info.get("model_context_window"), 1))


def scan(path, sid, prior):
    with path.open("rb") as stream:
        st = os.fstat(stream.fileno())
        identity = [sid, str(st.st_dev), str(st.st_ino)]
        keep = prior.get("file") == identity and 0 <= prior.get("offset", -1) <= st.st_size
        start = prior["offset"] if keep else 0
        s = dict(prior) if keep else {}
        if st.st_size - start > TAIL:
            start = st.st_size - TAIL
            reset(s)
            s = {"skip": True, "before": s.get("before")}
        stream.seek(start)
        data = stream.read(TAIL)
        end = data.rfind(b"\n") + 1
        lines = data[:end].split(b"\n")
        if s.get("skip") and end:
            lines = lines[1:]
            s.pop("skip")
        for line in lines:
            try:
                update(s, line)
            except (TypeError, ValueError, AttributeError):
                reset(s)
        partial = data[end:]
        partial_type = RECORD.match(partial[:160])
        if partial_type and partial_type[1] == b"compacted":
            reset(s)
        if len(partial) > HEADER:
            # A large incomplete record may be compacted; discard the old measurement.
            reset(s)
            s["skip"] = True
            end = len(data)
        return dict(s, sid=sid, file=identity, offset=start+end)


def session_home(paths, active):
    homes = client_homes(paths)
    if len(homes) == 1:
        home = homes.pop()
        if home/"sessions" in active.parents:
            return home
    return None


def config_threshold(paths, cwd, profile, pid):
    homes = {p.parent for p in paths if re.fullmatch(r"state_\d+\.sqlite(?:-wal|-shm)?", p.name)}
    if len(homes) != 1 or not tomllib or not cwd:
        return None
    home = homes.pop()
    config = home/"config.toml"
    if not config.is_file() or config.stat().st_size > 1024*1024:
        return None
    cfg = tomllib.loads(config.read_text())
    key = "model_auto_compact_token_limit"
    profile = profile or cfg.get("profile")
    profiles = cfg.get("profiles") or {}
    value = (profiles.get(profile) or {}).get(key, cfg.get(key))
    if not count(value, 1):
        return None
    info = process(pid)
    if not info or config.stat().st_mtime_ns >= info[1] * 1000:
        return None
    for parent in (cwd, *cwd.parents):
        local = parent/".codex/config.toml"
        if local != config and local.is_file():
            return None
    return value


def announce(kind, address, pid, sample, options):
    sid = options.get("visibleSid")
    expires = count(options.get("expires"), 1)
    now = time.time_ns() // 1_000_000
    if not sid or sid != sample.get("sid") or not expires or not now < expires <= now + 12000:
        return
    if not sample.get("profile") or not 0 < (sample.get("measured") or 0) <= now:
        return
    if sample.get("used") is None and sample.get("percent") is None:
        return
    needed = ("short", "week") if kind == "claude" else ("week",)
    present = [sample[k] for k in needed if sample.get(k)]
    if any(not (0 < q.get("at", 0) <= now < q.get("reset", 0)) for q in present):
        return
    lease = dict(sid=sid, pid=pid, birth=sample["birth"], profile=sample["profile"],
                 expires=min([expires, *(q["reset"] for q in present)]),
                 absent=[k for k in needed if not sample.get(k)])
    if kind == "grok" and sample.get("week"):
        lease["week"] = sample["week"]
    if not covers(kind, sample, lease, now):
        return
    path = sample_path(kind, address)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        try:
            json.dump(lease, out)
            out.close()
            os.replace(out.name, path.with_name("header-" + path.name))
        finally:
            Path(out.name).unlink(missing_ok=True)


def sample(kind, address, pid, prior, options):
    if kind != "codex":
        s = read_sample(kind, address, pid)
        if kind == "claude" and s:
            limit = (options.get("models") or {}).get(s.get("modelId"))
            if count(limit, 1):
                s["threshold"] = limit
        if kind == "grok" and s.get("profile") == "grok" and Path(os.environ.get("GROK_HOME") or Path.home()/".grok") == Path.home()/".grok":
            s["week"] = grok_week(Path(__file__).resolve().parents[2])
        if s:
            announce(kind, address, pid, s, options)
        return s
    listing = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-p", str(pid), "-F0fn"],
                             capture_output=True, timeout=1.5, check=True)
    paths = [Path(os.fsdecode(f[1:])) for f in listing.stdout.split(b"\0") if f.startswith(b"n/")]
    selected = rollout(paths)
    if not selected and not any(FILE.fullmatch(p.name) for p in paths):
        selected = daemon_session(address, pid, listing.stdout, paths)
    if selected:
        s = scan(*selected, prior)
        home = session_home(paths, selected[0])
        s["profile"] = profile_name(kind, home) if home else None
        s.pop("threshold", None)
        if "limit" in options:
            limit = options["limit"]
        else:
            cwd = re.search(rb"fcwd\x00n([^\x00]+)\x00", listing.stdout)
            try:
                limit = config_threshold(paths, Path(os.fsdecode(cwd[1])) if cwd else None, options.get("profile"), pid)
            except (OSError, ValueError, TypeError, AttributeError):
                limit = None
        if count(limit, 1):
            s["threshold"] = limit
        return s
    return {}


if __name__ == "__main__":
    try:
        kind, address, pid, prior, *options = sys.argv[1:]
        if kind not in ("codex", "claude", "grok") or not re.fullmatch(r"t[0-9a-z]+", address) or int(pid) <= 1:
            raise ValueError()
        result = sample(kind, address, int(pid), json.loads(prior), json.loads(options[0]) if options else {})
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        result = {}
    print(json.dumps(result, allow_nan=False))
