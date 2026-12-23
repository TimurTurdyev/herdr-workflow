"""Project and personal routing rules. A missing row delegates to the next scope."""
import fcntl
import hashlib
import json
import os
import re
import tempfile
import time
import unicodedata
import uuid
from pathlib import Path

import kinds
import model_catalog
import setups
import state

LEVELS = {"simple": "простая", "medium": "средняя", "complex": "сложная"}
TYPES = {"interface": "интерфейс", "code": "код", "research": "исследование", "text": "тексты"}
WEIGHTS = dict(zip(LEVELS, ("легкий", "средний", "полный")))
ROLES = ("coordinator", *LEVELS, "reviewer")
SCOPES = ("common", "set", "project")
SET_ID = re.compile(r"s[a-z0-9]{6,32}")
SET_NAME_MAX = 64
SOURCES = {"legacy": "Настройки роли", "project": "Проект", "set": "Набор", "common": "Общие"}
COMPACT = "autocompact."
PROVIDERS = ("codex", "claude", "grok")
POOL = "pool."
STRATEGIES = ("priority", "remaining", "round_robin")
LEGACY_POOL = {"order": [], "strategy": "remaining", "scope": "legacy"}
STRATEGY_NAMES = {"priority": "по приоритету", "remaining": "по остатку", "round_robin": "по кругу"}
WINDOWS = tuple(range(100000, 1000001, 100000))
PROFILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
ROUTING = "routing"
EXCEPTIONS = "exceptions"
ROUTES = ("priority", "balance", "weighted")
QUEUES = (*LEVELS, "reviewer")
OTHERWISE = ("default", "ask")
RULE_ID = re.compile(r"r[A-Za-z0-9_-]{1,63}")
CONDITION_MAX = 160
EXCEPTION_FIELDS = {"id", "condition", "level", "otherwise", "rule"}
SHARE_TASKS = 12
ASK = "Спросить: автоматический выбор остановлен"


def field(text, label, values):
    header = re.split(r"^##[ \t]", text, maxsplit=1, flags=re.MULTILINE)[0]
    found = re.search(rf"^{label}:[ \t]*([^\n]*)", header, re.MULTILINE | re.I)
    if found:
        raw = found[1].strip().lower().replace("\u0451", "е")
        for key, name in values.items():
            if raw in (key, name):
                return key
        raise ValueError(f"{label}: неизвестное значение {raw}")
    return None


def task(text):
    level = field(text, "Сложность", LEVELS)
    category = field(text, "Тип работы", TYPES)
    weight = setups.spec_weight(text)
    return level or next((k for k, w in WEIGHTS.items() if w == weight), None), category


def rule_line(text):
    """(rule id, the stated complexity) from "Правило команды: <id>" in the header, or None."""
    header = re.split(r"^##[ \t]", text, maxsplit=1, flags=re.MULTILINE)[0]
    found = re.search(r"^Правило команды:[ \t]*([^\n]*)", header, re.MULTILINE | re.I)
    if not found:
        return None
    rid = found[1].strip()
    if not RULE_ID.fullmatch(rid):
        raise ValueError(f"Правило команды: неверный id {rid[:64]}")
    return rid, field(text, "Сложность", LEVELS)


def personal(folder):
    return area_of(folder)["active"]


def config_dir():
    return setups.SHARED_FILE.parent


def areas_file():
    return config_dir() / "areas.json"


def real(path):
    return os.path.realpath(os.path.expanduser(str(path)))


def within(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def places():
    """(personal roots, closed places) from setups.places: closed is a place with its own setup, like work."""
    raw, err = setups.read_json(setups.SHARED_FILE)
    if err:
        raise ValueError(err)
    shared = setups.deep_merge(setups.DEFAULTS, raw)
    default = shared.get("default") or "main"
    personal_roots, closed = [], []
    for place, name in (shared.get("places") or {}).items():
        root = real(kinds.expand(place))
        if name == "personal":
            personal_roots.append(root)
        elif name != default:
            closed.append(root)
    return personal_roots, closed


def plain_name(text):
    return plain(text) and len(text) <= SET_NAME_MAX and text == text.strip()


def check_areas(data, closed, saving=False):
    """The areas document as stored; saving also needs the folders to exist outside closed places."""
    if not isinstance(data, dict) or set(data) != {"sets", "folders", "default"}:
        raise ValueError("области: ожидались sets, folders и default")
    sets, folders = data["sets"], data["folders"]
    if not isinstance(sets, list) or not isinstance(folders, list) or type(data["default"]) is not bool:
        raise ValueError("области: sets и folders - списки, default - true или false")
    ids, names = set(), set()
    for item in sets:
        if not isinstance(item, dict) or set(item) != {"id", "name"} or not isinstance(item["id"], str) \
                or not SET_ID.fullmatch(item["id"]) or item["id"] in ids:
            raise ValueError("набор: id - s и от 6 до 32 строчных букв или цифр, без повторов")
        if not isinstance(item["name"], str) or not plain_name(item["name"]) or item["name"].casefold() in names:
            raise ValueError(f"набор {item['id']}: имя - непустая строка до {SET_NAME_MAX} символов без повторов")
        ids.add(item["id"])
        names.add(item["name"].casefold())
    result, seen = [], set()
    for item in folders:
        if not isinstance(item, dict) or set(item) - {"inherit"} != {"path", "set"} or not isinstance(item["path"], str) \
                or not os.path.isabs(item["path"]) or "\0" in item["path"]:
            raise ValueError("папка: path - абсолютный путь, set - id набора или null")
        inherit = item.get("inherit", False)
        if type(inherit) is not bool or (inherit and item["set"] is None):
            raise ValueError("наследование папки: inherit - true или false, для true нужен набор")
        if item["set"] is not None and (not isinstance(item["set"], str) or item["set"] not in ids):
            raise ValueError(f"папка {item['path']}: нет набора {item['set']}")
        path = real(item["path"])
        if saving:
            if not os.path.isdir(path):
                raise ValueError(f"папка {item['path']}: нет такой папки")
            if path == os.sep:
                raise ValueError("корень диска областью быть не может")
            place = next((c for c in closed if within(path, c)), None)
            if place:
                raise ValueError(f"папка {item['path']}: внутри закрытого места {place}")
        if path in seen:
            raise ValueError(f"папка {path} указана дважды")
        seen.add(path)
        result.append({"path": path, "set": item["set"], **({"inherit": True} if inherit else {})})
    return {"sets": [dict(s) for s in sets], "folders": result, "default": data["default"]}


def areas_read(known=None):
    """(areas, version, first run, closed places). Before the first save the personal roots of setups.places
    are the folders, bound straight to Общие: an old install keeps its behaviour."""
    if known:
        return known
    personal_roots, closed = places()
    path = areas_file()
    if path.is_symlink():
        raise ValueError(f"{path}: файл областей - ссылка")
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        data = {"sets": [], "folders": [{"path": r, "set": None} for r in personal_roots], "default": False}
        return data, digest(b"first\0" + json.dumps(personal_roots).encode()), True, closed
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError) as e:
        raise ValueError(f"{path}: {e}") from e
    try:
        return check_areas(data, closed), digest(raw), False, closed
    except ValueError as e:
        raise ValueError(f"{path}: {e}") from e


