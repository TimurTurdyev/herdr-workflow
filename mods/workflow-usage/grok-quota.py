import calendar
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time


WEEK_MS = 7 * 86400 * 1000
SAME_RESET_MS = 3600 * 1000
KEPT = 400


class Unavailable(Exception):
    pass


# The readings of the sample's week as [at, pct], the sample last: another week's are dropped.
def week_samples(previous, sample):
    old = previous.get("sample") if isinstance(previous, dict) else None
    kept = []
    if isinstance(old, dict) and isinstance(old.get("reset"), int) and abs(old["reset"] - sample["reset"]) <= SAME_RESET_MS:
        listed = previous.get("samples")
        if not isinstance(listed, list):
            listed = [[old.get("at"), old.get("pct")]]
        for x in listed:
            if not (isinstance(x, list) and len(x) == 2 and all(type(v) is int for v in x)):
                continue
            if sample["reset"] - WEEK_MS < x[0] < sample["at"] and 0 <= x[1] <= 100:
                kept.append(x)
    kept.sort()
    return (kept + [[sample["at"], sample["pct"]]])[-KEPT:]


def reading(screen, now):
    block = re.search(
        r"Weekly limit \([^()\n]+\)[^\n]*\n[^\n]*\n"
        r"[^\n]*?[█░]+\s+(\d{1,3})%[^\n]*\n[^\n]*?"
        r"Resets:\s*([A-Za-z]+) (\d{1,2}), (\d{1,2}):(\d{2})\b", screen)
    if not block:
        return None
    pct, month, day, hour, minute = block.groups()
    if month not in calendar.month_name or int(pct) > 100:
        return None
    for year in (now.year, now.year + 1):
        try:
            reset = dt.datetime(year, list(calendar.month_name).index(month), int(day), int(hour), int(minute))
        except ValueError:
            continue
        if 0 < reset.timestamp() - now.timestamp() <= 7 * 86400 + 60:
            return dict(pct=int(pct), reset=int(reset.timestamp() * 1000), at=int(now.timestamp() * 1000))
    return None


def binary(name, locations):
    for path in [shutil.which(name), *locations]:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return str(path)
    raise Unavailable(f"Не найден {name}")


def pane(grok, lease):
    stopping = False

    def stop(_signal, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGHUP, stop)
    signal.signal(signal.SIGTERM, stop)
    with lease.open() as gate:
        fcntl.flock(gate, fcntl.LOCK_SH)
        if stopping or not lease.exists():
            return
        child = subprocess.Popen([grok, "--no-memory", "--no-subagents", "--fullscreen"])
        try:
            while not stopping and lease.exists() and child.poll() is None:
                time.sleep(0.08)
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


def focused_input(screen, cursor, typed):
    if not re.fullmatch(r"1 \d+ \d+", cursor):
        return False
    _, x, y = map(int, cursor.split())
    lines = screen.splitlines()
    if y >= len(lines) or re.search(r"[┌┐└┘]|(?i:confirm|\byes\b|\bsign in\b|do you trust)", screen):
        return False
    field = re.fullmatch(r"( *│ +❯ )" + re.escape(typed) + r" *│ *", lines[y])
    if not field or x != len(field[1]) + len(typed):
        return False
    if not typed:
        return "Grok Build" in screen
    # Grok keeps the selection three rows above the input cursor, with both borders in between.
    return (y >= 3 and re.fullmatch(r" *❯ /usage +View usage *", lines[y-3]) is not None
            and screen.count("❯") == 2)


def measure(grok, tmux, timeout=15):
    with tempfile.TemporaryDirectory(prefix="grok-quota-", dir="/tmp") as tmp:
        base = [tmux, "-S", tmp + "/socket", "-f", "/dev/null"]
        env = dict(os.environ, TERM="xterm-256color")
        env.pop("TMUX", None)

        def command(*args):
            return subprocess.run(base + list(args), env=env, capture_output=True,
                                  text=True, errors="replace", timeout=2)

        # The private server exits if the control client's pipe closes, even if this reader is killed.
        lease = Path(tmp) / "running"
        gate = lease.open("w")
        client = subprocess.Popen(base + ["-C", "new-session", "-s", "quota", sys.executable,
                                  str(Path(__file__).resolve()), "--pane", grok, str(lease),
                                  ";", "set-option", "-s", "exit-unattached", "on"],
                                  env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL)
        try:
            phase = "prompt"
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and client.poll() is None:
                pane = command("capture-pane", "-p", "-t", "quota:0.0")
                screen = pane.stdout
                if re.search(r"(?i)session creation failed|sign in to grok|log in to grok|trust this (?:folder|directory|workspace)|do you trust", screen):
                    raise Unavailable("Grok требует входа, доверия или не смог открыть сессию")
                cursor = command("display-message", "-p", "-t", "quota:0.0",
                                 "#{cursor_flag} #{cursor_x} #{cursor_y}").stdout.strip()
                if phase == "prompt" and focused_input(screen, cursor, ""):
                    command("send-keys", "-t", "quota:0.0", "-l", "/usage")
                    phase = "menu"
                elif phase == "menu" and focused_input(screen, cursor, "/usage"):
                    command("send-keys", "-t", "quota:0.0", "Enter")
                    phase = "limit"
                elif phase == "limit" and "Usage limit" in screen:
                    sample = reading(screen, dt.datetime.now())
                    if sample:
                        return sample
                time.sleep(0.12)
            raise Unavailable("Grok закрылся или не показал недельный лимит вовремя")
        finally:
            with gate:
                lease.unlink(missing_ok=True)
                fcntl.flock(gate, fcntl.LOCK_EX)
            client.stdin.close()
            try:
                client.wait(timeout=2)
            except subprocess.TimeoutExpired:
                command("kill-server")
                client.wait(timeout=2)


def main():
    directory = Path(sys.argv[1])
    with (directory / "grok-quota.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"busy": True}
        cache = directory / "grok-quota.json"
        try:
            previous = json.loads(cache.read_text())
        except (OSError, ValueError):
            previous = {}
        if not isinstance(previous, dict):
            previous = {}
        try:
            grok = binary("grok", [Path.home() / ".grok/bin/grok"])
            tmux = binary("tmux", ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux"])
            sample = measure(grok, tmux)
            report = {"sample": sample, "samples": week_samples(previous, sample)}
        except (Unavailable, OSError, subprocess.SubprocessError) as error:
            report = {"sample": previous.get("sample"), "error": str(error)}
            if isinstance(previous.get("samples"), list):
                report["samples"] = previous["samples"]
        report["checked"] = int(time.time() * 1000)
        with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as out:
            json.dump(report, out, ensure_ascii=False)
        os.replace(out.name, cache)
        return report


def cancel(_signal, _frame):
    raise Unavailable("Замер отменен")


if __name__ == "__main__":
    if sys.argv[1] == "--pane":
        pane(sys.argv[2], Path(sys.argv[3]))
        sys.exit(0)
    signal.signal(signal.SIGTERM, cancel)
    try:
        result = main()
    except (Unavailable, OSError, subprocess.SubprocessError) as error:
        result = {"error": str(error)}
    print(json.dumps(result, ensure_ascii=False))
