"""What a chain agent is doing now: one event from its hc status, screen and transcript."""
from __future__ import annotations

import os
import time

import herdr
import kinds
import state

WORKING = "работает"
STARTUP_S = 60
STUCK_S = 20 * 60
SILENT_S = 10 * 60
# Events after which the program is marked out of work.
OUT_EVENTS = ("лимит", "разлогинен", "заблокирован")


def describe(api: dict) -> str:
    resets = api.get("resets")
    when = f", сброс {time.strftime('%d.%m %H:%M', time.localtime(resets))}" if resets else ""
    return f"{api.get('limit')}{when}: {api.get('text')}"


def last_line(text: str) -> str:
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    return lines[-1][:200] if lines else ""


def decide(s: dict) -> tuple[str, str]:
    """(event, detail) for one look at an agent; the event is one of the chain events or WORKING."""
    if s.get("gone"):
        return "пропал", s["gone"]
    if s.get("hc_error"):
        return "ошибка", f"hc не ответил ({s['hc_error']}): агент, может быть, жив - проверь позже, заново не запускай"
    status = herdr.status_of(s.get("status"))
    st, kind, msg = status.get("state"), status.get("kind"), status.get("msg") or ""
    tasks_only = st == "working" and bool(kinds.STILL_RUNNING.match(msg))
    working = st == "working" and not tasks_only
    api = s.get("api")
    turn, base = s.get("turn") or 0, s.get("base_turn")
    by_screen = " (по экрану: транскрипта нет)" if s.get("no_transcript") else ""

    if not working and api and api["event"] in OUT_EVENTS:
        return api["event"], describe(api)
    if st == "blocked":
        if kind == "auth":
            return "разлогинен", msg or "экран входа"
        return "спросил", f"{kind or 'диалог'}: {msg}".strip().rstrip(":")
    block = s.get("screen_block")
    if not working and block:
        return ("разлогинен" if block[0] == "вход" else "спросил"), block[1]
    if st == "error":
        return "ошибка", msg or (describe(api) if api else "статус error")
    if not working and not tasks_only and api:
        return "ошибка", describe(api)
    # Claude keeps reporting working while its background tasks run after the turn; the turn is over all the same.
    if st in ("idle", "done") or tasks_only:
        tasks = f", идут фоновые задачи ({msg})" if tasks_only else ""
        if s.get("screen_blocked"):
            return "заблокирован", f"с экрана: {s['screen_blocked']}"
        if s.get("screen_limit"):
            return "лимит", f"с экрана: {s['screen_limit']}"
        if s.get("screen_login"):
            return "разлогинен", "с экрана: просит войти"
        if (s.get("last_text") or "").rstrip().endswith("?"):
            return "спросил", f"вопрос в последнем ответе: {last_line(s['last_text'])}{tasks}"
        if turn == 0 and s.get("age", STARTUP_S) < STARTUP_S:
            return WORKING, "запускается"
        if base is not None and turn <= base and not tasks_only:
            return "ход закончен", f"новых ходов нет (ход {turn}){by_screen}"
        return "ход закончен", (f"ход {base} -> {turn}" if base is not None and turn > base else f"ход {turn}") \
            + tasks + by_screen
    if working and base is not None and turn > base:
        return "ход закончен", f"ход {base} -> {turn}, следующий уже идет"
    quiet = s.get("quiet")
    if working and not s.get("pending_tool") and quiet is not None and quiet >= s.get("stuck", STUCK_S):
        return "застрял", f"working, а транскрипт не растет {int(quiet // 60)} мин"
    silent = s.get("silent")
    if not st and silent is not None and silent >= s.get("stuck", SILENT_S):
        return "молчит", f"экран не менялся {int(silent // 60)} мин, а статуса агент не сообщает"
    if not st:
        return WORKING, "статуса нет: агент его не сообщает" + by_screen + (
            f", экран не менялся {int(silent // 60)} мин" if silent and silent >= 60 else "")
    return WORKING, "работает"


def program_of(term: dict, kind: kinds.Kind, programs: dict, transcript) -> str | None:
    """The program from the launch label, else the one whose config folder the agent runs with or writes to."""
    label = (term.get("labels") or {}).get("chain.program")
    if label:
        return label
    home = kind.home_of(term)
    for key, entry in programs.items():
        if not entry.get("run") or kinds.kind_of(key, entry) is not kind:
            continue
        mine = os.path.realpath(str(kind.config_dir(entry)))
        if home and os.path.realpath(str(home)) == mine:
            return key
        if not home and transcript and os.path.realpath(str(transcript)).startswith(mine + os.sep):
            return key
    return None


