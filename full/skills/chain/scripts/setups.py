"""Setups: which programs take a role, in what order, with what model and settings; and the choice among them."""
from __future__ import annotations

import fnmatch
import json
import os
import re
import time
from pathlib import Path

import herdr
import kinds
import state

HOME = Path.home()
SHARED_FILE = HOME / ".config/chain/setups.json"
PROJECT_FILE = ".herdr-workflow/chain-setups.json"

EXEC_MESSAGE = ('Выполни по скиллу chain: exec {spec}. Планировщик - терминал {planner}: '
                'сдавай и спрашивай через hc send {planner} "<текст>".')
REVIEW_MESSAGE = ('Выполни по скиллу chain: review {spec}. Планировщик - терминал {planner}: '
                  'сдавай и спрашивай через hc send {planner} "<текст>".')
COORD_MESSAGE = ('Выполни по скиллу chain: coordinator {note}. Ты новый координатор вместо терминала {old}: '
                 'прочитай записку, прими исполнителей (chain adopt --from {old}) и продолжай.')
HANDOFF_NOTE = (' Это передача: прошлый исполнитель уперся в лимит или вход. Статус уже "в работе", '
                'продолжай с ветки и папки из раздела "Исполнение".')

EXECUTOR_ORDER = {
    "легкий": ["grok", "codex", "claude", "opencode"],
    "средний": ["codex", "claude"],
    "полный": ["codex", "claude"],
}

DEFAULTS = {
    "default": "main",
    "places": {},
    "setups": {
        "main": {"basic": True, "roles": {
            "executor": {"pool": ["*"], "message": EXEC_MESSAGE, "order_by_weight": EXECUTOR_ORDER},
            "reviewer": {"pool": ["*"], "message": REVIEW_MESSAGE},
            "coordinator": {"pool": ["*"], "message": COORD_MESSAGE},
        }},
    },
}
# Basic support takes only these roles: a coordinator needs the remainder and the conversation.
BASIC_ROLES = ("executor", "reviewer")
BASIC_NOTE = (" Ты агент базовой поддержки chain: скилл - {skill}{rules}. Других агентов не зови и codex exec "
              "не запускай: ревью закажет планировщик.")
BASIC_PANEL = ("Basic agents need explicit project approval. Chain cannot check their login, "
               "project trust, remaining quota or transcript. Check permissions before enabling them.")

AGENTS = {
    "opencode": {
        "message": "flag", "flag": "--prompt", "auto": [], "env": {},
        "session": None, "status": False, "allows_all": False, "launched": False,
        "verified": "Uses the provider permission settings.",
    },
}
GENERIC_AGENT = {"message": "paste", "auto": [], "env": {}, "session": None, "status": False, "allows_all": None,
                 "launched": False, "verified": None, "generic": True}
AGENT_FIELDS = {"message": str, "flag": str, "auto": list, "env": dict, "session": (str, type(None)),
                "status": bool, "allows_all": (bool, type(None)), "launched": bool, "verified": (str, type(None))}
# The panel's "кого брать": one account taken first by these roles in every project; the reviewer stays automatic.
PREFER_ROLES = ("executor", "coordinator")
WHOM = {"executor": "исполнителей", "coordinator": "координаторов", "reviewer": "ревьюеров"}
# When an account is near its end: used % of a window that starts a handoff; a reset closer than wait_min waits instead.
THRESHOLD = {"five_hour": 90, "seven_day": 95, "wait_min": 15}

STARTER = {"default": "main", "places": {}, "setups": {"main": {}}}


def deep_merge(base, over):
    if isinstance(base, dict) and isinstance(over, dict):
        out = dict(base)
        for k, v in over.items():
            out[k] = deep_merge(base.get(k), v) if k in base else v
        return out
    return over


def read_json(path: Path) -> tuple[dict, str]:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}, ""
    except (OSError, ValueError) as e:
        return {}, f"{path}: {e}"
    return (data, "") if isinstance(data, dict) else ({}, f"{path}: не объект JSON")


def setup_name(shared: dict, project: dict, folder: str) -> str:
    if project.get("setup"):
        return project["setup"]
    return place_name(shared, folder)


