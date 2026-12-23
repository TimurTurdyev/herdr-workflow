import asyncio
import logging
import os
from pathlib import Path
import plistlib
import pwd
import resource
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import account
from access_book import Book, token
from login_key import Keychain
from project import outside_git, plain, private
from project_link import control, require

LABEL = "local.workflow.telegram-reader"
DOMAIN = f"gui/{os.getuid()}"
TARGET = DOMAIN + "/" + LABEL


def configuration():
    return plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": [sys.executable, "-I", "-S", "-B", str(HERE / "mac_service.py")],
        "WorkingDirectory": "/",
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 20,
        "LimitLoadToSessionType": "Aqua",
        "ProcessType": "Background",
    })


def descriptor(install=False):
    agents = Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library" / "LaunchAgents"
    if install:
        agents.mkdir(mode=0o700, exist_ok=True)
    require(agents.resolve() == agents and agents.is_dir() and agents.stat().st_uid == os.getuid())
    require(not agents.stat().st_mode & 0o022)
    path = agents / (LABEL + ".plist")
    raw = configuration()
    if install and not os.path.lexists(path):
        temp = agents / ("." + token())
        with temp.open("xb") as out:
            try:
                os.fchmod(out.fileno(), 0o600)
                out.write(raw)
                out.flush()
                os.fsync(out.fileno())
                os.link(temp, path)
            finally:
                temp.unlink(missing_ok=True)
    require(plain(path).st_size == len(raw) and path.read_bytes() == raw)
    return path


def launch(*args):
    return subprocess.run(["/bin/launchctl", *args], timeout=6, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def status():
    try:
        result = asyncio.run(control({"status": 1}, 2))["service"]
        require(result in ("ready", "busy", "locked", "expired"))
        return result
    except Exception:
        return "offline"


def start(path):
    if not launch("print", TARGET):
        require(launch("bootstrap", DOMAIN, str(path)))
    else:
        require(launch("kickstart", TARGET))
    for _ in range(35):
        state = status()
        if state != "offline":
            require(state in ("ready", "busy"))
            print("Служба готова. Terminal можно закрыть. Для управления запустите workflow-chat в папке проекта.")
            return
        time.sleep(0.25)
    raise ValueError()


def stop():
    if launch("print", TARGET):
        require(launch("bootout", TARGET))
    for _ in range(30):
        if not launch("print", TARGET) and status() == "offline":
            return
        time.sleep(0.2)
    raise ValueError()


async def setup(vault, book):
    keys = vault.read(interactive=True)
    if keys is None:
        from telethon.sessions import StringSession
        print("Откройте https://my.telegram.org/apps и войдите в Telegram.")
        print("В API development tools создайте приложение, если его еще нет.")
        print("Введите API ID и API hash здесь. Не отправляйте их, код входа и пароль в чат.")
        keys = account.app_keys()
        client = account.new_client(keys, True)
        saved = False
        try:
            await account.timed(client.connect())
            owner = await account.authorize(client)
            session = StringSession.save(client.session)
            require(session)
            keys = dict(keys, account=owner, session=session, login=token())
            vault.save(keys)
            saved = True
        finally:
            try:
                if not saved:
                    await account.end_session(client, False)
            finally:
                await account.close(client)
        print("Вход сохранен в Связке ключей.")
    else:
        print("Использую прежний вход из Связки ключей.")
    book.reset(keys["login"])


async def confirm():
    return account.visible("Введите YES: ") == "YES"


def manage(action):
    require(sys.platform == "darwin" and sys.version_info[:2] == (3, 12))
    book = Book()
    if action in ("setup", "forget"):
        account.environment(True)
        print("Служба запускается при входе в macOS. Доверяйте всем программам своего профиля.")
        if action == "setup":
            print("Сохранить вход в Связке ключей и запустить службу? Чаты выбираются отдельно.")
        else:
            print("Отключить все чаты, убрать автозапуск и удалить местный ключ? Копии останутся.")
            print("Завершите сеанс Local Reader в разделе Устройства в Telegram.")
        if not asyncio.run(confirm()):
            print("Отменено.")
            return
    if action == "setup":
        outside_git(book.root)
        private(book.root, True)
    with book.lock("manage.lock"):
        if action == "setup":
            if book.exists():
                book.read()
            asyncio.run(setup(Keychain(), book))
            path = descriptor(install=True)
            if launch("print", TARGET):
                stop()
            start(path)
        elif action == "start":
            require(book.exists())
            start(descriptor())
        elif action == "stop":
            descriptor()
            stop()
            print("Служба остановлена до следующего входа в macOS или команды start.")
        elif action == "forget":
            forget(Keychain(), book)


def forget(vault, book):
    stop()
    vault.forget()
    book.forget()
    path = book.root.parent / "Library" / "LaunchAgents" / (LABEL + ".plist")
    if os.path.lexists(path):
        try:
            descriptor().unlink()
        except (OSError, ValueError, RuntimeError):
            sys.exit("Вход удален, доступ к чатам отозван. Проверьте файл автозапуска и завершите сеанс в Telegram.")
    print("Вход удален с Mac. Завершите Local Reader в Устройствах Telegram.")


if __name__ == "__main__":
    try:
        require(sys.platform == "darwin" and sys.version_info[:2] == (3, 12))
        require(sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode)
        require(os.getuid() == os.geteuid() and os.getuid() != 0)
        os.umask(0o077)
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        logging.disable(logging.CRITICAL)
        sys.path.insert(1, str(Path(sys.executable).parent.parent / "lib" / "python3.12" / "site-packages"))
        from background import run
        asyncio.run(run())
    except (Exception, KeyboardInterrupt):
        sys.exit(1)
