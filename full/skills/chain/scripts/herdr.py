"""Herdr and hc: terminals, spaces and the program registry."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

HOME = Path.home()
PROGRAMS_FILE = HOME / ".config/herdr-app/programs.json"
APP_PATHS = [HOME / "Applications/Herdr.app/Contents/MacOS/Herdr", Path("/Applications/Herdr.app/Contents/MacOS/Herdr")]
# The two agents chain knows, for when Herdr's own table can't be read.
FALLBACK_PROGRAMS = {
    "claude": {"name": "Claude Code", "run": ["claude"], "match": ["claude-code"]},
    "codex": {"name": "Codex", "run": ["codex", "--no-daemon"]},
}


def run(argv: list[str], timeout: float = 30) -> tuple[int, str, str]:
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, "", str(e)
    return r.returncode, r.stdout, r.stderr


def hc_json(*args: str, timeout: float = 30) -> tuple[dict | list | None, str]:
    """(data, "") or (None, error kind or message); hc prints errors as {error: {kind, message}} on stderr."""
    args = list(args)
    # Everything after "--" belongs to the program hc starts.
    at = args.index("--") if "--" in args else len(args)
    rc, out, err = run(["hc", *args[:at], "--json", *args[at:]], timeout)
    for text in (out, err):
        try:
            data = json.loads(text)
        except ValueError:
            continue
        if isinstance(data, dict) and "error" in data:
            e = data["error"] or {}
            return None, e.get("kind") or e.get("message") or "error"
        if rc == 0:
            return data, ""
    return None, (err or out or f"hc {args[0]} failed").strip()[:300]


def hc_get(terminal: str) -> tuple[dict | None, str]:
    return hc_json("get", terminal)


def hc_read(terminal: str, lines: int = 0) -> str:
    return hc_read_checked(terminal, lines)[0]


def hc_read_checked(terminal: str, lines: int = 0) -> tuple[str, str]:
    """(screen, "") or ("", the error): an empty screen and a failed read are not the same thing."""
    rc, out, err = run(["hc", "read", terminal, "--lines", str(lines)])
    return (out, "") if rc == 0 else ("", (err or out or "hc read failed").strip()[:300])


def hc_ls(all_: bool = False) -> list[dict]:
    data, _ = hc_json("ls", *(["--all"] if all_ else []))
    if isinstance(data, dict):
        data = data.get("terminals")
    return data if isinstance(data, list) else []


def status_of(value) -> dict:
    """hc ls gives the status as a string, hc get as {app, state, kind, msg}."""
    if isinstance(value, dict):
        return value
    return {"state": value} if isinstance(value, str) and value else {}


def me() -> str | None:
    return os.environ.get("HC_TERMINAL_ID") or None


# --- program registry: Herdr's built-in table plus programs.json, field by field ---

def extend_cli_path() -> None:
    dirs = [*os.get_exec_path(), str(HOME / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    os.environ["PATH"] = os.pathsep.join(dict.fromkeys(dirs))


def grok_alias(path: str | None) -> bool:
    try:
        return bool(path) and (HOME / ".grok/bin/grok").samefile(path)
    except OSError:
        return False


def executable(program: str, entry: dict) -> str | None:
    command = entry["run"][0]
    found = shutil.which(command)
    if not found and command in ("grok", "opencode"):
        found = shutil.which(str(HOME / f".{command}/bin" / command))
    if program == "cursor" and os.path.basename(command) == "agent" and grok_alias(found):
        # Both CLIs install "agent". Skip only a proven alias of Grok.
        if not os.path.dirname(command):
            for directory in os.get_exec_path():
                other = shutil.which(command, path=directory)
                if other and not grok_alias(other):
                    return other
        return None
    return found


def app_binary() -> Path | None:
    exe = shutil.which("herdr-app")
    if exe:
        return Path(os.path.realpath(exe))
    return next((p for p in APP_PATHS if p.is_file()), None)


def builtin_programs(binary: Path | None = None) -> tuple[dict, str]:
    """Herdr's defaults/programs.json, read from the app binary where it is embedded as text."""
    binary = binary or app_binary()
    if not binary:
        return dict(FALLBACK_PROGRAMS), "не нашел Herdr: встроенная таблица программ - запасная (claude, codex)"
    try:
        data = binary.read_bytes()
    except OSError as e:
        return dict(FALLBACK_PROGRAMS), f"не прочел {binary}: {e}"
    at = data.find(b'"programs": {')
    while at >= 0:
        start = data.rfind(b"{", 0, data.rfind(b'"shells"', 0, at))
        if start >= 0:
            try:
                table, _ = json.JSONDecoder().raw_decode(data[start:start + 512 * 1024].decode("utf-8", "replace"))
                if isinstance(table.get("programs"), dict):
                    return table["programs"], ""
            except ValueError:
                pass
        at = data.find(b'"programs": {', at + 1)
    return dict(FALLBACK_PROGRAMS), f"в {binary} нет таблицы программ: она запасная (claude, codex)"


