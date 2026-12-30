"""Everything that depends on the kind of agent (Claude Code, Codex): flags, trust, login, transcripts, screens."""
from __future__ import annotations

import glob
import json
import os
import re
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

import herdr

HOME = Path.home()

RULE = "\u2500" * 10
REPLY_MARK = "\u23fa"
PROMPT_MARK = "\u276f"
# A menu that waits for a key: a numbered item or a checkbox under the cursor.
DIALOG_LINE = re.compile("^\\s*[\u276f\u203a]\\s*(?:\\d+\\.|\\[)")
BOX = " \u2502\u256d\u256e\u2570\u256f\u2500"
SHELLS = ("zsh", "bash", "sh", "dash", "ksh", "fish")
# Framework Python on macOS runs a script as .../MacOS/Python.
INTERPRETER = re.compile(r"(python|node|bun|deno|ruby|perl|php)[\d.]*$", re.I)
STILL_RUNNING = re.compile(
    r"^\d+ (?:background )?(?:shell|monitor|task|agent|subagent|teammate)s?"
    r"(?:,? (?:and )?\d+ (?:background )?(?:shell|monitor|task|agent|subagent|teammate)s?)* still running$")


def flat(screen: str) -> str:
    return " ".join(screen.lower().split())


def expand(path: str) -> Path:
    path = re.sub(r"^(\$HOME|\$\{HOME\}|~)", str(HOME), path)
    return Path(path)


def launcher_text(run: list[str]) -> str:
    """The text of a shell-script launcher (a provider profile wrapper), or "" for a binary."""
    exe = shutil.which(run[0]) if run else None
    if not exe:
        return ""
    try:
        if os.path.getsize(exe) > 64 * 1024:
            return ""
        return Path(exe).read_text()
    except (OSError, UnicodeDecodeError):
        return ""


def run_quiet(argv: list[str], timeout: float = 20, stderr: bool = False) -> tuple[int, str]:
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)
    return r.returncode, r.stdout + (r.stderr if stderr else "")


def inside(path: str, root: str) -> bool:
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)


def trusted_in(roots: set[str], folder: str) -> bool:
    """The folder or a folder above it is trusted; the home folder's trust never counts."""
    home = os.path.realpath(str(HOME))
    roots = {os.path.realpath(r) for r in roots}
    path = os.path.realpath(folder)
    while True:
        if path in roots and path != home:
            return True
        parent = os.path.dirname(path)
        if parent == path:
            return False
        path = parent


def env_of(pid, name: str) -> tuple[bool, str | None]:
    """(process seen, value of its environment variable); macOS ps shows the env of the user's own processes."""
    if not pid:
        return False, None
    rc, out = run_quiet(["ps", "eww", "-o", "command=", "-p", str(int(pid))], timeout=5)
    if rc != 0 or not out.strip():
        return False, None
    found = re.findall(rf"(?:^|\s){name}=(\S+)", out)
    return True, (found[-1] if found else None)


def screen_tail(screen: str, count: int = 25) -> str:
    lines = [line.rstrip() for line in screen.splitlines()]
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines[-count:])


def start_dialog(screen: str) -> str | None:
    """A menu at the bottom of a starting agent's screen, named by its first line; the status line doesn't count."""
    lines = [line for line in screen_tail(screen, 30).splitlines() if "auto mode on" not in line.lower()]
    at = next((i for i, line in enumerate(lines) if DIALOG_LINE.match(line)), None)
    if at is None:
        return None
    top = max((i for i in range(at) if RULE in lines[i]), default=-1) + 1
    title = next((t for t in (line.strip(BOX) for line in lines[top:at]) if t), lines[at].strip(BOX))
    return title[:160]


class Facts:
    """What a transcript says about the session's last turn."""

    def __init__(self):
        self.api: dict | None = None
        self.last_text = ""
        self.pending: set[str] = set()
        self.mtime: float | None = None


def read_tail(path: Path, feed, facts: Facts, tail_bytes: int = 512 * 1024) -> Facts:
    try:
        size = path.stat().st_size
        facts.mtime = path.stat().st_mtime
        with open(path, "rb") as f:
            f.seek(max(0, size - tail_bytes))
            chunk = f.read()
    except OSError:
        return facts
    lines = chunk.split(b"\n")
    if size > tail_bytes:
        lines = lines[1:]
    for raw in lines:
        try:
            entry = json.loads(raw)
        except ValueError:
            continue
        if isinstance(entry, dict):
            feed(facts, entry)
    return facts


