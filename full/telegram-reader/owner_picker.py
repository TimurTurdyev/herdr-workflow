import asyncio
import json
import re

SCRIPT = """
ObjC.import('Foundation');
function run() {
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const p = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
    const app = Application.currentApplication();
    app.includeStandardAdditions = true;
    const target = p.project + '\\n' + p.name;
    const picked = app.chooseFromList(p.choices, {
        withTitle: 'Workflow - Telegram',
        withPrompt: target + '\\nВыберите один чат из первой страницы диалогов.',
        okButtonName: 'Дальше', cancelButtonName: 'Отмена'
    });
    if (!picked || picked.length !== 1) return '0';
    const index = p.choices.indexOf(picked[0]);
    if (index < 0) return '0';
    const ok = app.displayDialog(target + '\\n\\n' + picked[0] +
        '\\n\\nОткрыть доступ ко всей доступной истории и файлам до 256 МиБ каждый? ' +
        'Программы вашего профиля смогут читать и сохранять их до отзыва. Копии останутся. Отправка отключена.', {
        withTitle: 'Workflow - Telegram', buttons: ['Отмена', 'Подключить'], defaultButton: 1
    });
    return ok.buttonReturned === 'Подключить' ? String(index + 1) : '0';
}
"""


async def native(payload):
    p = await asyncio.create_subprocess_exec(
        "/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await asyncio.wait_for(p.communicate(json.dumps(payload).encode()), 150)
        if p.returncode:
            raise ValueError()
        return out.decode("ascii").rstrip("\n")
    finally:
        if p.returncode is None:
            try:
                p.kill()
            except ProcessLookupError:
                pass
            await p.wait()


async def choose(project_dir, name, chats, run=native):
    choices, ids = [], []
    for row in chats:
        cid = row["id"]
        if not re.fullmatch(r"-?[1-9][0-9]{0,18}", cid) or cid in ids:
            raise ValueError()
        title = "".join(c if c.isprintable() else " " for c in row["title"][:90])
        ids.append(cid)
        choices.append(f"{len(ids)}. [{cid}] {title}")
    if not choices or len(choices) > 100:
        return None
    answer = await run(dict(project=project_dir, name=name, choices=choices))
    if type(answer) is str and re.fullmatch(r"[1-9][0-9]{0,2}", answer) and int(answer) <= len(ids):
        return ids[int(answer) - 1]
    return None