def place_name(shared: dict, folder: str) -> str:
    """The setup of the place by `places` alone: what the project file says does not count."""
    best, best_len = None, -1
    for place, name in (shared.get("places") or {}).items():
        root = os.path.realpath(str(kinds.expand(place)))
        if kinds.inside(folder, root) and len(root) > best_len:
            best, best_len = name, len(root)
    return best or shared.get("default") or "main"


def roles_for_weight(roles: dict, weight: str | None) -> dict:
    codex = (roles.get("executor") or {}).get("codex") or {}
    by_weight = codex.get("by_weight")
    selected = by_weight.get(weight) if isinstance(by_weight, dict) else None
    if not isinstance(selected, dict):
        return roles
    options = {k: selected[k] for k in ("model", "effort") if k in selected}
    return deep_merge(roles, {"executor": {"codex": options}})


def roles_of(shared: dict, name: str, warnings: list[str], weight: str | None) -> dict:
    chain, seen = [], set()
    while name and name not in seen:
        seen.add(name)
        setup = (shared.get("setups") or {}).get(name)
        if setup is None:
            warnings.append(f"сетапа {name} нет, беру main")
            setup = (shared.get("setups") or {}).get("main") or {}
        chain.append(setup)
        name = setup.get("extends")
    roles = {}
    for setup in reversed(chain):
        roles = deep_merge(roles, roles_for_weight(setup.get("roles") or {}, weight))
    return roles


def resolve(folder: str, role: str, programs: dict, shared_file: Path | None = None,
            *, weight: str | None = None, common_role: bool = False) -> tuple[dict, list[str]]:
    """The role for a project: built-in defaults < shared file < the project's file in its workspace.

    programs: the registry, to check the project's basic mark against."""
    warnings: list[str] = []
    shared_file = shared_file or SHARED_FILE
    shared_raw, w = read_json(shared_file)
    warnings += [w] if w else []
    project_file = Path(folder) / PROJECT_FILE
    project, w = read_json(project_file)
    warnings += [w] if w else []
    shared = deep_merge(DEFAULTS, shared_raw)
    name = setup_name(shared, project, folder)
    roles = deep_merge(roles_of(shared, name, warnings, weight), roles_for_weight(project.get("roles") or {}, weight))
    if role not in roles:
        warnings.append(f"роли {role} нет в сетапе {name}, беру executor")
    cfg = dict(roles.get(role) or roles.get("executor") or {})
    if role not in roles:
        cfg.pop("message", None)
    cfg.setdefault("message", {"reviewer": REVIEW_MESSAGE, "coordinator": COORD_MESSAGE}.get(role, EXEC_MESSAGE))
    cfg["threshold"] = {**THRESHOLD, **(cfg.get("threshold") or {})}
    cfg["default_pool"] = cfg.get("pool", ["*"])
    # The panel's marks: which accounts this project may take, for every role. [] - nobody.
    if "allow" in project:
        if isinstance(project["allow"], list):
            cfg["pool"] = cfg["allow"] = [str(p) for p in project["allow"]]
        else:
            warnings.append(f"{Path(folder) / PROJECT_FILE}: allow не список, не беру")
    prefer = shared_raw.get("prefer")
    if prefer is not None and not isinstance(prefer, dict):
        warnings.append(f"{shared_file}: prefer не объект, не беру")
    elif isinstance((prefer or {}).get(role), str):
        cfg["prefer"] = prefer[role]
    if common_role:
        common = roles_of(shared, place_name(shared, folder), warnings, weight).get(role, {})
        for key in ("claude", "codex", "order_by_weight", "prefer"):
            cfg.pop(key, None)
            if key in common:
                cfg[key] = common[key]
        if isinstance(prefer, dict) and isinstance(prefer.get(role), str):
            cfg["prefer"] = prefer[role]
    if role != "executor" and kinds.basic_of(cfg.get("prefer") or "", programs.get(cfg.get("prefer") or "")):
        warnings.append(f"prefer {role}: {cfg.pop('prefer')} - базовая поддержка, настройка такого не берет")
    cfg["setup"], cfg["role"] = name, role
    place = place_name(shared, folder)
    cfg["basic_setup"] = place
    cfg["basic_place"] = ((shared.get("setups") or {}).get(place) or {}).get("basic") is True
    cfg["basic_on"] = basic_mark(project, project_file, programs, warnings)
    cfg["agents"] = agent_descriptions(shared_raw.get("agents"), shared_file, warnings)
    cfg["sources"] = [str(p) for p in (shared_file, project_file) if p.is_file()]
    return cfg, warnings