def skipped_workspaces():
    return {real(setups.HOME)}


def project_in(path, root, workspace_only):
    """The project of a folder inside an area: the nearest workspace up to the root (old wrappers), else the git root
    in the area, else the first folder under the root or the root itself. Only the path up is looked at."""
    skip, git, child = skipped_workspaces(), None, path
    current = path
    while True:
        if current not in skip and os.path.isdir(os.path.join(current, ".herdr-workflow")):
            return current
        if git is None and os.path.lexists(os.path.join(current, ".git")):
            git = current
        if current == root:
            break
        child, current = current, os.path.dirname(current)
        if child == current:
            break
    if workspace_only:
        return None
    return git or (root if path == root else child)


def git_root(path, top):
    current = path
    while within(current, top):
        if os.path.lexists(os.path.join(current, ".git")):
            return current
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    return None


def area_of(cwd, known=None):
    """Which rules a folder reads: {project, active, root, set, default, version, first}. A closed place is never
    active and its folders don't even read the areas file."""
    path = real(cwd)
    closed = known[3] if known else places()[1]
    inactive = {"project": Path(setups.project_of(path) or git_root(path, os.sep) or path), "active": False,
                "root": None, "set": None, "set_name": None, "default": False, "version": None, "first": None}
    if any(within(path, c) for c in closed):
        return inactive
    data, version, first, _ = areas_read(known)
    inactive.update(default=data["default"], version=version, first=first)
    bound = [f for f in data["folders"] if within(path, f["path"])]
    if bound:
        bound.sort(key=lambda f: len(f["path"]), reverse=True)
        nearest = bound[0]
        project = project_in(path, nearest["path"], first)
        if project is None:
            return inactive
        names = {s["id"]: s["name"] for s in data["sets"]}
        bindings = []
        for folder in bound:
            bindings.append({**folder, "name": names.get(folder["set"])})
            if not folder.get("inherit"):
                break
        return {**inactive, "project": Path(project), "active": True, "root": nearest["path"], "set": nearest["set"],
                "set_name": bindings[0]["name"], "bindings": bindings}
    home = real(setups.HOME)
    if data["default"] and within(path, home) and path != home:
        project = setups.project_of(path) or git_root(path, home)
        if project and within(str(project), home) and str(project) not in skipped_workspaces():
            return {**inactive, "project": Path(project), "active": True}
    return inactive


def area_at(cwd):
    area = area_of(cwd)
    if not area["active"]:
        raise ValueError("Команда недоступна: папка вне подключенных областей")
    return area


def project_at(cwd):
    return area_at(cwd)["project"]


def project_doc(project):
    """A workspace keeps its rules in it; a project without one keeps them in the user's folder, never in the clone."""
    own = config_dir() / "projects" / (digest(str(project).encode())[:16] + ".json")
    if not own.exists() and str(project) not in skipped_workspaces() and (Path(project) / ".herdr-workflow").is_dir():
        return Path(project) / ".herdr-workflow/chain-team.json"
    return own


def paths(area):
    sets = config_dir() / "sets"
    result = {"common": config_dir() / "team.json",
              "set": sets / f"{area['set']}.json" if area["set"] else None,
              "project": project_doc(area["project"])}
    for folder in area.get("bindings", [])[1:]:
        owner = folder["set"]
        if owner and owner != area["set"]:
            result[f"set/{owner}"] = sets / f"{owner}.json"
    return result


def layers(docs):
    yield "project"
    yield "set"
    yield from (name for name in docs if name.startswith("set/"))
    yield "common"


def source(area, scope):
    if scope != "set" and not scope.startswith("set/"):
        return {"scope": scope}
    owner = area["set"] if scope == "set" else scope.split("/", 1)[1]
    folder = next(f for f in area["bindings"] if f["set"] == owner)
    return {"scope": "set", "sourceSet": owner, "sourceRoot": folder["path"], "sourceName": folder["name"]}


def scope_key(scope, area):
    """Counters and circles: one for Общие, one per set, one per project."""
    if scope == "common" or scope.startswith("set/"):
        return scope
    return f"set/{area['set']}" if scope == "set" else f"project/{area['project']}"


