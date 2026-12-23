"""Forward status line measurements without retaining the input."""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile
import time

sys.path.insert(0, str(Path.home() / ".config/herdr-app/mods/workflow-context"))
from status_sample import profile_name, publish, reading


def save_limits(sample):
    root = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    if not profile_name("claude", root) or root.resolve() != root or not root.is_dir():
        return
    folder = root / "statusline"
    folder.mkdir(mode=0o700, exist_ok=True)
    if folder.is_symlink() or folder.stat().st_uid != os.getuid():
        return
    values = {"writer": "workflow-status"}
    for field, key in (("short", "fiveHour"), ("week", "sevenDay")):
        row = sample.get(field)
        if row and row["reset"] > time.time() * 1000:
            values[key] = row["pct"]
            values[key + "Resets"] = row["reset"]
    if len(values) == 1:
        return
    cache = folder / ".usage-cache.json"
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        if os.path.lexists(cache):
            if cache.is_symlink() or not cache.is_file() or cache.stat().st_size > 2048:
                return
            old = json.loads(cache.read_text())
            if not isinstance(old, dict) or old.get("writer") != values["writer"]:
                return
        with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False) as out:
            try:
                json.dump(values, out, allow_nan=False)
                out.close()
                os.replace(out.name, cache)
            finally:
                Path(out.name).unlink(missing_ok=True)
    finally:
        os.close(fd)


def main():
    if sys.argv[1:] not in (["claude"], ["grok"]):
        sys.exit("Usage: workflow-status claude|grok")
    kind = sys.argv[1]
    data = json.loads(sys.stdin.buffer.read(1048576))
    if not isinstance(data, dict):
        return
    sample = reading(kind, data)
    if kind == "claude":
        save_limits(sample)
    address = os.environ.get("HC_TERMINAL_ID")
    if address and publish(kind, address, data):
        return
    parts = []
    if sample.get("percent") is not None:
        parts.append(f'Context {sample["percent"]:.0f}% used')
    for field, label in (("short", "5h"), ("week", "Week")):
        if sample.get(field):
            parts.append(f'{label} {sample[field]["pct"]:.0f}% used')
    if parts:
        print(" | ".join(parts))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, ValueError, TypeError, RecursionError):
        pass