def basic_mark(project: dict, path: Path, programs: dict, warnings: list[str]) -> list[str]:
    """The project's own list of basic agents it lets in; anything else in it is skipped with a warning."""
    if "basic" not in project:
        return []
    if not isinstance(project["basic"], list):
        warnings.append(f"{path}: basic не список, не беру")
        return []
    marked = []
    for p in project["basic"]:
        if not isinstance(p, str):
            warnings.append(f"{path}: в basic {p!r} не имя программы, пропускаю")
        elif not (programs.get(p) or {}).get("run"):
            warnings.append(f"{path}: в basic {p}, а в реестре Herdr нет такой программы с run, пропускаю")
        elif not kinds.basic_of(p, programs[p]):
            warnings.append(f"{path}: в basic {p}, а это полный вид, его включает allow: пропускаю")
        elif p not in marked:
            marked.append(p)
    return marked


def admit(program: str, cfg: dict, programs: dict) -> str | None:
    """Why this program may not take the role in this project, or None. The one gate of basic support for every
    path: run, take, limit, handoff, the panel, prefer. Full kinds pass: the pool and --program decide for them."""
    if not kinds.basic_of(program, programs.get(program)):
        return None
    if cfg.get("role") not in BASIC_ROLES:
        return f"{program}: базовая поддержка - только исполнитель и ревьюер, не {cfg.get('role')}"
    if not cfg.get("basic_place"):
        return f"{program}: базовая поддержка выключена в этом месте (сетап {cfg.get('basic_setup')})"
    if program not in cfg.get("basic_on", []):
        return (f"{program}: базовая поддержка, в этом проекте не включен - "
                f"chain basic <папка проекта> --set {program}=on или галочка в панели аккаунтов")
    return None


def admitted(cfg: dict, programs: dict) -> tuple[list[str], list[str]]:
    """The role's programs in the order of choice: full kinds by the pool, then the basic agents admit lets in.
    No pool pattern and no allow takes a basic agent: only the project's mark does."""
    keys, warnings = pool(cfg.get("pool", cfg["default_pool"]), programs)
    keys = [k for k in keys if not kinds.basic_of(k, programs[k])]
    return keys + [p for p in cfg.get("basic_on", []) if not admit(p, cfg, programs)], warnings


def agent_problem(desc) -> str | None:
    if not isinstance(desc, dict):
        return "не объект"
    for key, value in desc.items():
        if key not in AGENT_FIELDS:
            return f"неизвестное поле {key}"
        if not isinstance(value, AGENT_FIELDS[key]):
            return f"поле {key} не того типа"
    if desc.get("message") not in ("arg", "flag", "paste"):
        return "message - arg, flag или paste"
    if desc["message"] == "flag" and not desc.get("flag"):
        return "message flag без поля flag"
    if not all(isinstance(a, str) for a in desc.get("auto") or []):
        return "auto - список строк"
    if not all(isinstance(k, str) and isinstance(v, str) for k, v in (desc.get("env") or {}).items()):
        return "env - строки"
    return None


def agent_descriptions(raw, path: Path, warnings: list[str]) -> dict:
    """The built-in descriptions with the shared file's "agents" over them, field by field."""
    found = {k: dict(v) for k, v in AGENTS.items()}
    if raw is None:
        return found
    if not isinstance(raw, dict):
        warnings.append(f"{path}: agents не объект, не беру")
        return found
    for name, desc in raw.items():
        merged = {**(found.get(name) or GENERIC_AGENT), **desc} if isinstance(desc, dict) else desc
        why = agent_problem({k: v for k, v in merged.items() if k != "generic"} if isinstance(merged, dict) else merged)
        if why:
            warnings.append(f"{path}: описание агента {name}: {why}, не беру")
            continue
        found[name] = {**merged, "generic": False}
    return found


def description(program: str, entry: dict, cfg: dict) -> dict:
    """How to start a basic agent: by its registry name, then by its command; none - the generic way."""
    agents = cfg.get("agents") or AGENTS
    found = agents.get(program) or agents.get(os.path.basename(entry["run"][0]))
    return {**GENERIC_AGENT, **found, "generic": False} if found else dict(GENERIC_AGENT)