def spec_project(spec):
    """The project of a spec: the home of its workspace, or a connected project without a workspace for an .md file
    in it. None - neither."""
    for parent in spec.parents:
        if parent.name == ".herdr-workflow":
            return parent.parent
    area = area_of(spec.parent)
    project = area["project"]
    if not area["active"] or (project / ".herdr-workflow").is_dir() or spec.suffix.lower() != ".md" \
            or ".git" in spec.relative_to(project).parts:
        return None
    return project


def document(path):
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        raw = b''
        if path.is_symlink():
            raise ValueError(f"{path}: недействующая ссылка")
        return {}, digest(raw)
    try:
        data = json.loads(raw)
    except (ValueError, UnicodeError) as e:
        raise ValueError(f"{path}: {e}") from e
    if not isinstance(data, dict) or not isinstance(data.get("rows", {}), dict):
        raise ValueError(f"{path}: ожидался объект со строками назначений")
    for key, rule in data.get("rows", {}).items():
        if valid_key(key):
            validate(key, rule)
    return data, digest(raw)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def valid_key(key):
    role, sep, category = key.partition(".")
    return (role in ROLES and (not sep or role in LEVELS and category in TYPES) or bool(compact_profile(key))
            or bool(pool_provider(key)) or key in (ROUTING, EXCEPTIONS))


def compact_profile(key):
    name = key[len(COMPACT):] if key.startswith(COMPACT) else ""
    return name if PROFILE_NAME.fullmatch(name) else None


def pool_provider(key):
    name = key[len(POOL):] if key.startswith(POOL) else ""
    return name if name in PROVIDERS else None


def valid_name(value):
    return isinstance(value, str) and bool(value) and not value.startswith("-")


def valid_names(names):
    return isinstance(names, list) and all(valid_name(n) for n in names) and len(set(names)) == len(names)


def valid_window(value):
    return value in ("auto", "profile") or type(value) is int and WINDOWS[0] <= value <= WINDOWS[-1]


def validate(key, rule):
    if compact_profile(key):
        if not isinstance(rule, dict) or set(rule) != {"window"} or not valid_window(rule["window"]):
            raise ValueError(f"{key}: порог - целое от {WINDOWS[0]} до {WINDOWS[-1]}, auto или profile")
        return
    if pool_provider(key):
        if not isinstance(rule, dict) or not set(rule) <= {"order", "strategy"} \
                or not valid_names(rule.get("order", [])) or rule.get("strategy", "priority") not in STRATEGIES:
            raise ValueError(f"{key}: order - список разных профилей, strategy - {', '.join(STRATEGIES)}")
        return
    if key == ROUTING:
        if not isinstance(rule, dict) or set(rule) != {"strategy"} or rule["strategy"] not in ROUTES:
            raise ValueError(f"{key}: strategy - {', '.join(ROUTES)}")
        return
    if key == EXCEPTIONS:
        validate_exceptions(rule)
        return
    validate_rule(key, rule)


def validate_rule(key, rule, name=None):
    name = name or key
    role = key.split(".")[0]
    if not isinstance(rule, dict) or not isinstance(rule.get("primary"), dict) or "fallback" not in rule:
        raise ValueError(f"{name}: требуется основной выбор и запасной вариант или Спросить")
    extra = rule.get("extra", [])
    if "extra" in rule and (role not in QUEUES or not isinstance(extra, list)):
        raise ValueError(f"{name}: extra - список целей очереди исполнителя или ревьюера")
    if extra and rule["fallback"] is None:
        raise ValueError(f"{name}: после Спросить очереди нет, extra требует запасной вариант")
    targets = [rule["primary"]]
    if rule["fallback"] is not None:
        targets.append(rule["fallback"])
    targets += extra
    for target in targets:
        if not isinstance(target, dict) or target.get("provider") not in PROVIDERS:
            raise ValueError(f"{name}: неизвестный провайдер")
        if any(not valid_name(target[k]) for k in ("profile", "model", "effort") if k in target):
            raise ValueError(f"{name}: неверный профиль, модель или усилие")
        if "profiles" in target and ("profile" in target or not valid_names(target["profiles"])
                                     or not target["profiles"]):
            raise ValueError(f"{name}: profiles - непустой список разных профилей вместо profile")
        if target["provider"] == "grok" and (role not in LEVELS or "model" in target or "effort" in target):
            raise ValueError("Grok доступен только исполнителю с настройками запуска программы")
        if "weight" in target and (role not in QUEUES or type(target["weight"]) is not int
                                   or not 1 <= target["weight"] <= 100):
            raise ValueError(f"{name}: weight - целое от 1 до 100 у целей исполнителя или ревьюера")
    if extra and len({fingerprint(t) for t in targets}) < len(targets):
        raise ValueError(f"{name}: цель повторяется в очереди")


def plain(text):
    return (isinstance(text, str) and bool(text.strip()) and len(text) <= CONDITION_MAX
            and not any(unicodedata.category(c).startswith("C") for c in text))