class Kind:
    name = ""
    label = ""
    # False: login() always answers "no check", which says nothing about a lost login.
    checks_login = True

    def claims(self, key: str, entry: dict) -> bool:
        run = entry.get("run") or [""]
        names = [key, os.path.basename(run[0]), *(entry.get("match") or [])]
        return any(n == self.name or n.startswith(self.name + "-") for n in names if n)

    # Overridden per kind.
    def config_dir(self, entry: dict) -> Path: ...
    def mode_args(self) -> list[str]: ...
    def role_args(self, cfg: dict, entry: dict) -> list[str]: ...
    def session_args(self, session_id: str | None, name: str) -> list[str]: ...
    def new_session_id(self) -> str | None: ...
    def trusted(self, entry: dict, folder: str) -> bool | None: ...
    def forbidden(self, folder: str, text: str) -> str | None: return None
    def login(self, entry: dict, now: float) -> tuple[str | None, str | None]: ...
    def usage(self, entry: dict, now: float) -> dict | None: return None
    def org(self, entry: dict) -> str | None: return None

    def remainder(self, entry: dict, now: float) -> tuple[int | None, float | None]:
        """100 minus the most used live window, and when it was read."""
        u = self.usage(entry, now)
        return (usage_left(u, now), u.get("at")) if u else (None, None)
    def is_self(self, entry: dict) -> bool: ...
    def session_of(self, term: dict) -> str | None: ...
    def transcript_path(self, entry: dict, session_id: str | None, term: dict) -> Path | None: ...
    def facts(self, path: Path) -> Facts: ...
    def start_block(self, screen: str) -> tuple[str, str] | None: ...
    def screen_limit(self, screen: str) -> str | None: ...
    def screen_login(self, screen: str) -> bool: ...
    def screen_blocked(self, screen: str) -> str | None: return None
    def auto_on(self, screen: str) -> bool | None: ...
    def home_of(self, term: dict) -> Path | None: return None


# --- Claude Code ---

CLAUDE_LIMIT_KINDS = {
    "five_hour": "5ч",
    "seven_day": "неделя",
    "seven_day_overage_included": "модель",
    "overage": "траты",
}
CLAUDE_AUTH_ERRORS = ("authentication_failed", "oauth_org_not_allowed", "verification_required")
CLAUDE_LIMIT_LINE = re.compile(
    "^(?:[\u23fa\u23bf]\\s*)?" r"(?:you've hit your|you've reached your|you're out of usage credits)", re.IGNORECASE)
CLAUDE_TRUST = ("one you trust?", "yes, i trust this folder", "quick safety check")
CLAUDE_LOGIN = ("please run /login", "login expired", "select login method")
# Narrow on purpose: both phrases of the error text, not its code.
CLAUDE_BLOCK = re.compile("can['\u2019]t receive replies", re.IGNORECASE)
CLAUDE_BLOCK_WHERE = "verification portal"
CLAUDE_MCP = ("new mcp server", "mcp servers found in this project", "mcp server found in this project")


def claude_text(entry: dict) -> str:
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")


def claude_limit_kind(rate_type, api_error, text: str) -> str:
    if rate_type in CLAUDE_LIMIT_KINDS:
        return CLAUDE_LIMIT_KINDS[rate_type]
    if api_error == "model_requires_usage_credits":
        return "модель"
    low = text.lower()
    if "5-hour" in low:
        return "5ч"
    if "weekly" in low:
        return "неделя"
    if "spend limit" in low or "usage credits" in low:
        return "траты"
    return "модель"


def claude_blocked(text: str) -> str | None:
    """The account block error from its first phrase on, or None."""
    text = " ".join((text or "").split())
    hit = CLAUDE_BLOCK.search(text)
    return text[hit.start():][:300] if hit and CLAUDE_BLOCK_WHERE in text.lower() else None


def claude_api_error(entry: dict) -> dict | None:
    """The event an API error entry means; only Claude Code's own error entries count, not quoted text."""
    if entry.get("type") != "assistant" or entry.get("isApiErrorMessage") is not True:
        return None
    code = entry.get("error") or ""
    text = claude_text(entry).strip()
    if claude_blocked(text):
        return {"event": "заблокирован", "limit": code or "блок", "resets": None, "text": text,
                "at": entry.get("timestamp")}
    if code == "rate_limit":
        info = (entry.get("apiErrorParams") or {}).get("rate_limit_info") or entry.get("quotaLimits") or {}
        resets = info.get("resetsAt")
        return {"event": "лимит", "limit": claude_limit_kind(info.get("rateLimitType"), entry.get("apiError"), text),
                "resets": int(resets) if isinstance(resets, (int, float)) else None, "text": text,
                "at": entry.get("timestamp")}
    if code in CLAUDE_AUTH_ERRORS:
        return {"event": "разлогинен", "limit": code, "resets": None, "text": text, "at": entry.get("timestamp")}
    return {"event": "ошибка", "limit": code or entry.get("apiError") or "api", "resets": None, "text": text,
            "at": entry.get("timestamp")}