def gather(terminal: str, programs: dict, base_turn: int | None = None, stuck_s: float | None = None
           ) -> tuple[dict, dict]:
    """(what decide needs, what to show) for one terminal, read once.

    stuck_s: None - the default of the kind (20 minutes of a still transcript, 10 of a still screen)."""
    now = time.time()
    term, err = herdr.hc_get(terminal)
    if term is None:
        return ({"gone": "терминала нет"} if err == "not_found" else {"hc_error": err}), {"terminal": terminal}
    info = {"terminal": term.get("address") or terminal, "name": term.get("name"), "turn": term.get("turn")}
    if term.get("state") == "finished":
        return {"gone": f"терминал завершился (код {term.get('exit_code')})"}, info
    age = now - (term.get("created_ms") or now * 1000) / 1000
    kind = kinds.kind_of_terminal(term)
    basic = None if kind else kinds.basic_program_of_terminal(term, programs)
    fg = (term.get("foreground") or {}).get("argv") or ["?"]
    if basic and kinds.basic_alive(term, basic, programs[basic]):
        return gather_basic(term, basic, programs[basic], info, base_turn, stuck_s or SILENT_S, age, now)
    if not kind:
        if age < 30:
            return {"status": {"state": "working"}, "turn": 0, "age": age, "stuck": stuck_s or STUCK_S}, info
        what = f"агента {basic}" if basic else "агента"
        return {"gone": f"в терминале нет {what}, там {os.path.basename(fg[0])}"}, info
    stuck_s = stuck_s or STUCK_S
    labels = term.get("labels") or {}
    label_program = labels.get("chain.program")
    entry = programs.get(label_program) if label_program else None
    session = labels.get("chain.session") or kind.session_of(term)
    path = kind.transcript_path(entry, session, term)
    program = program_of(term, kind, programs, path)
    entry = entry or programs.get(program or "")
    facts = kind.facts(path) if path else None
    status = herdr.status_of(term.get("status"))
    s = {"status": status, "turn": term.get("turn") or 0, "base_turn": base_turn, "age": age, "stuck": stuck_s,
         "api": facts.api if facts else None, "last_text": facts.last_text if facts else "",
         "pending_tool": bool(facts.pending) if facts else False,
         "quiet": (now - facts.mtime) if facts and facts.mtime else None, "no_transcript": path is None}
    screen = ""
    if status.get("state") != "working":
        screen = herdr.hc_read(terminal)
        # Startup dialogs only before the first turn; limit and login from the screen only without a transcript.
        if not s["turn"] or not status.get("state"):
            s["screen_block"] = kind.start_block(screen)
        if path is None:
            s.update(screen_limit=kind.screen_limit(screen), screen_login=kind.screen_login(screen),
                     screen_blocked=kind.screen_blocked(screen))
    info.update(program=program, kind=kind.name, session=session, transcript=str(path) if path else None,
                screen=kinds.screen_tail(screen) if screen else "", entry=entry,
                parent=term.get("parent"), labels=labels)
    return s, info


def gather_basic(term: dict, program: str, entry: dict, info: dict, base_turn: int | None, stuck_s: float,
                 age: float, now: float) -> tuple[dict, dict]:
    """An agent of basic support: its hc status if it reports one, else how long its screen has stayed the same."""
    labels = term.get("labels") or {}
    status = herdr.status_of(term.get("status"))
    s = {"status": status, "turn": term.get("turn") or 0, "base_turn": base_turn, "age": age, "stuck": stuck_s}
    screen, err = herdr.hc_read_checked(info["terminal"])
    # With a status the screen is only for show; without one it is all there is.
    if err and not status.get("state"):
        s["hc_error"] = f"hc read: {err}"
    elif not status.get("state"):
        s["silent"] = state.quiet_for(info["terminal"], screen, now)
    info.update(program=program, kind=kinds.BASIC.name, session=labels.get("chain.session"), transcript=None,
                screen=kinds.screen_tail(screen) if screen else "", entry=entry, parent=term.get("parent"),
                labels=labels)
    return s, info


def record(event: str, s: dict, info: dict) -> str | None:
    """On лимит, разлогинен or заблокирован the program goes to the exhausted list; returns what was written.

    A block is lifted only by chain clear: no other event replaces it."""
    program, entry = info.get("program"), info.get("entry")
    if event not in OUT_EVENTS or not program:
        return None
    api = s.get("api") or {}
    # The same old error read again must not renew a mark that has already run out.
    source = f"{info.get('session') or info.get('terminal')}:{api.get('at') or 'экран, ход ' + str(s.get('turn'))}"
    try:
        old = state.load().get(program) or {}
        if old.get("source") == source or (old.get("limit") == state.BLOCKED and event != "заблокирован"):
            return None
        if event == "заблокирован" and state.cleared_blocks().get(program) == source:
            return None
        kind = kinds.kind_named(info.get("kind"))
        if event == "заблокирован":
            mark = state.mark(program, info.get("kind"), state.BLOCKED, None,
                              api.get("text") or s.get("screen_blocked") or "", source=source)
        elif event == "лимит":
            limit = api.get("limit") if api.get("event") == "лимит" else "лимит"
            mark = state.mark(program, info.get("kind"), limit or "лимит", api.get("resets"), api.get("text") or "",
                              source=source)
        else:
            expires = kind.login(entry, time.time())[1] if kind and entry else None
            mark = state.mark(program, info.get("kind"), state.LOGIN, None, api.get("text") or "", expires,
                              source=source)
    except OSError as e:
        return f"не записал отметку {program}: {e}"
    if mark["limit"] == state.BLOCKED:
        return f"{program} отмечен заблокированным: держит, пока не снимешь chain clear {program}"
    return f"{program} отмечен исчерпанным: {mark['limit']}"
