"""A new coordinator of a project by chain's own choice for the role: its pool, threshold, trust and login.

prepare.py list <chain command> <folder>             -> the accounts to choose from, in chain's order
prepare.py start <chain command> <folder> <program>  -> command, folder, name, labels and first message
prepare.py wait <chain command> <terminal> <program> -> chain's check of the start: works, or what stops it
Errors: {"error": ...} with exit 2. The menu adds the space and tab labels and starts it with hc run."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import re
import sys
from pathlib import Path

# chain's folder is shared: no bytecode of ours beside it.
sys.dont_write_bytecode = True

# The menu is not an agent: chain must not take the window's own account for a planner's and put it last.
for key in [k for k in os.environ if k in ("HC_TERMINAL_ID", "CLAUDECODE") or k.startswith("CODEX_")]:
    del os.environ[key]


def fail(text: str) -> None:
    print(json.dumps({"error": text}, ensure_ascii=False))
    sys.exit(2)


def load_chain(command: str):
    # A link to chain, as from a bin folder, imports the modules beside the file it points to.
    path = Path(command).resolve()
    sys.path.insert(0, str(path.parent))
    loader = importlib.machinery.SourceFileLoader("chain_cli", str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("chain_cli", loader))
    loader.exec_module(module)
    return module


def message(project: Path, note: Path | None) -> str:
    head = (f"По скиллу chain: ты координатор проекта {project} - ведешь пользователя и исполнителей "
            "как планировщик. Это свежий старт, а не передача.")
    if not note:
        return head + " Прими роль и жди задачу от пользователя."
    return (head + f" Последняя записка прошлого координатора - {note}: прочитай ее как справку о проекте."
            " Она ничего не поручает: исполнителей не принимай (chain adopt не нужен), вкладки не закрывай,"
            " прошлые задачи не продолжай без слова пользователя. Прими роль и жди задачу.")


def main() -> None:
    if len(sys.argv) < 4 or sys.argv[1] not in ("list", "start", "wait") or len(sys.argv) not in {"list": (4,), "wait": (5,), "start": (5, 6)}[sys.argv[1]]:
        fail("prepare.py list <chain> <папка> | start <chain> <папка> <программа> | wait <chain> <терминал> <программа>")
    mode, command, folder = sys.argv[1:4]
    chain = load_chain(command)
    if mode == "wait":
        program = sys.argv[4]
        programs, _ = chain.herdr.registry()
        kind = chain.kinds.kind_of(program, programs.get(program) or {})
        if not kind:
            fail(f"{program} - не агент, которого chain умеет ждать")
        # As a handoff waits for the new coordinator.
        r = chain.wait_start(folder, kind, chain.HANDOFF_WAIT_S)
        print(json.dumps({"ok": r["ok"], "reason": r["reason"], "block": r.get("block"), "status": r.get("status")},
                         ensure_ascii=False))
        return
    project = chain.project_folder(folder)
    programs, warnings = chain.herdr.registry()
    program = sys.argv[4] if mode == "start" else None
    facts = {}
    if hasattr(chain, "decision"):
        cfg, chosen, _, w, rows, route = chain.decision(project, project, "coordinator", None, None, programs,
                                                        program, every_login=True, enforce=True, facts=facts)
        warnings += w
    else:
        cfg, w = chain.setups.resolve(str(project), "coordinator", programs)
        chosen, _, w2, rows = chain.pick(project, project, cfg, programs, None, dry=True, every_login=True)
        warnings += w + w2
        route = None
    if mode == "list":
        choices = chain.candidates(rows, chosen, cfg.get("prefer"))
        if route:
            for candidate in choices:
                if candidate["out"]:
                    continue
                _, _, _, _, _, named = chain.decision(project, project, "coordinator", None, None, programs,
                                                      candidate["program"], every_login=True, enforce=True, facts=facts)
                candidate["target"] = named["actual"]
                if not named["actual"]:
                    candidate["out"] = ", ".join(named["reasons"])
        print(json.dumps({"project": str(project), "chosen": chosen, "warnings": warnings, "team": route,
                          "candidates": choices}, ensure_ascii=False))
        return
    row = next((r for r in rows if r["program"] == program and r["kind"]), None)
    if not row:
        fail(f"{program} не в пуле координатора этого проекта")
    if row["out"] or (route and not chosen):
        fail(f"{program} не годен: " + (row["out"] or ", ".join(route["reasons"])))
    if len(sys.argv) == 6 and (not route or json.loads(sys.argv[5]) != route["actual"]):
        fail("подтвержденные профиль, модель или усилие изменились, откройте меню заново")
    entry = programs[program]
    kind = chain.kinds.kind_of(program, entry)
    if not kind:
        fail(f"{program} - агент базовой поддержки, координатором не бывает")
    name = chain.free_name(re.sub(r"[^a-z0-9_-]+", "-", project.name.lower()).strip("-")[:20] + "-coord")
    session = kind.new_session_id()
    note = chain.handoff.last_note(project)
    agent = [*entry["run"], *kind.mode_args(), *kind.role_args(dict(cfg.get(kind.name) or {}), entry),
             *kind.session_args(session, name), message(project, note)]
    labels = {"chain.role": "coordinator", "chain.program": program}
    for field in ("model", "effort"):
        if route and route["actual"].get(field):
            labels["chain." + field] = route["actual"][field]
    if session:
        labels["chain.session"] = session
    shell = chain.login_shell()
    print(json.dumps({"program": program, "kind": kind.name, "name": name, "cwd": str(project),
                      "note": str(note) if note else None, "labels": labels, "warnings": warnings,
                      "argv": [shell, "-lic", 'exec "$@"', shell, *agent]}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as e:
        fail(str(e))
