import json
import os
from pathlib import Path
import subprocess
import tempfile
from time import monotonic
from types import SimpleNamespace

import desktop
from chat import existing_archive
from inbox import Changed, attachment, number, validate_page
from project import MIB, plain
from project_link import require


PICK = r"""
const app = Application.currentApplication();
app.includeStandardAdditions = true;
function run() {
    try {
        const files = app.chooseFile({withPrompt: "Выберите один или несколько result.json из Telegram Desktop",
                                      multipleSelectionsAllowed: true, ofType: ["public.json"]});
        const r = app.displayDialog("Ваш числовой ID аккаунта Telegram (personal_information.user_id в полной выгрузке Desktop). Не вводите телефон, ключ или код входа.", {
            defaultAnswer: "", withTitle: "Telegram - проверка выгрузки",
            buttons: ["Отмена", "Проверить"], cancelButton: 1, defaultButton: 2, givingUpAfter: 90
        });
        if (r.gaveUp || r.buttonReturned !== "Проверить") return "null";
        return JSON.stringify({account: r.textReturned.trim(), files: files.map(f => f.toString())});
    } catch (e) {
        if (e.errorNumber === -128) return "null";
        throw e;
    }
}
"""

CONFIRM = r"""
ObjC.import('Foundation');
function run() {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const prompt = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
    const app = Application.currentApplication();
    app.includeStandardAdditions = true;
    try {
        const r = app.displayDialog(prompt, {withTitle: "Telegram - импорт",
            buttons: ["Отмена", "Импортировать"], cancelButton: 1, defaultButton: 1, givingUpAfter: 90});
        return (!r.gaveUp && r.buttonReturned === "Импортировать") ? "true" : "false";
    } catch (e) {
        if (e.errorNumber === -128) return "false";
        throw e;
    }
}
"""


def dialog(script, prompt=""):
    result = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", script],
                            input=prompt.encode(), capture_output=True, timeout=180, check=True)
    return json.loads(result.stdout)


class ImportTooLong(Exception):
    pass


def import_ui(folder, key, name, tag):
    try:
        return review_import(folder, key, name, tag)
    except subprocess.TimeoutExpired:
        return 6
    except ImportTooLong:
        return 10


def review_import(folder, key, name, tag):
    deadline = monotonic() + 540
    with desktop.database(folder, False) as (db, _, _):
        validate_page(folder, key, tag, db)
    picked = dialog(PICK)
    if picked is None:
        return 6
    files = [Path(p) for p in picked["files"]]
    require(files and all(p.is_absolute() and p.suffix.lower() == ".json" for p in files))
    account = desktop.positive(picked["account"])
    args = SimpleNamespace(account_id=account, files=files, quota_mib=4096, apply=False)
    approved = None

    def verify(db, snapshot):
        nonlocal approved
        validate_page(folder, key, tag, db)
        if not args.apply:
            approved = snapshot
        elif snapshot is not None:
            if snapshot != approved:
                raise Changed()
            if monotonic() + scan >= deadline:
                raise ImportTooLong()

    started = monotonic()
    report = desktop.ingest(key, folder, args, verify=verify)
    # Reserve time for a second scan and copying files before the host stops waiting.
    scan = monotonic() - started
    if monotonic() + 2 * scan >= deadline:
        raise ImportTooLong()
    require(approved is not None)
    media = report["blobs"]
    root = str(Path.cwd())
    require(root.isprintable())
    prompt = (f"Проект {root}\nЧат {name}, аккаунт {account}\n\n"
              f"Выгрузок {len(files)}, уникальных сообщений {report['unique']}, новых {report['new']}.\n"
              f"Совпало по ID {report['overlap']}, расхождений {len(report['conflict_ids'])}.\n"
              f"Новых файлов {media['new']} ({media['bytes_needed'] / MIB:.1f} МиБ), "
              f"отсутствуют у {len(report['missing_file_ids'])} сообщений.\n\n"
              "Добавить в местную копию? Сообщения из Telegram сохранят приоритет.")
    if dialog(CONFIRM, prompt) is not True:
        return 6
    if monotonic() + 2 * scan >= deadline:
        raise ImportTooLong()
    args.apply = True
    desktop.ingest(key, folder, args, verify=verify)
    return 0


def format_of(data):
    for signature, extension in ((b"%PDF-", ".pdf"), (b"\x89PNG\r\n\x1a\n", ".png"),
                                 (b"\xff\xd8\xff", ".jpg"), (b"GIF87a", ".gif"), (b"GIF89a", ".gif")):
        if data.startswith(signature):
            return extension
    return None


def show(action, path, extension):
    if not extension:
        argv = ["/usr/bin/open", "-R", path]
    elif action == "preview":
        argv = ["/usr/bin/qlmanage", "-p", path]
    else:
        bundle = "com.apple.TextEdit" if extension == ".txt" else "com.apple.Preview"
        argv = ["/usr/bin/open", "-n", "-W", "-b", bundle, path]
    try:
        subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=480)
    except subprocess.TimeoutExpired:
        # The viewer can stay open longer than the wait for it to close.
        if not extension:
            raise
    return 0 if extension else 8


def open_attachment(action, folder, key, tag, mid):
    with tempfile.TemporaryDirectory(prefix="workflow-preview-") as tmp:
        with desktop.database(folder, False) as (db, extended, _):
            validate_page(folder, key, tag, db)
            file, state = attachment(desktop.merged_row(db, extended, mid), folder)
            require(state == "ready")
            digest, size = file["sha256"], file["size"]
            blob = folder / (digest + ".blob")
            require(plain(blob).st_size == size)
            with desktop.source_file((folder, folder.lstat()), blob.name) as (fp, length):
                require(length == size)
                ext = format_of(fp.read(16))
                if not ext and file.get("name", "").lower().endswith(".txt") and length <= 2*MIB:
                    fp.seek(0)
                    raw = fp.read()
                    try:
                        text = raw.decode("utf-8-sig")
                        if all(c.isprintable() or c in "\n\r\t" for c in text) and not text.lstrip().startswith(("<", "{\\")):
                            ext = ".txt"
                    except UnicodeError:
                        pass
                fp.seek(0)
                if ext:
                    path = Path(tmp) / ("attachment" + ext)
                    with path.open("xb") as copy:
                        require(desktop.digest_file(fp, length, copy) == digest)
                    path.chmod(0o400)
                else:
                    require(desktop.digest_file(fp, length) == digest)
                    path = blob
            validate_page(folder, key, tag, db)
        return show(action, path, ext)


def act(action, folder, key, name, tag, rest):
    os.umask(0o077)
    existing_archive(folder)
    if action == "import-ui":
        require(not rest)
        return import_ui(folder, key, name, tag)
    require(action in ("open-file", "preview"))
    mid, = rest
    return open_attachment(action, folder, key, tag, number(mid))