def basic_command(entry: dict, desc: dict, message: str, session: str | None) -> tuple[list[str], str | None]:
    """(argv, the message to paste after the start or None); env goes only into this command."""
    env = [f"{k}={v}" for k, v in (desc.get("env") or {}).items()]
    argv = (["env", *env] if env else []) + [*entry["run"], *desc.get("auto", [])]
    if session and desc.get("session"):
        argv += [desc["session"], session]
    if desc["message"] == "arg":
        return argv + [message], None
    if desc["message"] == "flag":
        return argv + [desc["flag"], message], None
    return argv, message


def basic_lines(desc: dict) -> list[str]:
    """What the choice table says about a basic agent it takes: what does not work and what it is allowed."""
    lines = ["базовая поддержка: нет остатка лимита, проверки входа, доверия папки, журнала разговора и передачи "
             "у порога"]
    if not desc.get("status"):
        lines.append("статуса нет: конец хода и вопросы не видны, сдача - только сообщением; take не берет, close - "
                     "с --accepted; экран не менялся 10 мин - событие 'молчит'; меню при старте узнается только "
                     "в известных формах, другое от тихого готового агента не отличить")
    if desc.get("allows_all"):
        lines.append("без рецензента: агенту разрешено все")
    elif desc.get("generic"):
        lines.append("режим разрешений не задан: агент может встать на вопросе, а chain этого не увидит")
    lines.append("описания нет: команда из реестра, первое сообщение вставкой после старта" if desc.get("generic")
                 else f"описание: {desc.get('verified') or 'из общего файла, не сверено'}")
    if not desc.get("launched"):
        lines.append("описание не проверено запуском")
    lines.append("звать других агентов ему запрещает только текст первого сообщения: технически запретить нечем")
    return lines


def project_of(folder: str) -> Path | None:
    """The nearest enclosing workspace below the home directory."""
    roots = {os.path.realpath(str(HOME))}
    path = os.path.realpath(folder)
    while True:
        if path not in roots and os.path.isdir(os.path.join(path, ".herdr-workflow")):
            return Path(path)
        parent = os.path.dirname(path)
        if parent == path:
            return None
        path = parent


def write_allow(project: Path, allow: list[str] | None) -> Path:
    """Writes the project's marks (None removes them: the defaults again); other keys of the file stay."""
    return write_project(project, "allow", allow)


def write_project(project: Path, key: str, value: list[str] | None) -> Path:
    """Writes one key of the project's file (None removes it); other keys of the file stay."""
    path = project / PROJECT_FILE
    data, err = read_json(path)
    if err:
        raise ValueError(f"не трогаю файл с ошибкой: {err}")
    if value is None:
        data.pop(key, None)
    else:
        data[key] = list(value)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, path)
    return path


def write_prefer(role: str, program: str | None, path: Path | None = None) -> dict:
    """Sets the account a role takes first (None: any free one); the rest of the file, its key order
    and indent stay as they were."""
    path = path or SHARED_FILE
    try:
        text = path.read_text()
    except FileNotFoundError:
        text = ""
    data, err = read_json(path)
    if err:
        raise ValueError(f"не трогаю файл с ошибкой: {err}")
    prefer = dict(data.get("prefer") or {})
    if program is None:
        prefer.pop(role, None)
    else:
        prefer[role] = program
    if prefer:
        data["prefer"] = prefer
    else:
        data.pop("prefer", None)
    m = re.match(r"\{[ \t]*\n([ \t]+)\S", text)
    real = path.resolve()
    real.parent.mkdir(parents=True, exist_ok=True)
    tmp = real.with_name(f"{real.name}.{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=m.group(1) if m else 1)
                   + ("\n" if text.endswith("\n") or not text else ""))
    os.replace(tmp, real)
    return prefer


def has_glob(pattern: str) -> bool:
    return any(ch in pattern for ch in "*?[")


def pool(patterns: list[str], programs: dict) -> tuple[list[str], list[str]]:
    """Programs with `run`, in the order of the patterns; `!pattern` leaves out. Unknown names are warned about."""
    runnable = [k for k, e in programs.items() if e.get("run")]
    excluded = {k for p in patterns if p.startswith("!") for k in runnable if fnmatch.fnmatchcase(k, p[1:])}
    chosen, warnings = [], []
    for p in patterns:
        if p.startswith("!"):
            continue
        hits = [k for k in runnable if fnmatch.fnmatchcase(k, p)]
        if not hits and not has_glob(p):
            warnings.append(f"в пуле {p}, а в реестре Herdr нет такой программы с run: пропускаю")
        for k in hits:
            if k not in chosen and k not in excluded:
                chosen.append(k)
    return chosen, warnings