def claude_feed(facts: Facts, entry: dict) -> None:
    kind = entry.get("type")
    content = (entry.get("message") or {}).get("content")
    blocks = content if isinstance(content, list) else []
    if kind == "assistant":
        facts.api = claude_api_error(entry)
        if not facts.api:
            text = claude_text(entry).strip()
            if text:
                facts.last_text = text
        for b in blocks:
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id"):
                facts.pending.add(b["id"])
    elif kind == "user":
        for b in blocks:
            if isinstance(b, dict) and b.get("type") == "tool_result":
                facts.pending.discard(b.get("tool_use_id"))


def last_reply(screen: str) -> list[str]:
    """Lines of the last reply above Claude Code's prompt box."""
    lines = screen.splitlines()
    bottom = len(lines)
    for i in range(len(lines) - 2, -1, -1):
        if lines[i].startswith(RULE) and lines[i + 1].startswith(PROMPT_MARK):
            bottom = i
            break
    for i in range(bottom - 1, -1, -1):
        if lines[i].startswith(REPLY_MARK):
            return lines[i:bottom]
    return []


def iso_epoch(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


class Claude(Kind):
    name = "claude"
    label = "Claude Code"

    def _set_dir(self, entry: dict) -> Path | None:
        m = re.search(r"CLAUDE_CONFIG_DIR=[\"']?([^\"'\s;]+)", launcher_text(entry.get("run") or []))
        return expand(m.group(1)) if m else None

    def config_dir(self, entry: dict) -> Path:
        return self._set_dir(entry) or HOME / ".claude"

    def state_json(self, entry: dict) -> Path:
        explicit = self._set_dir(entry)
        return explicit / ".claude.json" if explicit else HOME / ".claude.json"

    def mode_args(self) -> list[str]:
        return []

    def profile_settings(self, entry: dict) -> dict:
        try:
            data = json.loads((self.config_dir(entry) / "settings.json").read_text())
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def compact_models(self, cfg: dict, entry: dict) -> set[str]:
        per_model = self.profile_settings(entry).get("modelSettings")
        models = set(per_model) if isinstance(per_model, dict) else set()
        model = cfg.get("model") or ""
        if model.startswith("claude-"):
            models.add(model)
        return models

    def settings(self, cfg: dict, entry: dict) -> dict:
        """The role's settings; `autocompact` becomes modelSettings for each model the profile tunes,
        "profile" leaves the window to the profile's own settings."""
        out = json.loads(json.dumps(cfg.get("settings") or {}))
        window = cfg.get("autocompact")
        if window == "profile":
            out.pop("autoCompactWindow", None)
            per_model = out.get("modelSettings")
            if isinstance(per_model, dict):
                for m, item in list(per_model.items()):
                    if isinstance(item, dict) and "autoCompactWindow" in item:
                        del item["autoCompactWindow"]
                        if not item:
                            del per_model[m]
                            if not per_model:
                                del out["modelSettings"]
        elif window:
            per_model = out.setdefault("modelSettings", {})
            for m in sorted(self.compact_models(cfg, entry)):
                per_model.setdefault(m, {})["autoCompactWindow"] = window if window == "auto" else int(window)
            if not per_model:
                del out["modelSettings"]
        return out

    def role_args(self, cfg: dict, entry: dict) -> list[str]:
        args = []
        if cfg.get("model"):
            args += ["--model", str(cfg["model"])]
        if cfg.get("effort"):
            args += ["--effort", str(cfg["effort"])]
        settings = self.settings(cfg, entry)
        if settings:
            args += ["--settings", json.dumps(settings, ensure_ascii=False, separators=(",", ":"))]
        if cfg.get("append_system_prompt"):
            args += ["--append-system-prompt", str(cfg["append_system_prompt"])]
        return args + [str(a) for a in cfg.get("args") or []]

    def new_session_id(self) -> str:
        import uuid
        return str(uuid.uuid4())

    def session_args(self, session_id: str | None, name: str) -> list[str]:
        return (["--session-id", session_id] if session_id else []) + ["-n", name]

    def trusted(self, entry: dict, folder: str) -> bool:
        try:
            projects = json.loads(self.state_json(entry).read_text()).get("projects") or {}
        except (OSError, ValueError, AttributeError):
            return False
        return trusted_in({k for k, v in projects.items() if isinstance(v, dict) and v.get("hasTrustDialogAccepted")},
                          folder)

    def login(self, entry: dict, now: float) -> tuple[str | None, str | None]:
        """(why it can't work or None, when the login expires)."""
        rc, out = run_quiet([*entry["run"], "auth", "status", "--json"])
        try:
            auth = json.loads(out)
        except ValueError:
            auth = None
        if not isinstance(auth, dict):
            return "не узнал вход: auth status не ответил", None
        expires_at = auth.get("loginExpiresAt")
        if rc != 0 or auth.get("loggedIn") is not True:
            return "не залогинен", expires_at
        expires = iso_epoch(expires_at)
        if expires is not None and expires <= now:
            return "вход истек", expires_at
        return None, expires_at

    def usage(self, entry: dict, now: float) -> dict | None:
        """The status line cache of the profile: its 5h and week windows, resets in ms."""
        cache = self.config_dir(entry) / "statusline/.usage-cache.json"
        try:
            raw = json.loads(cache.read_text())
            at = cache.stat().st_mtime
        except (OSError, ValueError):
            return None
        if not isinstance(raw, dict):
            return None
        return windows(raw.get("fiveHour"), raw.get("fiveHourResets"), raw.get("sevenDay"), raw.get("sevenDayResets"),
                       at)

    def org(self, entry: dict) -> str | None:
        rc, out = run_quiet([*entry["run"], "auth", "status", "--json"])
        try:
            return json.loads(out).get("orgId") or None
        except (ValueError, AttributeError):
            return None

    def is_self(self, entry: dict) -> bool:
        if os.environ.get("CLAUDECODE") != "1":
            return False
        mine = os.environ.get("CLAUDE_CONFIG_DIR")
        theirs = self._set_dir(entry)
        if mine and theirs:
            return os.path.realpath(mine) == os.path.realpath(str(theirs))
        return not mine and not theirs

    def home_of(self, term: dict) -> Path | None:
        seen, value = env_of((term.get("foreground") or {}).get("pid"), "CLAUDE_CONFIG_DIR")
        return Path(value) if value else (HOME / ".claude" if seen else None)

    def session_of(self, term: dict) -> str | None:
        pid = (term.get("foreground") or {}).get("pid")
        try:
            identity = f"{int(pid)}.json"
            root = self.home_of(term)
            local = root / "sessions" / identity if root else None
            path = local if local and local.exists() else HOME / ".claude-sessions" / identity
            return json.loads(path.read_text()).get("sessionId")
        except (OSError, ValueError, TypeError):
            return None

    def transcript_path(self, entry: dict | None, session_id: str | None, term: dict) -> Path | None:
        if not session_id:
            return None
        dirs = [self.config_dir(entry)] if entry else []
        for d in dirs or [HOME / ".claude", *sorted(HOME.glob(".claude-*"))]:
            hits = sorted((d / "projects").glob(f"*/{session_id}.jsonl"))
            if hits:
                return hits[0]
        return None

    def facts(self, path: Path) -> Facts:
        return read_tail(path, claude_feed, Facts())

    def start_block(self, screen: str) -> tuple[str, str] | None:
        """A known startup dialog: a menu at the bottom of the screen; the status line doesn't count."""
        lines = [line for line in screen_tail(screen, 30).splitlines() if "auto mode on" not in line.lower()]
        if not any(DIALOG_LINE.match(line) for line in lines):
            return None
        low = flat("\n".join(lines))
        if any(m in low for m in CLAUDE_TRUST):
            return "доверие", "папка не доверена: экран доверия"
        if any(m in low for m in CLAUDE_LOGIN):
            return "вход", "разлогинен: экран входа"
        if any(m in low for m in CLAUDE_MCP):
            return "mcp", "MCP-серверы проекта не включены в этом аккаунте: выбор при первом старте делает пользователь"
        if "auto mode" in low:
            return "auto", "разовое предупреждение режима auto: пользователь подтверждает его один раз сам"
        return None

    def screen_limit(self, screen: str) -> str | None:
        for line in last_reply(screen):
            if CLAUDE_LIMIT_LINE.match(line.strip()):
                return line.strip()
        return None

    def screen_login(self, screen: str) -> bool:
        return any(m in " ".join(last_reply(screen)).lower() for m in CLAUDE_LOGIN)

    def screen_blocked(self, screen: str) -> str | None:
        return claude_blocked(" ".join(last_reply(screen)))

    def auto_on(self, screen: str) -> bool:
        return "auto mode on" in flat(screen)


def windows(five, five_resets_ms, week, week_resets_ms, at: float) -> dict:
    """{five_hour, seven_day: {used %, resets epoch s} or None, at}: the shape every kind's usage has."""
    def one(used, resets_ms):
        if used is None:
            return None
        return {"used": int(round(float(used))), "resets": resets_ms / 1000 if resets_ms else None}
    return {"five_hour": one(five, five_resets_ms), "seven_day": one(week, week_resets_ms), "at": at}


def live_window(w: dict | None, now: float) -> dict | None:
    """The window, or None once its reset has passed: then it is empty again."""
    if not w or (w.get("resets") is not None and w["resets"] <= now):
        return None
    return w


def usage_left(usage: dict | None, now: float) -> int | None:
    if not usage:
        return None
    used = 0
    for key in ("five_hour", "seven_day"):
        w = live_window(usage.get(key), now)
        if w:
            used = max(used, w["used"])
    return 100 - used


# --- Codex ---

# The last one is the "Open restricted" screen of a folder saved as untrusted.
CODEX_TRUST = ("do you trust the files in this folder", "trust this folder", "allow codex to work in this folder",
               "from untrusted folders stay disabled")
CODEX_LOGIN = ("sign in with chatgpt", "please log in", "codex login")
CODEX_LIMIT = re.compile("you(?:'|\u2019)ve hit your usage limit", re.IGNORECASE)
CODEX_AGAIN = re.compile(r"try again at (?:([A-Z][a-z]{2})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?"
                         r"(\d{1,2}):(\d{2})\s*([AP]M)?", re.IGNORECASE)
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def codex_checkout(folder: Path) -> tuple[Path | None, Path | None]:
    """The nearest git checkout and the repository its trust is saved for: the main one for a worktree."""
    for root in (folder, *folder.parents):
        git = root / ".git"
        if git.is_dir() and (git / "HEAD").exists():
            return root, root
        if not git.is_file():
            continue
        try:
            link = Path(os.path.realpath(root / git.read_text().strip().removeprefix("gitdir:").strip()))
            back = Path(os.path.realpath(link / (link / "gitdir").read_text().strip()))
        except (OSError, ValueError):
            return root, None
        common = link.parent.parent
        owned = link.parent.name == "worktrees" and back == git and os.path.realpath(common.parent / ".git") == str(common)
        return root, common.parent if owned else None
    return None, None


def codex_opens(levels: dict[str, str], folder: str, codex_home: Path) -> bool:
    """Codex opens the folder without its trust screen: the rule of its own startup (0.180.0).

    Trust is not inherited from a plain parent folder, and a folder outside git with no `.codex` is not asked about."""
    cwd = Path(os.path.realpath(folder))
    saved = levels.get(str(cwd)) or levels.get(folder)
    if saved:
        return saved == "trusted"
    root, repo = codex_checkout(cwd)
    top = root or cwd
    shared = levels.get(str(top)) or levels.get(str(repo))
    dirs = [d for d in (cwd, *cwd.parents) if d == top or top in d.parents]
    layers = [d for d in dirs if (d / ".codex").is_dir() and os.path.realpath(d / ".codex") != os.path.realpath(codex_home)]
    if layers:
        return all((levels.get(str(d)) or shared) == "trusted" for d in layers)
    return shared == "trusted" if shared else root is None


def codex_reset(text: str, windows: dict, now: float) -> tuple[str, int | None]:
    """The limit's window and reset time: from the last rate_limits at 100%, else from 'try again at'."""
    full = [w for w in windows.values() if isinstance(w, dict) and (w.get("used_percent") or 0) >= 100]
    if full:
        w = max(full, key=lambda x: x.get("window_minutes") or 0)
        minutes = w.get("window_minutes")
        kind = "5ч" if minutes == 300 else "неделя" if minutes == 10080 else "лимит"
        return kind, int(w["resets_at"]) if w.get("resets_at") else None
    m = CODEX_AGAIN.search(text)
    if not m:
        return "лимит", None
    month, day, year = m.group(1), m.group(2), m.group(3)
    hour, minute, half = int(m.group(4)), int(m.group(5)), (m.group(6) or "").upper()
    if half == "PM" and hour < 12:
        hour += 12
    if half == "AM" and hour == 12:
        hour = 0
    at = datetime.fromtimestamp(now).replace(hour=hour, minute=minute, second=0, microsecond=0)
    if month and month.lower() in MONTHS:
        return "лимит", int(at.replace(year=int(year), month=MONTHS.index(month.lower()) + 1, day=int(day)).timestamp())
    return "лимит", int(at.timestamp() if at.timestamp() > now else at.timestamp() + 86400)


def codex_feed_at(now: float):
    def feed(facts: Facts, entry: dict) -> None:
        payload = entry.get("payload") or {}
        kind = payload.get("type")
        windows = facts.__dict__.setdefault("windows", {})
        if entry.get("type") == "event_msg":
            if kind == "task_started":
                facts.api = None
                facts.pending = set()
            elif kind == "token_count" and isinstance(payload.get("rate_limits"), dict):
                rl = payload["rate_limits"]
                windows.clear()
                windows.update({k: rl.get(k) for k in ("primary", "secondary")})
            elif kind == "task_complete":
                facts.pending = set()
                err = payload.get("error") or {}
                if err:
                    code = err.get("codex_error_info") or ""
                    text = err.get("message") or ""
                    at = entry.get("timestamp")
                    if code == "usage_limit_exceeded" or CODEX_LIMIT.search(text):
                        limit, resets = codex_reset(text, windows, now)
                        facts.api = {"event": "лимит", "limit": limit, "resets": resets, "text": text, "at": at}
                    elif "auth" in code or "unauthorized" in code or "login" in text.lower():
                        facts.api = {"event": "разлогинен", "limit": code or "auth", "resets": None, "text": text,
                                     "at": at}
                    else:
                        facts.api = {"event": "ошибка", "limit": code or "error", "resets": None, "text": text,
                                     "at": at}
                elif payload.get("last_agent_message"):
                    facts.last_text = str(payload["last_agent_message"]).strip()
            elif kind == "error":
                facts.api = {"event": "ошибка", "limit": payload.get("codex_error_info") or "error",
                             "resets": None, "text": payload.get("message") or ""}
        elif entry.get("type") == "response_item":
            if kind in ("function_call", "custom_tool_call", "local_shell_call") and payload.get("call_id"):
                facts.pending.add(payload["call_id"])
            elif kind in ("function_call_output", "custom_tool_call_output"):
                facts.pending.discard(payload.get("call_id"))
            elif kind == "message" and payload.get("role") == "assistant":
                text = "".join(c.get("text", "") for c in payload.get("content") or []
                               if isinstance(c, dict) and c.get("type") == "output_text").strip()
                if text:
                    facts.last_text = text
    return feed


def codex_usage(path: Path, tail_bytes: int = 512 * 1024) -> dict | None:
    try:
        size = path.stat().st_size
        with open(path, "rb") as f:
            f.seek(max(0, size - tail_bytes))
            lines = f.read().split(b"\n")
    except OSError:
        return None
    for raw in reversed(lines):
        if b'"rate_limits"' not in raw:
            continue
        try:
            entry = json.loads(raw)
        except ValueError:
            continue
        rl = (entry.get("payload") or {}).get("rate_limits")
        if not isinstance(rl, dict) or rl.get("limit_id") not in (None, "codex"):
            continue
        by = {}
        for w in (rl.get("primary"), rl.get("secondary")):
            if isinstance(w, dict) and w.get("used_percent") is not None:
                key = "five_hour" if (w.get("window_minutes") or 0) <= 300 else "seven_day"
                by[key] = (w["used_percent"], (w.get("resets_at") or 0) * 1000 or None)
        if not by:
            continue
        at = iso_epoch(entry.get("timestamp")) or path.stat().st_mtime
        five, week = by.get("five_hour", (None, None)), by.get("seven_day", (None, None))
        return windows(five[0], five[1], week[0], week[1], at)
    return None


class Codex(Kind):
    name = "codex"
    label = "Codex"

    def config_dir(self, entry: dict) -> Path:
        m = re.search(r"CODEX_HOME=[\"']?([^\"'\s;]+)", launcher_text(entry.get("run") or []))
        return expand(m.group(1)) if m else HOME / ".codex"

    def mode_args(self) -> list[str]:
        return []

    def role_args(self, cfg: dict, entry: dict) -> list[str]:
        args = []
        if cfg.get("model"):
            args += ["-m", str(cfg["model"])]
        if cfg.get("effort"):
            args += ["-c", f'model_reasoning_effort="{cfg["effort"]}"']
        for key, value in (cfg.get("config") or {}).items():
            args += ["-c", f"{key}={json.dumps(value)}"]
        return args + [str(a) for a in cfg.get("args") or []]

    def new_session_id(self) -> None:
        return None

    def session_args(self, session_id: str | None, name: str) -> list[str]:
        return []

    def trusted(self, entry: dict, folder: str) -> bool:
        try:
            import tomllib
        except ImportError:
            try:
                import tomli as tomllib
            except ImportError:
                try:
                    from pip._vendor import tomli as tomllib
                except ImportError:
                    return False
        try:
            config = tomllib.loads((self.config_dir(entry) / "config.toml").read_text())
        except (OSError, UnicodeError, tomllib.TOMLDecodeError):
            return False
        projects = config.get("projects", {})
        if not isinstance(projects, dict):
            return False
        levels = {k: v["trust_level"] for k, v in projects.items() if isinstance(v, dict) and v.get("trust_level")}
        return codex_opens(levels, folder, self.config_dir(entry))

    def login(self, entry: dict, now: float) -> tuple[str | None, str | None]:
        # Codex prints the login status to stderr.
        rc, out = run_quiet([entry["run"][0], "login", "status"], stderr=True)
        logged_in = rc == 0 and re.search(r"^logged in\b", out, re.IGNORECASE | re.MULTILINE)
        return (None if logged_in else "не залогинен"), None

    def usage(self, entry: dict, now: float) -> dict | None:
        """The last rate_limits of the newest session file of this home; Codex writes them after each answer."""
        files = sorted(glob.glob(str(self.config_dir(entry) / "sessions/*/*/*/rollout-*.jsonl")))[-40:]
        files.sort(key=lambda f: os.path.getmtime(f) if os.path.exists(f) else 0)
        for f in reversed(files[-3:]):
            found = codex_usage(Path(f))
            if found:
                return found
        return None

    def is_self(self, entry: dict) -> bool:
        if not any(k.startswith("CODEX_") for k in os.environ) or os.environ.get("CLAUDECODE") == "1":
            return False
        mine = os.environ.get("CODEX_HOME")
        theirs = self.config_dir(entry)
        return os.path.realpath(mine or str(HOME / ".codex")) == os.path.realpath(str(theirs))

    def home_of(self, term: dict) -> Path | None:
        seen, value = env_of((term.get("foreground") or {}).get("pid"), "CODEX_HOME")
        return Path(value) if value else (HOME / ".codex" if seen else None)

    def session_of(self, term: dict, entry: dict | None = None) -> str | None:
        path = self._rollout(term, entry)
        return "-".join(path.stem.split("-")[-5:]) if path else None

    def _rollout(self, term: dict, entry: dict | None) -> Path | None:
        """The first interactive session started in the terminal's folder after the terminal was made.

        The first, not the newest: `codex exec` reviews and later agents in the same folder come after it."""
        home = self.config_dir(entry) if entry else HOME / ".codex"
        since = (term.get("created_ms") or 0) / 1000 - 5
        cwd = os.path.realpath(term.get("cwd") or "")
        best, best_at = None, None
        for f in sorted(glob.glob(str(home / "sessions/*/*/*/rollout-*.jsonl")), reverse=True)[:200]:
            try:
                if os.path.getmtime(f) < since:
                    continue
                with open(f) as fh:
                    first = json.loads(fh.readline())
            except (OSError, ValueError):
                continue
            meta = first.get("payload") or {}
            source = meta.get("source")
            if isinstance(source, dict) or source == "exec" or os.path.realpath(meta.get("cwd") or "") != cwd:
                continue
            at = iso_epoch(meta.get("timestamp") or first.get("timestamp")) or os.path.getmtime(f)
            if at >= since and (best_at is None or at < best_at):
                best, best_at = f, at
        return Path(best) if best else None

    def transcript_path(self, entry: dict | None, session_id: str | None, term: dict) -> Path | None:
        home = self.config_dir(entry) if entry else HOME / ".codex"
        if session_id:
            hits = glob.glob(str(home / f"sessions/*/*/*/rollout-*{session_id}.jsonl"))
            if hits:
                return Path(sorted(hits)[-1])
        return self._rollout(term, entry)

    def facts(self, path: Path) -> Facts:
        return read_tail(path, codex_feed_at(time.time()), Facts())

    def start_block(self, screen: str) -> tuple[str, str] | None:
        low = flat(screen)
        if any(m in low for m in CODEX_TRUST):
            return "доверие", "папка не доверена: экран доверия Codex"
        if any(m in low for m in CODEX_LOGIN):
            return "вход", "разлогинен: экран входа Codex"
        return None

    def screen_limit(self, screen: str) -> str | None:
        lines = [line.strip() for line in screen.splitlines() if line.strip()]
        for line in reversed(lines[-12:]):
            if CODEX_LIMIT.search(line):
                return line
        return None

    def screen_login(self, screen: str) -> bool:
        return any(m in flat(screen_tail(screen, 12)) for m in CODEX_LOGIN)

    def auto_on(self, screen: str) -> bool | None:
        return None


KINDS = [Claude(), Codex()]


# --- basic support: any other agent CLI of the registry ---

def grok_usage(entry: dict, now: float) -> dict | None:
    # Herdr measures only the default CLI and stores no account id.
    home = HOME / ".grok"
    if (entry.get("run") != ["grok"] or entry.get("env") or os.getenv("XAI_API_KEY")
            or os.getenv("GROK_API_KEY") or Path(os.getenv("GROK_HOME") or home) != home):
        return None
    directory = Path(os.getenv("HERDR_APP_HOME") or herdr.PROGRAMS_FILE.parent)
    try:
        path = directory / "grok-quota.json"
        if path.is_symlink() or not path.is_file():
            return None
        with path.open("rb") as stream:
            raw = stream.read(4097)
        if len(raw) > 4096:
            return None
        report = json.loads(raw)
        sample = report["sample"]
        pct, at, reset, checked = sample["pct"], sample["at"], sample["reset"], report["checked"]
        if report.get("error") or any(type(v) is not int for v in (pct, at, reset, checked)):
            return None
        if not (0 <= pct <= 100 and now * 1000 - 6 * 3600000 <= at <= checked <= now * 1000 < reset <= at + 604860000):
            return None
        if (home / "auth.json").stat().st_mtime_ns // 1000000 > at:
            return None
        return {"at": at / 1000, "seven_day": {"used": pct, "resets": reset / 1000}, "five_hour": None}
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return None


class Basic(Kind):
    """An agent chain only starts and gives the first message: no remainder, login, trust, session or transcript."""
    name = "basic"
    label = "базовая поддержка"
    checks_login = False

    def config_dir(self, entry: dict) -> Path | None:
        return None

    def mode_args(self) -> list[str]:
        return []

    def role_args(self, cfg: dict, entry: dict) -> list[str]:
        return []

    def session_args(self, session_id: str | None, name: str) -> list[str]:
        return []

    def new_session_id(self) -> None:
        return None

    def trusted(self, entry: dict, folder: str) -> bool:
        return True

    def login(self, entry: dict, now: float) -> tuple[str | None, str | None]:
        return None, None

    def is_self(self, entry: dict) -> bool:
        return False

    def session_of(self, term: dict) -> None:
        return None

    def transcript_path(self, entry: dict | None, session_id: str | None, term: dict) -> None:
        return None

    def facts(self, path: Path) -> Facts:
        return Facts()

    def start_block(self, screen: str) -> None:
        return None

    def screen_limit(self, screen: str) -> None:
        return None

    def screen_login(self, screen: str) -> bool:
        return False

    def auto_on(self, screen: str) -> None:
        return None


BASIC = Basic()


def kind_of(key: str, entry: dict) -> Kind | None:
    """A full kind of KINDS or None; basic support is not a kind a pool takes, see basic_of."""
    for kind in KINDS:
        if kind.claims(key, entry):
            return kind
    return None


def basic_of(key: str, entry: dict | None) -> bool:
    """A registry program chain can start but knows nothing about."""
    return bool(entry and entry.get("run")) and kind_of(key, entry) is None


def kind_or_basic(key: str, entry: dict) -> Kind | None:
    return kind_of(key, entry) or (BASIC if basic_of(key, entry) else None)


def kind_named(name: str | None) -> Kind | None:
    return next((k for k in [*KINDS, BASIC] if k.name == name), None)


def basic_program_of_terminal(term: dict, programs: dict) -> str | None:
    """Which basic program of the registry a terminal runs: its label first (a Node CLI shows as node), then argv[0],
    then the app of its status report."""
    labels = term.get("labels") or {}
    argv = (term.get("foreground") or {}).get("argv") or []
    app = (term.get("status") or {}).get("app") if isinstance(term.get("status"), dict) else None
    name_on_screen = os.path.basename(argv[0]) if argv else None
    if name_on_screen == "agent" and herdr.grok_alias(shutil.which(argv[0])):
        # An unqualified argv from another terminal does not tell which executable its shell found.
        name_on_screen = "grok" if os.path.isabs(argv[0]) else None
    for name in (labels.get("chain.program"), name_on_screen, app):
        if not name:
            continue
        for key, entry in programs.items():
            if basic_of(key, entry) and name in (key, os.path.basename(entry["run"][0])):
                return key
    return None


def basic_alive(term: dict, program: str, entry: dict) -> bool:
    """Whether the agent's own command runs in the terminal now, not the login shell or something after it.

    A label only names the program. A script shows as its interpreter, so the command may be the second word."""
    argv = (term.get("foreground") or {}).get("argv") or []
    command = os.path.basename(entry["run"][0])
    first = os.path.basename(argv[0]).lstrip("-") if argv else ""
    if first == "env" and command != "env":
        return False
    if first == command:
        return True
    if (first in SHELLS or INTERPRETER.match(first)) and command in [os.path.basename(a) for a in argv[1:3]]:
        return True
    if first in SHELLS:
        return False
    app = (term.get("status") or {}).get("app") if isinstance(term.get("status"), dict) else None
    return bool(app) and app in (program, command)


def kind_of_terminal(term: dict) -> Kind | None:
    """By what runs in the terminal now: its foreground program or the agent's status report."""
    argv = (term.get("foreground") or {}).get("argv") or []
    app = (term.get("status") or {}).get("app") if isinstance(term.get("status"), dict) else None
    for name in [os.path.basename(argv[0]) if argv else "", app or ""]:
        for kind in KINDS:
            if name == kind.name or name.startswith(kind.name + "-"):
                return kind
    return None
