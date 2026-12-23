"""Versioned, profile-bound model additions on this computer."""
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
from contextlib import contextmanager

import setups


MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")
MAX_MODELS = 64
STORE_ERROR = "Файл дополнений поврежден или недоступен"


def fingerprint(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


@contextmanager
def directory(create=False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(setups.HOME.resolve(), flags)
    try:
        for part in (".config", "chain"):
            if create:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        if create:
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield fd
    finally:
        os.close(fd)


def write(fd, data):
    temporary = ".models-" + secrets.token_hex(12)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
    with os.fdopen(os.open(temporary, flags, 0o600, dir_fd=fd), "w") as f:
        try:
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
            os.replace(temporary, "models.json", src_dir_fd=fd, dst_dir_fd=fd)
        finally:
            try:
                os.unlink(temporary, dir_fd=fd)
            except FileNotFoundError:
                pass


def unique_pairs(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError(STORE_ERROR)
    return result


def read_store(fd=None):
    try:
        if fd is None:
            with directory() as parent:
                return read_store(parent)
        with os.fdopen(os.open("models.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)) as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError(STORE_ERROR)
            data = json.load(f, object_pairs_hook=unique_pairs)
        if not isinstance(data, dict):
            raise ValueError(STORE_ERROR)
        for key, ids in data.items():
            if (not re.fullmatch("[0-9a-f]{64}", key) or not isinstance(ids, list) or len(ids) > MAX_MODELS
                    or not all(isinstance(m, str) and MODEL_ID.fullmatch(m) for m in ids) or len(set(ids)) != len(ids)):
                raise ValueError(STORE_ERROR)
        return data, None
    except FileNotFoundError:
        return {}, None
    except (OSError, ValueError, RecursionError):
        return {}, STORE_ERROR


def additions_for(project, stored):
    if project is None or not isinstance(project.get("allow", []), list):
        return {}, "Не удалось подтвердить допуски проекта"
    return stored


def check_version(expected, actual):
    if expected != actual:
        raise ValueError("Каталог изменился. Проверьте перечитанный список")


def change(store, key, profile, model, add):
    if not profile["editable"]:
        raise ValueError(profile.get("problem") or "Этот профиль не допускает дополнений")
    if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
        raise ValueError("Неверный ID модели: нужно 1-128 символов, начиная с латинской буквы или цифры")
    ids = list(store.get(key, []))
    if add:
        if model in profile["models"]:
            raise ValueError("Модель уже есть в каталоге")
        if len(ids) >= MAX_MODELS:
            raise ValueError("У профиля уже 64 дополнения")
        ids.append(model)
    elif model in ids:
        ids.remove(model)
    else:
        raise ValueError("Модели нет в дополнениях")
    if ids:
        store[key] = ids
    else:
        store.pop(key, None)