def age(ts: float | None, now: float) -> str:
    if ts is None:
        return "данных нет"
    return f"данные на {time.strftime('%H:%M', time.localtime(ts))} ({int((now - ts) // 60)} мин назад)"


def login_problem(row: dict, entry: dict, exhausted: dict, now: float) -> str | None:
    kind = kinds.kind_named(row["kind"])
    why, expires = kind.login(entry, now)
    mark = exhausted.get(row["program"])
    if not why and mark and mark.get("limit") == state.LOGIN:
        held = state.held(mark, now, expires, logged_in=kind.checks_login)
        if held:
            return state.why_out(mark, held)
    return why


def look_at(program: str, entry: dict, folder: str, text: str, now: float, exhausted: dict,
            own: str | None, check_login: bool = True, threshold: dict | None = None) -> dict:
    """One candidate: whether it can take work now and why not."""
    kind = kinds.kind_or_basic(program, entry)
    row = {"program": program, "kind": kind.name if kind else None, "out": None, "left": None,
           "data_at": None, "own": program == own, "usage": None, "free_at": None}
    if not kind:
        row["out"] = "вид агента не поддержан (знаю claude и codex)"
        return row
    if not herdr.executable(program, entry):
        row["out"] = f"не установлен: нет {entry['run'][0]}"
        return row
    # The panel shows the remainder even of accounts this folder cannot take.
    row["usage"] = kind.usage(entry, now)
    row["left"] = kinds.usage_left(row["usage"], now)
    row["data_at"] = (row["usage"] or {}).get("at")
    why = kind.forbidden(folder, text)
    if why:
        row["out"] = why
        return row
    if not kind.trusted(entry, folder):
        row["out"] = "папка не доверена в этой программе"
        return row
    mark = exhausted.get(program)
    if mark and mark.get("limit") not in (state.LOGIN, state.BLOCKED):
        row["free_at"] = mark.get("resets") or (mark.get("at", 0) + state.UNKNOWN_RESET_S)
    # A login mark is settled by the login check, which the choice runs later for the one it picks - if it has one.
    if not (mark and mark.get("limit") == state.LOGIN and kind.checks_login):
        why = state.held(mark, now, None,
                         usage=row["usage"], threshold=threshold, program=program)
        if why:
            row["out"] = state.why_out(mark, why)
            return row
    if row["left"] is not None and row["left"] <= 0:
        row["out"] = "лимит исчерпан по статусной строке"
        row["free_at"] = max((w["resets"] for w in (row["usage"].get("five_hour"), row["usage"].get("seven_day"))
                              if kinds.live_window(w, now) and w["used"] >= 100 and w.get("resets")), default=None)
    elif check_login:
        row["out"] = login_problem(row, entry, exhausted, now)
    return row


def spec_weight(text: str) -> str | None:
    header = re.split(r"^##[ \t]", text, maxsplit=1, flags=re.MULTILINE)[0]
    match = re.search(r"^Вес:[ \t]*(\w+)[ \t]*(?:\([^\n]*\))?[ \t]*$", header, re.MULTILINE | re.IGNORECASE)
    if match:
        weight = match[1].lower().replace("\u0451", "е")
        if weight in EXECUTOR_ORDER:
            return weight
    return None


def executor_order(cfg: dict, weight: str, warnings: list[str]) -> list[str]:
    defaults = EXECUTOR_ORDER[weight]
    setting = cfg.get("order_by_weight", {})
    order = setting.get(weight, defaults) if isinstance(setting, dict) else None
    if not isinstance(order, list) or not all(isinstance(group, str) and group in defaults for group in order):
        warnings.append(f"order_by_weight для веса {weight}: ожидался список из {', '.join(defaults)}, беру умолчание")
        return defaults
    return list(dict.fromkeys([*order, *defaults]))


def rank_executor(row: dict, weight: str, order: list[str]) -> str | None:
    group = row["program"] if row["kind"] == kinds.BASIC.name else row["kind"]
    if group not in order:
        return f"{row['program']} вне стратегии для веса {weight}"
    row["rank"] = order.index(group)
    return None


