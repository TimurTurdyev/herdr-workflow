"""Coordinator handoff: the note, the old transcript's tail and the memory copy."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
from pathlib import Path

NOTE_DIR = ".herdr-workflow/handoff"
TAIL_BYTES = 4 * 1024 * 1024
SAID_BYTES = 64 * 1024 * 1024
TAIL_MESSAGES = 30
MESSAGE_CHARS = 1500
INDEX = "MEMORY.md"
# Claude reads about this much of the memory index into a session; lines past it are not seen.
INDEX_LINES = 200
INDEX_BYTES = 24 * 1024
TODO = "<заполни>"

HEAD = """# Передача координатора {when}
Старый координатор: терминал {old}, {program} ({kind}), сессия {session}
Транскрипт старого: {transcript}
Папка: {folder}
Память старого: {memory}

## В работе
{agents}

## Кто в каком аккаунте
{accounts}
"""
ASKED = """
## Ждет решения пользователя
{decisions}

## Обещано пользователю
{promises}

## Последнее, что сделано
{last}

## Дальше
{next}
"""
SAID = """
## Последнее сообщение координатора
Записку собрала передача без старого координатора: что ждет решения пользователя, что ему обещано
и что дальше, ищи в этом сообщении и в хвосте разговора ниже.

{said}
"""
# What the agent's program puts into the conversation by itself, not what the user or the agent said.
NOISE = re.compile(r"<(system-reminder|task-notification|local-command-caveat|local-command-stdout|local-command-stderr"
                   r"|bash-stdout|bash-stderr)>.*?(?:</\1>|\Z)", re.S)
COMPACTED = "This session is being continued from a previous conversation"


def project_key(folder: str) -> str:
    """Claude's folder for a project's transcripts and memory."""
    return re.sub(r"[^A-Za-z0-9]", "-", folder)


def notes_dir(project: Path) -> Path:
    # Without a workspace the note stays out of the clone.
    if (project / ".herdr-workflow").is_dir():
        return project / NOTE_DIR
    return Path.home() / ".local/state/chain/handoff" / project_key(str(project))


def note_path(project: Path, now: float) -> Path:
    base = notes_dir(project) / time.strftime("%Y-%m-%d-%H%M%S", time.localtime(now))
    path, n = base.with_suffix(".md"), 2
    while path.exists():
        path, n = base.with_name(f"{base.name}-{n}.md"), n + 1
    return path


def last_note(project: Path, before: Path | None = None) -> Path | None:
    notes = sorted(p for p in (notes_dir(project)).glob("*.md") if p != before) if project else []
    return notes[-1] if notes else None


def write_note(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}")
    tmp.write_text(text)
    os.replace(tmp, path)
    return path


def draft(old: dict, agents: list[str], accounts: list[str], said: str | None = None, **filled) -> str:
    """The note; with what the old one said last it stands in for the sections only the old one could fill."""
    head = HEAD.format(when=time.strftime("%d.%m.%Y %H:%M"), agents="\n".join(agents) or "агентов нет",
                       accounts="\n".join(accounts) or "данных нет", **old)
    if said is not None:
        return head + SAID.format(said=said)
    return head + ASKED.format(**{"decisions": TODO, "promises": TODO, "last": TODO, "next": TODO, **filled})


def read_tail_lines(path: Path, size: int) -> list[str]:
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        end = f.tell()
        f.seek(max(0, end - size))
        data = f.read()
    lines = data.decode("utf-8", "replace").splitlines()
    return lines[1:] if end > size else lines


def transcript_cwd(path: Path | None) -> str | None:
    """The folder the session was started in: Claude keeps its transcript under that folder's key
    (a cd later changes cwd in its entries), Codex writes it first in session_meta."""
    if not path or not path.is_file():
        return None
    with open(path, "rb") as f:
        head = f.read(256 * 1024).decode("utf-8", "replace")
    lines = head.splitlines() + list(reversed(read_tail_lines(path, 256 * 1024)))
    found = [json.loads(f'"{m.group(1)}"') for ln in lines
             for m in re.finditer(r'"cwd":\s*"((?:[^"\\]|\\.)*)"', ln)]
    return next((c for c in found if project_key(c) == path.parent.name), found[0] if found else None)


def _texts(content) -> list[str]:
    if isinstance(content, str):
        return [content]
    return [c.get("text") or "" for c in content or [] if isinstance(c, dict)
            and c.get("type") in ("text", "input_text", "output_text")]


def clean(text: str) -> str:
    """A message as the person wrote it: without the program's insertions; a slash command as typed."""
    text = NOISE.sub("", text).strip()
    if text.startswith(COMPACTED):
        return ""
    name = re.search(r"<command-name>(.*?)</command-name>", text, re.S)
    if name:
        args = re.search(r"<command-args>(.*?)</command-args>", text, re.S)
        return f"{name.group(1).strip()} {args.group(1).strip() if args else ''}".strip()
    return re.sub(r"<bash-input>(.*?)</bash-input>", r"! \1", text, flags=re.S).strip()