def validate_exceptions(rule):
    if not isinstance(rule, dict) or set(rule) != {"items"} or not isinstance(rule["items"], list):
        raise ValueError(f"{EXCEPTIONS}: ожидался объект с items")
    seen = set()
    for item in rule["items"]:
        if not isinstance(item, dict) or set(item) != EXCEPTION_FIELDS:
            raise ValueError(f"{EXCEPTIONS}: у исключения поля {', '.join(sorted(EXCEPTION_FIELDS))}")
        rid = item["id"]
        if not isinstance(rid, str) or not RULE_ID.fullmatch(rid) or rid in seen:
            raise ValueError(f"{EXCEPTIONS}: id - r и до 63 букв, цифр, _ или -, без повторов")
        seen.add(rid)
        if not plain(item["condition"]):
            raise ValueError(f"{EXCEPTIONS}/{rid}: условие - непустая строка до {CONDITION_MAX} символов без управляющих")
        if item["level"] not in LEVELS:
            raise ValueError(f"{EXCEPTIONS}/{rid}: level - {', '.join(LEVELS)}")
        if item["otherwise"] not in OTHERWISE:
            raise ValueError(f"{EXCEPTIONS}/{rid}: otherwise - {', '.join(OTHERWISE)}")
        validate_rule(item["level"], item["rule"], f"{EXCEPTIONS}/{rid}")


def fingerprint(target):
    """A queue target without its weight: the weighted counter follows the target, not its place."""
    return digest(json.dumps({k: v for k, v in target.items() if k != "weight"}, sort_keys=True).encode())[:16]


def queue(rule):
    """[(slot, target)]: primary, fallback, extra. A missing fallback ends the queue with Ask."""
    if rule["fallback"] is None:
        return [("primary", rule["primary"])]
    return [("primary", rule["primary"]), ("fallback", rule["fallback"]), *(("extra", t) for t in rule.get("extra", []))]


def compacted(rule):
    """A rule as stored: an empty extra is no extra."""
    rule = dict(rule)
    if not rule.get("extra"):
        rule.pop("extra", None)
    return rule


def identity(area):
    return {"root": area["root"], "set": area["set"], "bindings": area.get("bindings", [])}


def snapshot(area, scope=None):
    """(docs, version) of an active area. The version holds the project, its root and set: a save after the area
    moved is refused like one after a file changed."""
    docs, versions = {}, {"cwd": str(area["project"]), "area": identity(area)}
    for name, path in paths(area).items():
        docs[name], versions[name] = document(path) if path else ({}, None)
    owner = docs["project"].get("path")
    if owner is not None and owner != str(area["project"]):
        raise ValueError(f"{paths(area)['project']}: файл правил другого проекта {owner}")
    if scope:
        versions["scope"] = scope
        versions["rows"] = {name: {k: digest(json.dumps(v, sort_keys=True).encode()) for k, v in doc.get("rows", {}).items()}
                            for name, doc in docs.items()}
        for name, path in (("setup", setups.SHARED_FILE), ("local_setup", area["project"] / setups.PROJECT_FILE)):
            data, err = setups.read_json(path)
            if err:
                raise ValueError(err)
            versions[name] = digest(json.dumps(data, sort_keys=True).encode())
    return docs, versions


def revision(area, versions=None):
    """A cheap hash of what the project's rules depend on: its, its set's and Общие files plus the area binding."""
    if not area["active"]:
        return None
    if versions is None:
        versions = snapshot(area)[1]
    state = {k: versions.get(k) for k in ("cwd", "area", *paths(area))}
    return digest(json.dumps({**state, "set_name": area.get("set_name")}, sort_keys=True).encode())


def empty_docs():
    return {name: {} for name in SCOPES}


def merged(old, new, visible):
    """The new order of the names this project sees; names it doesn't see keep their place after the same neighbour."""
    result = list(new)
    for i, name in enumerate(old):
        if name in visible or name in result:
            continue
        before = next((n for n in reversed(old[:i]) if n in result), None)
        result.insert(result.index(before) + 1 if before else 0, name)
    return result


def changed(data, edits, visible=None):
    """visible: {provider: names this project sees}; a pool order keeps the rest of the saved names."""
    if not isinstance(edits, dict):
        raise ValueError("изменения должны быть объектом строк")
    rows = dict(data.get("rows", {}))
    for key, rule in edits.items():
        if not valid_key(key):
            raise ValueError(f"неизвестная строка {key}")
        if rule is None:
            rows.pop(key, None)
        elif compact_profile(key):
            validate(key, rule)
            rows[key] = {"window": rule["window"]}
        elif pool_provider(key):
            validate(key, rule)
            order = list(rule.get("order", []))
            if visible is not None:
                order = merged((rows.get(key) or {}).get("order") or [], order, visible.get(pool_provider(key)) or [])
            rows[key] = {"order": order, "strategy": rule.get("strategy", "priority")}
        elif key == ROUTING:
            validate(key, rule)
            rows[key] = {"strategy": rule["strategy"]}
        elif key == EXCEPTIONS:
            validate(key, rule)
            rows[key] = {"items": [{**item, "rule": compacted(item["rule"])} for item in rule["items"]]}
        else:
            validate(key, rule)
            previous = rows.get(key, {})
            # An editor that doesn't know the queue fields must not drop them silently.
            if previous.get("extra") and "extra" not in rule:
                raise ValueError(f"{key}: в строке есть цели после запасной, без extra они пропадут")
            for slot in ("primary", "fallback"):
                weight = (previous.get(slot) or {}).get("weight", 1)
                if weight != 1 and rule[slot] is not None and "weight" not in rule[slot]:
                    raise ValueError(f"{key}: у цели {slot} вес {weight}, без weight он пропадет")
            updated = {**previous, **rule}
            for slot in ("primary", "fallback"):
                old_target = previous.get(slot) or {}
                if rule[slot] and old_target.get("provider") == rule[slot]["provider"]:
                    extra = {k: v for k, v in old_target.items()
                             if k not in ("profile", "profiles", "model", "effort", "weight")}
                    updated[slot] = {**extra, **rule[slot]}
            rows[key] = compacted(updated)
    return {**data, "rows": rows}