def user_programs(path: Path = PROGRAMS_FILE) -> tuple[dict, str]:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}, ""
    except (OSError, ValueError) as e:
        return {}, f"{path}: {e}"
    programs = data.get("programs") if isinstance(data, dict) else None
    return (programs if isinstance(programs, dict) else {}), ""


def merge_programs(builtin: dict, user: dict) -> dict:
    """programs.json first in its order, then the rest of the built-in table; entries merge field by field."""
    merged = {}
    for key, entry in user.items():
        if isinstance(entry, dict):
            merged[key] = {**(builtin.get(key) or {}), **entry}
    for key, entry in builtin.items():
        if key not in merged and isinstance(entry, dict):
            merged[key] = dict(entry)
    return merged


def registry(binary: Path | None = None, programs_file: Path = PROGRAMS_FILE) -> tuple[dict, list[str]]:
    builtin, w1 = builtin_programs(binary)
    user, w2 = user_programs(programs_file)
    return merge_programs(builtin, user), [w for w in (w1, w2) if w]


# --- spaces ---

def spaces() -> list[dict]:
    rc, out, _ = run(["herdr-app", "ls"])
    try:
        return json.loads(out).get("spaces") or []
    except (ValueError, AttributeError):
        return []


def live_folder(terminal: str) -> str | None:
    term, _ = hc_get(terminal)
    if not term:
        return None
    return (term.get("foreground") or {}).get("cwd") or term.get("cwd")


def inside(path: str | None, root: str) -> bool:
    if not path:
        return False
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)


def project_space(folder: str, spaces_: list[dict], folder_of=live_folder, exact: bool = False) -> str | None:
    """The space whose terminals work in the project's folder: first by its first terminal, then by any.

    exact: only a space whose first terminal works right in the folder, not in a project below it."""
    best = None
    for space in spaces_:
        if space.get("machine"):
            continue
        terminals = [t.get("terminal") for tab in space.get("tabs") or [] for t in tab.get("terminals") or []]
        folders = [folder_of(t) for t in terminals if t]
        if exact:
            if folders and folders[0] and os.path.realpath(folders[0]) == os.path.realpath(folder):
                return space["id"]
            continue
        hits = [inside(f, folder) for f in folders]
        if hits and hits[0]:
            return space["id"]
        if best is None and any(hits):
            best = space["id"]
    return best


def space_of_terminal(terminal: str, spaces_: list[dict], depth: int = 8) -> str | None:
    term, _ = hc_get(terminal)
    space = ((term or {}).get("labels") or {}).get("herdr.space")
    if space:
        return space
    for s in spaces_:
        for tab in s.get("tabs") or []:
            for t in tab.get("terminals") or []:
                if t.get("terminal") == terminal or terminal in (t.get("sub_agents") or []):
                    return s["id"]
    parent = (term or {}).get("parent")
    if parent and parent != terminal and depth > 0:
        return space_of_terminal(parent, spaces_, depth - 1)
    return None