def transcript_messages(path: Path | None, size: int = TAIL_BYTES) -> list[tuple[str, str]]:
    """The user's and the agent's messages, without tools and insertions: [(who, text)]. Big files are read from the end."""
    if not path or not path.is_file():
        return []
    found, last_id = [], None
    for line in read_tail_lines(path, size):
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if not isinstance(e, dict) or e.get("isMeta") or e.get("isSidechain") or e.get("isCompactSummary") \
                or e.get("isApiErrorMessage"):
            continue
        if e.get("type") in ("user", "assistant"):
            who, content = e["type"], (e.get("message") or {}).get("content")
        elif e.get("type") == "response_item" and (e.get("payload") or {}).get("type") == "message":
            who, content = e["payload"].get("role"), e["payload"].get("content")
        else:
            continue
        if who not in ("user", "assistant"):
            continue
        text = clean("\n".join(t for t in _texts(content) if t.strip()))
        if not text or text.startswith(("<environment_context>", "<user_instructions>", "<permissions")):
            continue
        # Each block of one answer is its own entry under the same message id.
        msg_id = (e.get("message") or {}).get("id") if who == "assistant" else None
        if msg_id and msg_id == last_id and found and found[-1][0] == "assistant":
            found[-1] = (who, found[-1][1] + "\n\n" + text)
        else:
            found.append((who, text))
        last_id = msg_id
    return found


def transcript_tail(path: Path | None, count: int = TAIL_MESSAGES, size: int = TAIL_BYTES) -> list[tuple[str, str]]:
    return [(w, t if len(t) <= MESSAGE_CHARS else t[:MESSAGE_CHARS] + " [...]")
            for w, t in transcript_messages(path, size)[-count:]]


def quote(text: str) -> str:
    # Headings inside a message must not start sections of the note.
    return re.sub(r"(?m)^(#+\s)", r"\\\1", text)


def tail_section(path: Path | None, msgs: list[tuple[str, str]] | None = None) -> str:
    msgs = transcript_tail(path) if msgs is None else msgs
    if not msgs:
        return "транскрипт старого не прочитан"
    names = {"user": "Пользователь", "assistant": "Координатор"}
    return "\n\n".join(f"**{names[w]}:** {quote(t)}" for w, t in msgs)


def said_and_tail(path: Path | None, size: int = TAIL_BYTES) -> tuple[str | None, str]:
    """The old one's last message whole, and the conversation around it with that message left out."""
    msgs = transcript_messages(path, size)
    # Tool output after the last answer can outgrow the tail: look further back for the answer.
    while path and path.is_file() and size < min(path.stat().st_size, SAID_BYTES) \
            and not any(w == "assistant" for w, _ in msgs):
        size *= 4
        msgs = transcript_messages(path, size)
    at = next((i for i in range(len(msgs) - 1, -1, -1) if msgs[i][0] == "assistant"), None)
    said = None
    if at is not None:
        said = quote(msgs[at][1])
        msgs[at] = ("assistant", "(последнее сообщение, выше целиком)")
    tail = [(w, t if len(t) <= MESSAGE_CHARS else t[:MESSAGE_CHARS] + " [...]") for w, t in msgs[-TAIL_MESSAGES:]]
    return said, tail_section(path, tail)


def links(line: str) -> set[str]:
    return {m.split("#")[0] for m in re.findall(r"\]\(([^)\s]+)\)", line)}