def effective(docs, role, category=None):
    keys = [role]
    if category and role in LEVELS:
        keys.insert(0, f"{role}.{category}")
    for scope in layers(docs):
        for key in keys:
            rule = docs[scope].get("rows", {}).get(key)
            if rule is not None:
                return rule, scope, key
    return None, "legacy", role


def whole(docs, key):
    """A row inherited as a whole: (value, scope) from the project, then common, else (None, legacy)."""
    for scope in layers(docs):
        value = docs[scope].get("rows", {}).get(key)
        if value is not None:
            return value, scope
    return None, "legacy"


def routing(docs):
    value, scope = whole(docs, ROUTING)
    return (value or {}).get("strategy", "priority"), scope


def exceptions(docs):
    value, scope = whole(docs, EXCEPTIONS)
    return list((value or {}).get("items", [])), scope


def exception(docs, rid):
    items, scope = exceptions(docs)
    return next((item for item in items if item["id"] == rid), None), scope


def tally_key(scope, area, key):
    """A weighted counter per row: one for a common row, one per set or project for theirs."""
    return f"{scope_key(scope, area)}/{key}"


def pool(docs, provider_name):
    rule, scope = whole(docs, POOL + provider_name)
    if rule is not None:
        return {"order": list(rule.get("order", [])), "strategy": rule.get("strategy", "priority"), "scope": scope}
    return dict(LEGACY_POOL, order=[])


def pools(docs, area):
    """Per provider: the pool in force and its round robin key - one circle for common, one per set or project."""
    result = {}
    for name in PROVIDERS:
        setting = pool(docs, name)
        setting["key"] = f"{scope_key(setting['scope'], area)}/{name}"
        result[name] = setting
    return result


def allows(target, name):
    """A profile list admits only its names: an empty or stale list never turns into any profile."""
    if "profiles" in target:
        return name in target["profiles"]
    return not target.get("profile") or target["profile"] == name


def compact(docs, profile):
    rule, scope = whole(docs, COMPACT + profile)
    return (rule["window"], scope) if rule is not None else (None, None)


def own_window(profile, model):
    per_model = profile.get("modelSettings")
    item = per_model.get(model) if isinstance(per_model, dict) else None
    if isinstance(item, dict) and "autoCompactWindow" in item:
        return item["autoCompactWindow"]
    return profile.get("autoCompactWindow")


def compact_forecast(name, entry, options, scope):
    """The executor's window as the launched Claude reads it; unconfirmed when the model or precedence is unknown."""
    claude = kinds.kind_of(name, entry)
    profile = claude.profile_settings(entry)
    model = options.get("model") or profile.get("model")
    flags = claude.settings(options, entry)
    per_model = flags.get("modelSettings") if isinstance(flags.get("modelSettings"), dict) else {}
    item = per_model.get(model) if isinstance(per_model.get(model), dict) else {}
    env = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"
    result = {"value": options.get("autocompact") or "profile", "scope": scope or "profile",
              "model": model, "window": None, "confirmed": False, "note": None}
    if env in os.environ or env in kinds.launcher_text(entry.get("run") or []) or env in (profile.get("env") or {}):
        result["note"] = f"{env} в запуске или профиле главнее настроек"
    elif not isinstance(model, str) or not model.startswith("claude-"):
        result["note"] = f"модель {model} - не полный id" if model else "модель не задана"
    elif "autoCompactWindow" in item:
        result.update(window=item["autoCompactWindow"], confirmed=True)
    elif "autoCompactWindow" in flags:
        result["note"] = "общий autoCompactWindow в settings роли: порядок с настройками профиля неизвестен"
    else:
        result.update(window=own_window(profile, model), confirmed=True)
    return result


