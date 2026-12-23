"""Compare Workflow ZIPs with a Herdr profile without installing anything."""
import argparse
import hashlib
from pathlib import Path
import re
import stat
import zipfile
import zlib


def digest(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(65536), b""):
        h.update(block)
    return h.digest()


def contents(archive):
    units, seen, regular = {}, set(), set()
    with zipfile.ZipFile(archive) as z:
        if sum(f.file_size for f in z.infolist()) > 128 * 1024 * 1024:
            raise ValueError("unexpected archive size")
        root = None
        for item in z.infolist():
            name = item.orig_filename
            parts = name.removesuffix("/").split("/")
            mode = stat.S_IFMT(item.external_attr >> 16)
            if (not name.isascii() or not name.isprintable() or "\\" in name or ":" in name
                    or any(not p or p.startswith(".") for p in parts)
                    or mode not in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG)):
                raise ValueError("invalid archive path or file type")
            key = name.rstrip("/").casefold()
            if key in seen:
                raise ValueError("duplicate archive path")
            seen.add(key)
            if not item.is_dir():
                regular.add(key)
            targets = ("mods", "layouts")
            offset = 0 if parts[0].lower() in targets else 1
            if len(parts) <= offset or parts[offset].lower() not in targets:
                continue
            if parts[offset] not in targets:
                raise ValueError("unexpected case in package path")
            if root is None:
                root = parts[:offset]
            if parts[:offset] != root:
                raise ValueError("mixed package roots")
            kind, *path = parts[offset:]
            if item.is_dir() and not path:
                continue
            if kind == "mods":
                valid = (len(path) >= (1 if item.is_dir() else 2)
                         and re.fullmatch("workflow-[a-z0-9-]+", path[0]))
            else:
                valid = not item.is_dir() and path == ["herdr-workflow.json"]
            if not valid:
                raise ValueError("unexpected mod or layout")
            if item.is_dir():
                continue
            with z.open(item) as f:
                units.setdefault(f"{kind}/{path[0]}", {})["/".join(path[1:])] = (item.file_size, digest(f))
    for key in seen:
        while "/" in key:
            key = key.rsplit("/", 1)[0]
            if key in regular:
                raise ValueError("file used as directory")
    if not units or any(not {"mod.json", "main.js"} <= files.keys()
                        for unit, files in units.items() if unit.startswith("mods/")):
        raise ValueError("empty or incomplete Workflow package")
    return units


def matches(path, files, *, mod_root=False):
    if path.is_symlink():
        raise ValueError(f"link in profile: {path.name}")
    if "" in files:
        size, expected = files[""]
        if not path.is_file() or path.stat().st_size != size:
            return False
        with path.open("rb") as f:
            return digest(f) == expected
    if not path.is_dir():
        return False
    children = {}
    for key, value in files.items():
        name, _, rest = key.partition("/")
        children.setdefault(name, {})[rest] = value
    actual = set()
    for entry in path.iterdir():
        if entry.is_symlink():
            raise ValueError(f"link in profile: {entry.name}")
        if mod_root and entry.name in {"gpui-kit.d.ts", "herdr.d.ts", "jsconfig.json"} and entry.is_file():
            continue
        actual.add(entry.name)
    if actual != children.keys():
        return False
    return all(matches(path / name, group) for name, group in children.items())


def compare(profile, archives):
    if profile.is_symlink() or not profile.is_dir():
        raise ValueError("expected an existing profile directory")
    wanted, conflict = {}, set()
    for archive in archives:
        for unit, files in contents(archive).items():
            if wanted.setdefault(unit, files) != files:
                conflict.add(unit)
    status = {name: "new" for name in wanted}
    for kind in ("mods", "layouts"):
        parent = profile / kind
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            raise ValueError(f"cannot inspect {kind} safely")
        if not parent.exists():
            continue
        for path in parent.iterdir():
            unit = kind + "/" + path.name.casefold()
            if unit not in wanted:
                continue
            if path.name != path.name.casefold() or not matches(path, wanted[unit], mod_root=kind == "mods"):
                conflict.add(unit)
            else:
                status[unit] = "identical"
    for unit in conflict:
        status[unit] = "conflict"
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", type=Path)
    parser.add_argument("archives", type=Path, nargs="+")
    args = parser.parse_args()
    try:
        results = compare(args.profile, args.archives)
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, zlib.error, EOFError) as exc:
        parser.error(str(exc))
    for unit, result in sorted(results.items()):
        print(f"{result:10} {unit}")
    return int("conflict" in results.values())


if __name__ == "__main__":
    raise SystemExit(main())
