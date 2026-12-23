"""Install a verified release into an existing local Herdr profile."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
HOME = Path.home()
KIT = HOME / ".local/share/herdr-workflow"
BIN = HOME / ".local/bin"
PROFILE = HOME / ".config/herdr-app"
SKILLS = HOME / ".agents/skills"
TOOLS = {"uv": "uv", "node": "node", "rg": "ripgrep", "tmux": "tmux"}
SKILL_NAMES = ("chain", "telegram-project")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f"Expected a single regular file at {path}")
    return path.read_bytes()


def verified():
    inventory = {}
    for line in regular(ROOT / "SHA256SUMS").decode().splitlines():
        checksum, name = line.split("  ", 1)
        path = ROOT / name
        require(not Path(name).is_absolute() and ".." not in Path(name).parts and path.resolve() == path
                and str(path.relative_to(ROOT)) == name and name not in inventory, "Invalid release path")
        data = regular(path)
        require(digest(data) == checksum, f"Checksum mismatch for {name}")
        inventory[name] = data
    mods = {m["name"] for m in json.loads(inventory["manifest.json"])["mods"]}
    require(len(mods) == 21 and mods == {n.split("/")[1] for n in inventory if n.startswith("mods/")}
            and all(f"mods/{m}/mod.json" in inventory for m in mods), "Incomplete mod inventory")
    for item in ["layouts/herdr-workflow.json", "full/skills/chain/scripts/chain",
                 "full/telegram-reader/chat.py", "full/telegram-reader/owner_reply.swift",
                 "full/requirements.txt", "full/status.py", "full/chain", "setup.sh", "full/install.py",
                 *(f"full/skills/{name}/SKILL.md" for name in SKILL_NAMES)]:
        require(item in inventory, f"Missing {item}")
    return inventory


def directory(path, create=False):
    at = HOME
    for part in path.relative_to(HOME).parts:
        at /= part
        if not os.path.lexists(at):
            if not create:
                return
            at.mkdir(mode=0o700)
        info = at.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022,
                f"Unsafe or linked directory {at}")


def check(path, data, executable=False):
    directory(path.parent)
    if not os.path.lexists(path):
        return False
    info = path.lstat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o022, f"Unsafe file at {path}")
    require(regular(path) == data and (not executable or os.access(path, os.X_OK)),
            f"Conflict at {path}. Existing files will not be replaced.")
    return True


def commit_file(source, dest):
    # macOS RENAME_EXCL publishes a complete file without replacing an existing one.
    libc = ctypes.CDLL(None, use_errno=True)
    rename = libc.renamex_np
    rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(os.fsencode(source), os.fsencode(dest), 4):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(dest))


def put(path, data, executable=False):
    if check(path, data, executable):
        return
    directory(path.parent, create=True)
    staging = KIT / "pending"
    directory(staging, create=True)
    with tempfile.NamedTemporaryFile(dir=staging, delete=False) as pending:
        tmp = Path(pending.name)
        try:
            pending.write(data)
            pending.flush()
            os.fchmod(pending.fileno(), 0o700 if executable else 0o600)
            os.fsync(pending.fileno())
            commit_file(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def launcher(command):
    return ('#!/bin/sh\nset -eu\nbase="$HOME/.local/share/herdr-workflow"\n' + command + '\n').encode()


LAZY = HOME / "Library/Application Support/lazygit"


def executable(path):
    return path.parent == BIN or path in (LAZY / "guard.mjs", LAZY / "bin/git", SKILLS / "chain/scripts/chain")


def files(inventory, editors=False):
    result = {}
    for name, data in inventory.items():
        path = Path(name)
        if path.parts[0] in ("mods", "layouts"):
            target = PROFILE / path
        elif name.startswith("full/skills/"):
            target = SKILLS / path.relative_to("full/skills")
        elif name.startswith("full/telegram-reader/") or name == "full/status.py":
            target = KIT / path.relative_to("full")
        else:
            continue
        result[target] = data
    for name in SKILL_NAMES:
        path = SKILLS / name / "SKILL.md"
        result[HOME / ".claude/skills" / name / "SKILL.md"] = result[path]
    if editors:
        for name in ("config.yml", "guard.mjs", "bin/git"):
            result[LAZY / name] = inventory["full/lazygit/" + name]
        result[HOME / ".config/micro/settings.json"] = inventory["full/micro/settings.json"]
    result[BIN / "chain"] = inventory["full/chain"]
    result[BIN / "workflow-status"] = launcher(
        'exec "$base/runtime/bin/python" -I -S -B "$base/status.py" "$@"')
    result[BIN / "workflow-chat"] = launcher(
        'exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=en_US.UTF-8 "$base/runtime/bin/python" '
        '-I -S -B "$base/telegram-reader/chat.py" .herdr-workflow "$@"')
    return result


def preflight(plan):
    count = 0
    for path, data in plan.items():
        count += not check(path, data, executable(path))
    # A local Python module could shadow an import even when all tracked files match.
    for folder in [KIT / "telegram-reader", *(SKILLS / name for name in SKILL_NAMES),
                   *(HOME / ".claude/skills" / name for name in SKILL_NAMES),
                   *(PROFILE / "mods").glob("workflow-*")]:
        if not any(folder in p.parents for p in plan):
            continue
        directory(folder)
        for path in folder.rglob("*"):
            require(not path.is_symlink(), f"Unexpected link at {path}")
            if path.is_dir() or path in plan:
                continue
            if folder.parent == PROFILE / "mods" and path.parent == folder and path.name in ("gpui-kit.d.ts", "jsconfig.json"):
                continue
            raise ValueError(f"Unmanaged file at {path}")
    return count


def profiles(plan, use_status):
    found = []
    for path in sorted(HOME.iterdir()):
        if not re.fullmatch(r"\.(claude|codex|grok)(-[a-zA-Z0-9_-]{1,32})?", path.name):
            continue
        if path.is_symlink() or not path.is_dir() or path.name == ".claude-sessions":
            continue
        if "-" in path.name and not any((path / n).exists() for n in ("projects", "sessions", "settings.json", "config.toml")):
            continue
        found.append(path)
    print("Profile folders detected:", len(found))
    print("Agent CLIs:", ", ".join(n for n in ("claude", "codex", "grok", "opencode") if shutil.which(n)) or "none detected")
    if not use_status:
        return
    folder = HOME / ".claude"
    directory(folder)
    cfg = folder / "settings.json"
    if folder.exists() and any(p.name != "skills" for p in folder.iterdir()):
        print("Keeping existing Claude profile. See FULL-SETUP.md for the status adapter.")
        return
    command = {"type": "command", "command": '"$HOME/.local/bin/workflow-status" claude'}
    plan[cfg] = (json.dumps({"statusLine": command}, indent=2) + "\n").encode()


def connect_project(plan, workspace):
    config = HOME / ".config/chain"
    directory(config)
    if any(os.path.lexists(config / name) for name in ("areas.json", "setups.json")):
        print("Keeping existing Chain scope. Check this folder in Accounts and team.")
        return
    scope = {"default": False, "sets": [], "folders": [{"path": str(workspace.parent), "set": None}]}
    plan[config / "areas.json"] = (json.dumps(scope, ensure_ascii=False, indent=2) + "\n").encode()


def dependencies():
    for name in ("herdr-app", "hc", "git", "perl"):
        require(shutil.which(name), f"Missing {name}. Install Herdr, hc and Command Line Tools first.")
    missing = [v for k, v in TOOLS.items() if not shutil.which(k)]
    if not shutil.which("python3") or subprocess.call(["python3", "-I", "-S", "-B", "-c",
        "import sys;sys.exit(sys.version_info < (3, 11))"]):
        missing.append("python")
    if "node" not in missing:
        version = subprocess.check_output(["node", "--version"], text=True).strip()
        require(int(version.lstrip("v").split(".")[0]) >= 18, "Node.js 18+ required")
    return missing


def runtime_hash(path):
    h = hashlib.sha256()
    for entry in sorted(path.rglob("*")):
        if entry == path / "workflow.json":
            continue
        if entry.is_symlink():
            value = "link:" + os.readlink(entry)
        elif entry.is_file():
            value = digest(entry.read_bytes())
        else:
            require(entry.is_dir(), "Invalid runtime entry")
            continue
        h.update(f"{entry.relative_to(path)}\0{value}\0".encode())
    return h.hexdigest()


def runtime(lock, install, offline):
    build, packages = lock.split(b"# Telegram dependencies\n", 1)
    target = KIT / "runtime"
    directory(target)
    if target.exists():
        receipt = json.loads(regular(target / "workflow.json"))
        require(receipt == {"lock": digest(lock), "tree": runtime_hash(target)}
                and os.access(target / "bin/python", os.X_OK), f"Runtime conflict at {target}")
        return
    if not install:
        print("New Python 3.12 environment with pinned Telegram dependencies")
        return
    directory(KIT, create=True)
    env = {k: os.environ[k] for k in ("PATH", "HOME", "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR") if k in os.environ}
    if offline:
        env.update(UV_OFFLINE="1", UV_PYTHON_DOWNLOADS="never")
    with tempfile.TemporaryDirectory(dir=KIT) as temp:
        staging = Path(temp) / "runtime"
        req = Path(temp) / "requirements.txt"
        build_req = Path(temp) / "build.txt"
        build_req.write_bytes(build)
        req.write_bytes(packages)
        def run(*args):
            subprocess.run(["uv", "--no-config", *args], env=env, cwd=temp, check=True)
        run("venv", "--relocatable", "--python", "3.12", str(staging))
        python = staging / "bin/python"
        pip = ("pip", "install", "--link-mode", "copy", "--require-hashes", "--python", str(python))
        run(*pip, "--only-binary", ":all:", "-r", str(build_req))
        run(*pip, "--no-build-isolation", "-r", str(req))
        subprocess.run([python, "-I", "-B", "-c",
                        "import sys,telethon;sys.exit(sys.version_info[:2]!=(3,12) or telethon.__version__!='1.45.0')"],
                       cwd=temp, env=env, check=True)
        (staging / "workflow.json").write_text(json.dumps({"lock": digest(lock), "tree": runtime_hash(staging)}))
        require(not os.path.lexists(target), f"Concurrent install at {target}")
        staging.rename(target)


def project_dir(value):
    path = Path(value).absolute()
    require(path.is_dir() and path.resolve() == path and path != HOME and HOME in path.parents
            and path.stat().st_uid == os.getuid(), "Use a project folder under your home without links")
    for cloud in ("Mobile Documents", "CloudStorage"):
        require(HOME / "Library" / cloud not in (path, *path.parents), "Use a local project outside cloud storage")
    for p in (path, *path.parents):
        require(not os.path.lexists(p / ".git") and not ((p / "HEAD").exists() and (p / "objects").exists()),
                "Choose the enclosing project folder outside Git")
    require(str(path).isprintable(), "Use a printable project path")
    directory(path / ".herdr-workflow")
    for marker in (".git", "HEAD"):
        require(not os.path.lexists(path / ".herdr-workflow" / marker), "Keep project storage outside Git")
    if (path / ".herdr-workflow").exists():
        require(stat.S_IMODE((path / ".herdr-workflow").stat().st_mode) == 0o700, "The project workspace must be private")
    return path / ".herdr-workflow"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="inspect only (default)")
    mode.add_argument("--install", action="store_true", help="create missing files and install Python dependencies")
    parser.add_argument("--offline", action="store_true", help="use Python and uv cache already on this Mac")
    parser.add_argument("--brew", action="store_true", help="allow Homebrew to install missing tools")
    parser.add_argument("--editors", action="store_true", help="include lazygit, its Git guard and micro settings")
    parser.add_argument("--status", action="store_true", help="configure the status line only in a fresh default Claude profile")
    parser.add_argument("--project", help="prepare a private workspace and connect this folder in a new Chain profile")
    args = parser.parse_args()
    require(os.getuid() == os.geteuid() != 0 and HOME.is_absolute() and HOME.resolve() == HOME and
            HOME.stat().st_uid == os.getuid(), "Run as the owner of the home directory, without sudo")
    require(os.environ.get("HERDR_APP_HOME") in (None, "", str(PROFILE)), "Use the default local Herdr profile")
    require(not (args.offline and args.brew), "Choose either --offline or --brew")
    os.umask(0o077)
    inventory = verified()
    if args.editors:
        TOOLS.update(lazygit="lazygit", micro="micro")
    plan = files(inventory, args.editors)
    workspace = project_dir(args.project) if args.project else None
    if workspace:
        connect_project(plan, workspace)
    profiles(plan, args.status)
    count = preflight(plan)
    lock = inventory["full/requirements.txt"]
    runtime(lock, False, args.offline)
    missing = dependencies()
    print(f"{count} new files, {len(plan) - count} identical.")
    def display(path):
        return "~/" + str(path.relative_to(HOME))
    targets = [PROFILE / "layouts/herdr-workflow.json", PROFILE / "mods/workflow-*", KIT, BIN / "chain",
               BIN / "workflow-chat", BIN / "workflow-status", SKILLS, HOME / ".claude/skills"]
    if args.editors:
        targets.extend([LAZY, HOME / ".config/micro/settings.json"])
    for extra in [HOME / ".claude/settings.json", HOME / ".config/chain/areas.json"]:
        if extra in plan:
            targets.append(extra)
    print("Install locations:", ", ".join(map(display, targets)))
    if workspace:
        print("Project storage: .herdr-workflow under the selected folder")
    directory(KIT / "pending")
    apple_node = "/opt/homebrew/bin/node"
    if args.editors and not os.access(apple_node, os.X_OK):
        require("node" in missing and Path("/opt/homebrew/bin").is_dir(),
                f"The Git panel needs Node at {apple_node}")
    if missing:
        print("Missing tools: " + ", ".join(missing))
        if args.install and args.brew:
            require(shutil.which("brew"), "Install Homebrew first or provide the missing programs")
            subprocess.run(["brew", "install", *missing], check=True)
            missing = dependencies()
        require(not missing, "Install the listed tools or use --install --brew")
    if args.editors:
        require(os.access(apple_node, os.X_OK), f"The Git panel needs Node at {apple_node}")
    if not args.install:
        print("Check only. Use sh setup.sh --install to apply.")
        return
    runtime(lock, True, args.offline)
    if workspace:
        directory(workspace, create=True)
    for path, data in sorted(plan.items(), key=lambda item: (item[0].suffix == ".json", item[0].parent == PROFILE / "layouts")):
        put(path, data, executable(path))
    require(preflight(plan) == 0, "Installation incomplete")
    print("Installed. Select herdr-workflow in Herdr. Open Accounts and team to connect a project.")
    print("For Telegram, run ~/.local/bin/workflow-chat setup in a private Terminal. See FULL-SETUP.md.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"Setup stopped: {error}")