def copy_memory(src: Path, dst: Path) -> dict:
    """Copies the files the successor lacks; never overwrites. Index lines for the added files go to the end of its index."""
    res = {"from": str(src), "to": str(dst), "added": [], "same": [], "conflicts": [], "index_added": 0,
           "warnings": [], "made_dirs": [], "index_size": None, "index_made": False, "sha": {}, "index_text": ""}
    try:
        return _copy_memory(src, dst, res)
    except BaseException:
        undo_memory(res)
        raise


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _copy_memory(src: Path, dst: Path, res: dict) -> dict:
    if not src.is_dir():
        res["warnings"].append(f"у старого нет папки памяти {src}")
        return res
    if not dst.exists():
        made = dst
        while not made.parent.exists():
            made = made.parent
        res["made_dirs"].append(str(made))
    for f in sorted(p for p in src.rglob("*") if p.is_file()):
        rel = f.relative_to(src).as_posix()
        if rel == INDEX:
            continue
        target = dst / rel
        if target.exists():
            res["same" if target.is_file() and target.read_bytes() == f.read_bytes() else "conflicts"].append(rel)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, target)
        res["added"].append(rel)
        res["sha"][rel] = _sha(target)
    index_src, index_dst = src / INDEX, dst / INDEX
    if res["added"] and index_src.is_file():
        added = set(res["added"])
        have = index_dst.read_text() if index_dst.is_file() else ""
        lines = [ln for ln in index_src.read_text().splitlines()
                 if links(ln) & added and ln.strip() not in {h.strip() for h in have.splitlines()}]
        if lines:
            res["index_made"] = not index_dst.exists()
            res["index_size"] = None if res["index_made"] else index_dst.stat().st_size
            sep = "" if not have or have.endswith("\n") else "\n"
            res["index_text"] = sep + "\n".join(lines) + "\n"
            with open(index_dst, "a") as out:
                out.write(res["index_text"])
            res["index_added"] = len(lines)
    if index_dst.is_file():
        text = index_dst.read_text()
        if len(text.splitlines()) > INDEX_LINES or len(text.encode()) > INDEX_BYTES:
            res["warnings"].append(f"индекс памяти преемника {len(text.splitlines())} строк, "
                                   f"{len(text.encode()) // 1024} КБ: добавленное в конец он может не увидеть, "
                                   "файлы названы в записке")
    return res


def undo_memory(res: dict) -> list[str]:
    """Takes back a copy made for a successor that did not start: only what that copy wrote and nobody changed since."""
    dst, kept = Path(res["to"]), []
    for rel in res["added"]:
        f = dst / rel
        if f.is_file() and _sha(f) != res["sha"].get(rel):
            kept.append(rel)
        else:
            f.unlink(missing_ok=True)
    index = dst / INDEX
    wrote = res["index_text"].encode()
    if wrote and index.is_file():
        data = index.read_bytes()
        if res["index_made"] and data == wrote:
            index.unlink()
        elif not res["index_made"] and data[res["index_size"]:] == wrote:
            with open(index, "r+b") as f:
                f.truncate(res["index_size"])
        else:
            kept.append(INDEX)
    for made in res["made_dirs"]:
        for d in sorted((p for p in Path(made).rglob("*") if p.is_dir()), key=lambda p: -len(p.parts)):
            if not any(d.iterdir()):
                d.rmdir()
        if Path(made).is_dir() and not any(Path(made).iterdir()):
            Path(made).rmdir()
    return [f"память преемника правили после копии, не откатил: {', '.join(kept)}"] if kept else []


def strip_memory(text: str) -> str:
    return re.sub(r"\n## Память\n.*?(?=\n## |\Z)", "", text, flags=re.S)


def memory_section(res: dict | None, source: Path | None = None) -> str:
    if not res:
        if source and source.is_dir():
            return ("\n## Память\nПамять старого не скопирована в профиль преемника. "
                    f"До первого ответа пользователю прочитай {source.resolve() / INDEX} "
                    "и заметки, на которые он ссылается.\n")
        return ""
    added = f": {', '.join(res['added'])}" if res["added"] else ""
    lines = [f"\n## Память\nСкопировано из {res['from']} в {res['to']}: уже было {len(res['same'])}, "
             f"добавлено {len(res['added'])}{added}."]
    if res["conflicts"]:
        lines.append("С тем же именем, но другим текстом (не тронуто, старое читай в папке старого): "
                     + ", ".join(res["conflicts"]))
    lines += res["warnings"]
    return "\n".join(lines) + "\n"