def choose(rows: list[dict], explicit: str | None = None, prefer: str | None = None) -> str | None:
    """Explicit and preferred accounts take precedence. Within each task rank use the legacy order:
    full kinds first, the planner last, then remaining quota and pool order. Skip avoid unless named."""
    if explicit:
        row = next((r for r in rows if r["program"] == explicit), None)
        return explicit if row and not row["out"] else None
    row = next((r for r in rows if r["program"] == prefer), None) if prefer else None
    if row and not row["out"]:
        return prefer
    fit = [r for r in rows if not r["out"] and not r.get("avoid")]
    fit.sort(key=lambda r: (r.get("rank", 0), r["kind"] == kinds.BASIC.name, r["own"],
                            r["left"] is None, -(r["left"] or 0)))
    return fit[0]["program"] if fit else None


def table(rows: list[dict], chosen: str | None, now: float, prefer: str | None = None) -> list[str]:
    out = []
    for r in rows:
        mark = "->" if r["program"] == chosen else "  "
        rest = "остаток ?" if r["left"] is None else f"остаток {r['left']}%"
        own = ", своя программа планировщика" if r["own"] else ""
        own += ", по настройке берется первым" if r["program"] == prefer else ""
        what = r["out"] or (f"годен, сам не беру: {r['avoid']}" if r.get("avoid") and mark == "  " else "годен")
        out.append(f"{mark} {r['program']} ({r['kind'] or '?'}): {what}, {rest}, "
                   f"{age(r['data_at'], now)}{own}")
    return out


def past(usage: dict | None, threshold: dict, now: float) -> list[dict]:
    """The live windows at or past the threshold: [{window, used, limit, resets}]."""
    hit = []
    for key in ("five_hour", "seven_day"):
        limit = threshold.get(key)
        w = kinds.live_window((usage or {}).get(key), now)
        if limit is not None and w and w["used"] >= limit:
            hit.append({"window": key, "used": w["used"], "limit": limit, "resets": w.get("resets")})
    return hit


WINDOW_NAMES = {"five_hour": "5ч", "seven_day": "неделя"}


def hhmm(ts: float | None) -> str:
    return time.strftime("%d.%m %H:%M", time.localtime(ts)) if ts else "?"


def limit_decision(own: str | None, usage: dict | None, threshold: dict, rows: list[dict], now: float,
                   prefer: str | None = None, repick=None) -> dict:
    """After a turn: работать, ждать сброса, передать, весь пул за порогом - or порога нет without data.

    rows: the role's pool as look_at sees it; the own program and accounts past the threshold are no successors.
    repick(fit, to): the successor a saved pool takes instead of the automatic one."""
    if usage is None:
        return {"decision": "порога нет", "why": f"остаток {own or 'своей программы'} неизвестен: у этого вида "
                                                 "нет источника или он пуст, порог не работает"}
    hit = past(usage, threshold, now)
    if not hit:
        left = kinds.usage_left(usage, now)
        return {"decision": "работать", "why": f"{own}: порог не достигнут, остаток {left}%"}
    what = ", ".join(f"{WINDOW_NAMES[h['window']]} {h['used']}% >= {h['limit']}%" for h in hit)
    resets = [h["resets"] for h in hit]
    until = max(resets) if all(resets) else None
    if until and until - now <= threshold.get("wait_min", 15) * 60:
        return {"decision": "ждать сброса", "until": until,
                "why": f"{own}: {what}, но сброс в {hhmm(until)}: не передавать, переждать"}
    fit = [r for r in rows if not r["out"] and r["program"] != own and not past(r.get("usage"), threshold, now)]
    if fit:
        to = choose([{**r, "own": False} for r in fit], prefer=prefer)
        if repick and to != prefer:
            to = repick(fit, to)
        return {"decision": "передать", "to": to, "why": f"{own}: {what}; преемник по пулу - {to}"}
    frees = [until]
    for r in rows:
        if r["program"] == own:
            continue
        if r.get("free_at"):
            frees.append(r["free_at"])
        elif not r["out"]:
            frees.append(max((h["resets"] or 0 for h in past(r.get("usage"), threshold, now)), default=None))
    nearest = min((t for t in frees if t), default=None)
    return {"decision": "весь пул за порогом", "until": nearest,
            "why": f"{own}: {what}; остальные в пуле исчерпаны или за порогом, ближайший сброс {hhmm(nearest)}"}