def backup_path(path, data):
    version = digest(json.dumps(data, sort_keys=True).encode())
    return path.parent / (path.stem + ".backups") / (version + ".json")


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write((json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode())
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def lock():
    config_dir().mkdir(parents=True, exist_ok=True)
    handle = (config_dir() / "team.lock").open("a")
    fcntl.flock(handle, fcntl.LOCK_EX)
    return handle


def writable(area, scope, path):
    """The file of a scope may be written: no link, and a workspace file stays in that workspace."""
    if path is None:
        raise ValueError("у области проекта нет набора: правила задаются в Общих или в проекте")
    if path.is_symlink():
        raise ValueError(f"запись по ссылке недоступна: {path}")
    if scope == "common":
        return
    if scope == "project" and path.parent.name == ".herdr-workflow":
        expected = area["project"] / ".herdr-workflow"
    else:
        if path.parent.is_symlink():
            raise ValueError(f"запись по ссылке недоступна: {path.parent}")
        expected = config_dir().resolve() / path.parent.name
        path.parent.mkdir(mode=0o700, exist_ok=True)
    if path.parent.resolve() != expected:
        raise ValueError(f"запись по ссылке недоступна: {path}")


def save(cwd, scope, request, restore=False, visible=None):
    """Writes one scope of the area of cwd. The area is read again under the lock, so a save after the root, set or
    project moved fails on the version."""
    if scope not in SCOPES or not isinstance(request, dict):
        raise ValueError("неверная область или запрос")
    with lock():
        area = area_at(cwd)
        if scope == "set" and "set" in request and request["set"] != area["set"]:
            raise ValueError(f"настройки изменились: набор проекта теперь {area['set'] or 'не задан'}")
        path = paths(area)[scope]
        writable(area, scope, path)
        docs, versions = snapshot(area, scope)
        if versions != request.get("version"):
            version = request.get("version")
            before = version.get("rows", {}) if isinstance(version, dict) else {}
            if not isinstance(before, dict):
                before = {}
            diff = []
            if isinstance(version, dict) and (version.get("cwd"), version.get("area")) != (versions["cwd"], versions["area"]):
                diff.append("область проекта")
            for name in layers(docs):
                previous = before.get(name, {})
                if not isinstance(previous, dict):
                    previous = {}
                current = versions["rows"][name]
                diff.extend(f"{name}/{k}" for k in sorted(set(previous) | set(current))
                            if previous.get(k) != current.get(k))
            raise ValueError("настройки изменились: " + (", ".join(diff) or "проект, область или файл настроек"))
        old = docs[scope]
        backup = backup_path(path, old)
        if restore:
            if not backup.is_file():
                raise ValueError("нет сохраненной копии")
            new, _ = document(backup)
        else:
            new = changed(old, request.get("changes"), visible)
        if old.get("rows", {}) != new.get("rows", {}):
            if scope == "project" and path.parent.name != ".herdr-workflow":
                new = {**new, "path": str(area["project"])}
            next_backup = backup_path(path, new)
            next_backup.parent.mkdir(mode=0o700, exist_ok=True)
            atomic(next_backup, old)
            atomic(path, new)
        return snapshot(area, scope)[1]


def save_areas(request):
    """Replaces the areas as a whole; a stale version is refused with the current state."""
    if not isinstance(request, dict):
        raise ValueError("ожидался объект запроса")
    with lock():
        data, version, _, closed = areas_read()
        if request.get("version") != version:
            raise Stale("настройки изменились: области сохранены из другого окна или изменились места")
        new = check_areas({k: v for k, v in request.items() if k not in ("version", "inheritVersion")},
                          closed, saving=True)
        if "inheritVersion" in request or any(f.get("inherit") for f in data["folders"] + new["folders"]):
            if type(request.get("inheritVersion")) is not int or request["inheritVersion"] != 1:
                raise ValueError("Для сохранения наследования папок нужна новая панель и inheritVersion: 1")
        path = areas_file()
        if path.is_symlink():
            raise ValueError(f"запись по ссылке недоступна: {path}")
        atomic(path, new)


class Stale(ValueError):
    pass


def candidates_of(known):
    """Projects to list as inheritors without walking the disk: workspaces of the roots and two levels under them,
    and projects that keep their rules in the user's folder."""
    data = known[0]
    found = set()
    for item in data["folders"]:
        level = [item["path"]]
        for _ in range(3):
            following = []
            for folder in level:
                if os.path.isdir(os.path.join(folder, ".herdr-workflow")):
                    found.add(folder)
                    continue
                try:
                    following += [e.path for e in os.scandir(folder) if e.is_dir(follow_symlinks=False)
                                  and not e.name.startswith(".") and e.name not in ("node_modules", "vendor")]
                except OSError:
                    pass
            level = following
    for file in (config_dir() / "projects").glob("*.json"):
        try:
            owner = json.loads(file.read_text()).get("path")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(owner, str):
            found.add(owner)
    return found


def inheritors(keys, scope, here):
    blockers = []
    for key in keys:
        role, _, category = key.partition(".")
        blockers.append({key, role} if category and role in LEVELS else {key})
    target = scope_key(scope, here)
    known = areas_read()
    result = []
    for folder in candidates_of(known):
        try:
            area = area_of(folder, known)
            if not area["active"] or str(area["project"]) != real(folder):
                continue
            docs, _ = snapshot(area)
        except (ValueError, OSError):
            continue
        overridden = set()
        for layer in layers(docs):
            if scope_key(layer, area) == target:
                if any(group.isdisjoint(overridden) for group in blockers):
                    result.append(str(area["project"]))
                break
            overridden.update(docs[layer].get("rows", {}))
    return sorted(result)


def provider(row):
    return row["program"] if row["kind"] == kinds.BASIC.name else row["kind"]


def provider_of(name, entry):
    kind = kinds.kind_of(name, entry)
    return kind.name if kind else name


# Round robin reservations of this process not yet confirmed or released.
PENDING = []


def latest(data, key):
    """(seq, profile) of the circle's newest pick, confirmed or reserved. Seq counts picks, not time: a clock
    set back must not freeze the circle."""
    found = [(c["seq"], c["last"]) for c in [data["cycles"].get(key)] if c]
    found += [(r["seq"], r["program"]) for r in data["reservations"].values() if r["key"] == key]
    return max(found, default=(0, None))


def turn(ranked, names, key, data):
    last = latest(data, key)[1]
    start = names.index(last) + 1 if last in names else 0
    ranked = sorted(ranked, key=lambda r: (names.index(r["program"]) - start) % len(names))
    busy = {r["program"] for r in data["reservations"].values()}
    return next((r for r in ranked if r["program"] not in busy), ranked[0])["program"]


def select(fit, setting, everyone, rotate=False, launch=False):
    """The pool's choice among fit rows of one provider: saved order first, the rest as listed in everyone.
    A round robin launch reserves its pick until the start is confirmed or released."""
    if not fit:
        return None
    order = setting["order"]
    names = order + [r["program"] for r in everyone if r["program"] not in order]
    ranked = sorted(fit, key=lambda r: names.index(r["program"]))
    if setting["strategy"] == "remaining":
        ranked.sort(key=lambda r: (r["left"] is None, -(r["left"] or 0)))
    if setting["strategy"] != "round_robin" or not rotate:
        return ranked[0]["program"]
    if not launch:
        return turn(ranked, names, setting["key"], state.rotation_read())
    with state.rotation() as data:
        name = turn(ranked, names, setting["key"], data)
        seq = latest(data, setting["key"])[0] + 1
        rid = uuid.uuid4().hex
        data["reservations"][rid] = {"key": setting["key"], "program": name, "seq": seq, "pid": os.getpid(),
                                     "until": int(time.time()) + state.RESERVE_S}
    PENDING.append({"id": rid, "key": setting["key"], "program": name, "seq": seq})
    return name


def repick(chosen, fit, everyone, pools, launch=False):
    """A saved pool of the chosen profile's provider picks again among the fit profiles of that provider."""
    row = next(r for r in everyone if r["program"] == chosen)
    setting = (pools or {}).get(provider(row))
    if not setting or setting["scope"] == "legacy":
        return chosen, None
    same = [r for r in everyone if provider(r) == provider(row) and r.get("rank", 0) == row.get("rank", 0)]
    names = {r["program"] for r in same}
    return select([r for r in fit if r["program"] in names], setting, same, rotate=True, launch=launch), setting


def settle(ok):
    """After a start: a confirmed one moves its circle on, a failed one only frees its reservation."""
    while PENDING:
        reservation = PENDING.pop()
        if reservation.get("kind") == "weights":
            with state.weights() as data:
                data["reservations"].pop(reservation["id"], None)
                if ok:
                    step = reservation["step"]
                    saved = (data["queues"].get(reservation["key"]) or {}).get("credits") or {}
                    credits = {t: n for t, n in saved.items() if t in step["queue"]}
                    advance(credits, step)
                    data["queues"][reservation["key"]] = {"credits": credits, "at": int(time.time())}
            continue
        with state.rotation() as data:
            data["reservations"].pop(reservation["id"], None)
            cycle = data["cycles"].get(reservation["key"])
            if ok and (not cycle or cycle["seq"] < reservation["seq"]):
                data["cycles"][reservation["key"]] = {"last": reservation["program"], "seq": reservation["seq"],
                                                      "at": int(time.time())}


def claude_efforts(model, levels):
    name = re.sub(r"-[0-9]{8}$", "", model.removesuffix("[1m]"))
    family_id = name.removeprefix("claude-")
    minimum = {"opus": (4, 7), "sonnet": (5, 0), "haiku": (5, 5)}
    if family_id in minimum or re.match(r"^fable(?:-|$)", family_id):
        return levels
    version = re.fullmatch(r"([a-z]+)-([0-9]{1,7})(?:-([0-9]{1,7}))?", family_id)
    if not version:
        return []
    family, major, minor = version.groups()
    number = (int(major), int(minor or 0))
    if family in ("opus", "sonnet") and number == (4, 6):
        return [level for level in levels if level != "xhigh"]
    if family in minimum:
        return levels if number >= minimum[family] else []
    return levels if name.startswith("claude-") and number >= (5, 0) else []


def catalog(name, entry, stored, details=None):
    """The same model options for routing and the panel; details records the local sources for the panel."""
    if details is None:
        details = {}
    details.update(editable=False, additions=[])
    kind = kinds.kind_of(name, entry)
    if not kind:
        return {}
    folder = kind.config_dir(entry)
    source = folder / ("models_cache.json" if kind.name == "codex" else "settings.json")
    details.update(identity=model_catalog.fingerprint([name, kind.name, real(folder)]), source=source.name)
    try:
        raw = source.read_bytes()
        details["source_revision"] = digest(raw)
        data = json.loads(raw)
        if kind.name == "codex":
            models = {}
            for item in data["models"]:
                if not isinstance(item, dict) or not isinstance(item.get("slug"), str) or item.get("visibility") == "hide":
                    continue
                levels = item.get("supported_reasoning_levels")
                models[item["slug"]] = [e["effort"] for e in levels if isinstance(e, dict)
                                        and isinstance(e.get("effort"), str)] if isinstance(levels, list) else []
            return models
        models = data.get("availableModels")
        if models is None:
            configured = data.get("modelSettings")
            models = [*(configured if isinstance(configured, dict) else {}), data.get("model")]
        store, error = stored
        if error:
            details["problem"] = error
        elif "availableModels" in data:
            details["problem"] = "Настройки профиля ограничивают список моделей"
        else:
            details["editable"] = True
            details["additions"] = store.get(details["identity"], [])
        if not isinstance(models, list):
            return {}
        details["builtin"] = [m for m in models if isinstance(m, str) and m]
        models = [*models, *details["additions"]]
        levels = ["low", "medium", "high", "xhigh", "max"]
        cap = data.get("maxEffortLevel")
        if cap in levels:
            levels = levels[:levels.index(cap) + 1]
        return {m: claude_efforts(m, levels)
                for m in models if isinstance(m, str) and m}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        details["problem"] = "Локальный список профиля недоступен"
        return {}


def options_for(row, target, catalogues):
    model, effort = target.get("model"), target.get("effort")
    models = catalogues.get(row["program"], {})
    if model and model not in models:
        return f"нет модели {model} в локальном списке профиля"
    if effort and (not model or effort not in models[model]):
        return f"усилие {effort} не подтверждено для модели"
    return None


def candidates(target, rows, explicit, defaults, catalogues, visited):
    """(the provider's profiles, the fit ones, notes) for one queue target."""
    notes = []
    everyone = [r for r in rows if provider(r) == target["provider"]]
    matches = [r for r in everyone if allows(target, r["program"])]
    if not matches:
        names = target.get("profile") or ", ".join(target.get("profiles", [])) or target["provider"]
        notes.append(f"{names}: нет допущенного профиля")
    fit = []
    for row in matches:
        name = row["program"]
        if name in visited:
            continue
        reason = row["out"] or (None if explicit else row.get("avoid"))
        if reason:
            visited.add(name)
        else:
            options = dict((defaults or {}).get(target["provider"]) or {})
            if target.get("model"):
                options.pop("effort", None)
            options.update(target)
            reason = options_for(row, options, catalogues)
        if reason:
            notes.append(f"{name}: {reason}")
        else:
            fit.append({**row, "own": False})
    return everyone, fit, notes


def reserve(usage, now):
    """Spare percent over an even spend until the week resets, the 5h window without a week; None if unknown."""
    for key, span in (("seven_day", 7 * 86400), ("five_hour", 5 * 3600)):
        window = (usage or {}).get(key)
        if not isinstance(window, dict) or type(window.get("used")) not in (int, float):
            continue
        if not kinds.live_window(window, now):
            return 0.0
        if type(window.get("resets")) not in (int, float):
            return None
        return round(100 - window["used"] - 100 * min(1.0, max(0.0, (window["resets"] - now) / span)), 1)
    return None


def advance(credits, step):
    """One smooth weighted round: every available target gains its weight, the pick pays their sum."""
    for target, weight in step["avail"].items():
        credits[target] = credits.get(target, 0) + weight
    credits[step["pick"]] -= sum(step["avail"].values())


def credits_of(data, key, targets):
    """Saved credits with live reservations counted as done; targets left the queue are dropped."""
    credits = dict((data["queues"].get(key) or {}).get("credits") or {})
    for reservation in data["reservations"].values():
        if reservation["key"] == key:
            advance(credits, reservation["step"])
    return {t: credits.get(t, 0) for t in targets}


def heaviest(avail, credits):
    """The pick of the next round; a tie goes to the earlier target."""
    gained = {t: credits.get(t, 0) + w for t, w in avail.items()}
    return max(avail, key=lambda t: gained[t])


def shares(avail, credits, tasks=SHARE_TASKS):
    credits, counts = dict(credits), dict.fromkeys(avail, 0)
    for _ in range(tasks):
        pick = heaviest(avail, credits)
        advance(credits, {"avail": avail, "pick": pick})
        counts[pick] += 1
    return counts


def route(rule, rows, catalogues, explicit=None, override=None, defaults=None, pools=None, launch=False,
          strategy="priority", tally=None, info=None):
    """(profile, target, notes). info gets the strategy and the queue as the editor shows it.
    A manual profile or a one-off target goes by priority and moves no counter; only the winner reserves."""
    if explicit or override or strategy not in ROUTES or strategy == "weighted" and not tally:
        strategy = "priority"
    visited, entries = set(), []
    for index, (slot, target) in enumerate([("override", override)] if override else queue(rule)):
        everyone, fit, notes = candidates(target, rows, explicit, defaults, catalogues, visited)
        entries.append({"slot": slot, "index": index, "target": target, "everyone": everyone, "fit": fit,
                        "notes": notes, "profile": None, "score": None, "share": None})
    now = time.time()

    def score(row):
        # A manual measurement gains no spare capacity while it sits in the cache.
        at = row.get("data_at") if row["program"] == "grok" else None
        return reserve(row.get("usage"), at or now)

    def profile(entry, reserve_now=False):
        target = entry["target"]
        if explicit:
            return setups.choose(entry["fit"], explicit)
        setting = (pools or {}).get(target["provider"]) or LEGACY_POOL
        if strategy == "balance" and setting["scope"] == "legacy":
            spare = [score(r) for r in entry["fit"]]
            return entry["fit"][max(range(len(spare)), key=lambda i: (spare[i] is not None, spare[i] or 0))]["program"]
        pinned = target.get("profile") or len(target.get("profiles", ())) == 1
        return select(entry["fit"], setting, entry["everyone"], rotate=not pinned, launch=reserve_now)

    available = [e for e in entries if e["fit"]]
    for entry in available:
        entry["profile"] = profile(entry)
    winner = None
    if strategy == "balance":
        spare = {r["program"]: score(r) for r in rows}
        for entry in available:
            entry["score"] = spare[entry["profile"]]
        winner = max(available, key=lambda e: (e["score"] is not None, e["score"] or 0), default=None)
    elif strategy == "weighted" and available:
        avail, by_target = {}, {}
        for entry in available:
            by_target.setdefault(fingerprint(entry["target"]), entry)
        avail = {t: e["target"].get("weight", 1) for t, e in by_target.items()}
        targets = list(dict.fromkeys(fingerprint(e["target"]) for e in entries))
        if launch:
            with state.weights() as data:
                credits = credits_of(data, tally, targets)
                step = {"queue": targets, "avail": avail, "pick": heaviest(avail, credits)}
                rid = uuid.uuid4().hex
                data["reservations"][rid] = {"key": tally, "step": step, "pid": os.getpid(),
                                             "until": int(now) + state.RESERVE_S}
            PENDING.append({"kind": "weights", "id": rid, "key": tally, "step": step})
        else:
            credits = credits_of(state.weights_read(), tally, targets)
            step = {"pick": heaviest(avail, credits)}
        for target, count in shares(avail, credits).items():
            by_target[target]["share"] = count
        winner = by_target[step["pick"]]
    else:
        winner = next(iter(available), None)
    name = (profile(winner, True) if launch else winner["profile"]) if winner else None
    notes = []
    for entry in entries:
        if strategy == "priority" and winner and entry["index"] > winner["index"]:
            break
        notes += entry["notes"]
    if not winner and not override and rule["fallback"] is None:
        notes.append(ASK)
    if info is not None:
        info["strategy"] = strategy
        info["queue"] = [{"slot": e["slot"], "index": e["index"], "target": e["target"],
                          "weight": e["target"].get("weight", 1), "profile": name if e is winner else e["profile"],
                          "out": None if e["fit"] else "; ".join(e["notes"]) or "нет годного профиля",
                          "score": e["score"], "share": e["share"], "chosen": e is winner} for e in entries]
    return name, winner["target"] if winner else None, notes
