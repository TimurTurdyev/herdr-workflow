import { View, div } from "gpui-kit";
import { checking, closeOverlay, exec, hc, home, notify, panes, props, run, shared, spaces, theme } from "herdr";
import { chosen, language, settle } from "./i18n.js";

const say = (ru, en) => language() === "ru" ? ru : en;
const problems = {
  private: ["Сначала включите показ имен.", "Show names first."],
  remote: ["Выберите локальное пространство проекта.", "Choose a local project space."],
  folder: ["Не удалось определить корень проекта. Проверьте папку и обновите workflow-chat.", "Could not determine the project root. Check the folder and update workflow-chat."],
  ambiguous: ["В пространстве несколько проектов. Откройте нужный проект в отдельном пространстве.", "This space contains several projects. Open the intended project in its own space."],
  missing: ["Проверьте установку workflow-chat в ~/.local/bin.", "Check the workflow-chat installation in ~/.local/bin."],
  changed: ["Пространство изменилось. Вызовите Telegram снова.", "The space changed. Open Telegram again."],
  failed: ["Не удалось запустить workflow-chat menu. Проверьте установку и вкладки.", "Could not launch workflow-chat menu. Check the installation and tabs."],
};

const validDir = dir => typeof dir === "string" && dir.startsWith("/") && dir !== "/" && dir !== home()
  && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(dir);

function context() {
  if (shared("names.hidden") === true) return { error: "private" };
  const space = spaces().find(s => s.active);
  if (!space || space.machine !== null) return { error: "remote" };
  const tabs = new Set(space.tabs.map(t => t.id));
  const dirs = [...new Set(panes().filter(p => p.terminal && tabs.has(p.tab)).map(p => p.cwd))];
  if (!dirs.length || !dirs.every(validDir)) return { error: "folder" };
  return { space: space.id, tab: space.tabs.find(t => t.active)?.id, dirs: dirs.sort() };
}

async function test(args) {
  const result = await exec("/bin/test", args, { cwd: "/", timeout: 3000 });
  if (result.code !== 0 && result.code !== 1) throw Error();
  return result.code === 0;
}

async function projectRoot(tool, cwd) {
  const result = await exec(tool, ["root"], { cwd, timeout: 5000 });
  if (result.code !== 0 || !result.stdout.endsWith("\n")) return null;
  const dir = result.stdout.slice(0, -1);
  if (!validDir(dir) || dir.slice(1).split("/").some(part => !part || part === "." || part === "..")) return null;
  return dir;
}

export default class TelegramMenu extends View {
  init(_p, cx) {
    this.overlay = props()?.overlay;
    if (checking() || !this.overlay) return;
    const start = context();
    if (start.error !== "private" && !chosen()) settle(cx);
    cx.spawn(async cx => this.launch(start, cx));
  }

  close() { this.closed = true; }

  dismiss() {
    if (!this.closed && this.overlay) closeOverlay(this.overlay);
  }

  fail(key) {
    if (this.closed) return;
    notify({ title: "Telegram", body: say(...problems[key]), level: "error" });
    this.dismiss();
  }

  async launch(start, cx) {
    if (start.error) return this.fail(start.error);
    const current = () => !this.closed && JSON.stringify(context()) === JSON.stringify(start);
    if (!current()) return this.fail("changed");
    const tool = home() + "/.local/bin/workflow-chat";
    try {
      if (!await test(["-f", tool, "-a", "-x", tool])) return this.fail("missing");
    } catch { return this.fail("missing"); }
    if (!current()) return this.fail("changed");
    let roots;
    try { roots = await Promise.all(start.dirs.map(dir => projectRoot(tool, dir))); }
    catch { return this.fail("folder"); }
    if (!current()) return this.fail("changed");
    if (roots.some(root => !root)) return this.fail("folder");
    if (new Set(roots).size !== 1) return this.fail("ambiguous");
    try {
      const tab = "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
      const result = await hc(["run", "--bg", "--json", "--no-parent", "--keep", "--cwd", roots[0],
        "--label", "herdr.space=" + start.space, "--label", "herdr.tab=" + tab, "--", tool, "menu"]);
      if (result.code !== 0) return this.fail("failed");
      const appeared = () => spaces().find(s => s.id === start.space)?.tabs.some(t => t.id === tab);
      for (let waited = 0; !this.closed && !appeared() && waited < 5000; waited += 50) await cx.sleep(50);
      if (this.closed) return;
      if (!appeared()) return this.fail("failed");
      this.dismiss();
      const active = spaces().find(s => s.active);
      if (shared("names.hidden") !== true && active?.id === start.space) {
        run("tab.rename", { id: tab, name: say("Управление Telegram", "Manage Telegram") });
        if (active.tabs.find(t => t.active)?.id === start.tab) run("tab.select", { id: tab });
      }
    } catch { this.fail("failed"); }
  }

  render() {
    return div().w_full().p(16).text_color(theme().foreground).child(say("Открываю Telegram...", "Opening Telegram..."));
  }
}
