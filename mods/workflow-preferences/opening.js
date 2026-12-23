// The File opening section of Workflow Settings: which app opens which file type, for all projects and in one
// project, and the user's own apps. What the rules mean and how a file is opened is open-with.js'.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { exec, focused, home, pickFiles, pickFolder, shared, spaces } from "herdr";
import * as op from "./open-with.js";
import * as alias from "./alias.js";

const plural = (n, one, few, many) => {
  const a = n % 100, b = n % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
};

const WORDS = {
  en: {
    intro: "A double click in Files, a jump from search and Open file in Git follow the rules. A single click is a quick look. Remote and unsaved files stay in Herdr.",
    all: "For all projects", project: "In a project", apps: "Apps",
    noRules: "No rules: every file opens in the Editor.",
    addRule: "Add rule", addException: "Add exception",
    pattern: ".php, Dockerfile or .env.*",
    patternHelp: ".php is a name's end, Dockerfile a whole name, * any text. Case doesn't matter, and the longer pattern wins.",
    opensIn: "Opens in", remove: "Remove rule", reset: "As for all projects",
    inherited: "all projects", own: "this project",
    noProjects: "No project on this computer is open.", pickProject: "Pick a project on this computer.", folder: "Other folder...", folderPrompt: "Project folder",
    projectHelp: "A project's exceptions come before the rules for all projects. They are kept in Herdr on this computer, never in the repository.",
    found: "Found on this computer", looking: "Looking for apps...", again: "Look again",
    noneFound: "None of the editors it knows is installed.",
    atLine: "opens at the line", noLine: "opens the file only",
    custom: "Your apps", noCustom: "A program of your own, with its arguments.", addApp: "Add app",
    name: "Name", path: "Program", choose: "Choose...", pickPrompt: "Program to open files with",
    args: "Arguments, one per line",
    argsHelp: "{file}, {line}, {column} and {project} are filled in; without {file} the file goes last. No shell is involved.",
    save: "Save", cancel: "Cancel", edit: "Edit", del: "Remove",
    sure: (n) => (n ? `Remove it and its ${n === 1 ? "rule" : `${n} rules`}?` : "Remove it?"),
    hidden: "Names are hidden: show them to add or edit an app.",
    notHere: "not on this computer",
    editor: "Editor", system: "Default app", removed: "Removed app", customN: (n) => `Custom app ${n}`,
    why: {
      empty: "Type a pattern.", slash: "No / in a pattern: it matches a name, not a path.", control: "No control characters.",
      long: "Up to 80 characters.", name: "Name: 1 to 40 characters.", path: "Program: an absolute path to a file.",
      args: "Up to 32 arguments.", bad: "This can't be kept.", runnable: "No program there, or it can't be run.",
    },
  },
  ru: {
    intro: "Двойной щелчок в Files, переход из поиска и Open file в Git учитывают правила. Один щелчок - быстрый просмотр. Удаленные и несохраненные файлы остаются в Herdr.",
    all: "Для всех проектов", project: "В проекте", apps: "Приложения",
    noRules: "Правил нет: все файлы открываются в редакторе.",
    addRule: "Добавить правило", addException: "Добавить исключение",
    pattern: ".php, Dockerfile или .env.*",
    patternHelp: ".php - конец имени, Dockerfile - имя целиком, * - любой текст. Регистр не важен, длинный шаблон главнее.",
    opensIn: "Открывать в", remove: "Убрать правило", reset: "Как для всех проектов",
    inherited: "все проекты", own: "этот проект",
    noProjects: "Нет открытого проекта на этом компьютере.", pickProject: "Выберите проект на этом компьютере.", folder: "Другая папка...", folderPrompt: "Папка проекта",
    projectHelp: "Исключения проекта главнее правил для всех проектов. Они хранятся в Herdr на этом компьютере, а не в репозитории.",
    found: "Найдены на этом компьютере", looking: "Ищу приложения...", again: "Искать снова",
    noneFound: "Знакомых редакторов не нашлось.",
    atLine: "открывает на строке", noLine: "открывает только файл",
    custom: "Свои приложения", noCustom: "Своя программа со своими аргументами.", addApp: "Добавить приложение",
    name: "Название", path: "Программа", choose: "Выбрать...", pickPrompt: "Программа для открытия файлов",
    args: "Аргументы, по одному в строке",
    argsHelp: "{file}, {line}, {column} и {project} подставляются; без {file} файл идет последним. Оболочка не участвует.",
    save: "Сохранить", cancel: "Отмена", edit: "Изменить", del: "Удалить",
    sure: (n) => (n ? `Удалить его и ${n === 1 ? "его правило" : `${n} ${plural(n, "правило", "правила", "правил")}`}?` : "Удалить?"),
    hidden: "Имена скрыты: чтобы добавить или изменить приложение, покажите их.",
    notHere: "нет на этом компьютере",
    editor: "Редактор", system: "Приложение по умолчанию", removed: "Удаленное приложение", customN: (n) => `Свое приложение ${n}`,
    why: {
      empty: "Введите шаблон.", slash: "Без / в шаблоне: он сравнивается с именем, а не с путем.", control: "Без управляющих символов.",
      long: "Не длиннее 80 символов.", name: "Название: от 1 до 40 символов.", path: "Программа: полный путь к файлу.",
      args: "Не больше 32 аргументов.", bad: "Так сохранить нельзя.", runnable: "Программы там нет, или ее нельзя запустить.",
    },
  },
};

const NONE = "#00000000";
const baseName = (p) => p.replace(/\/+$/, "").slice(p.replace(/\/+$/, "").lastIndexOf("/") + 1) || p;
const trim = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const hiding = () => shared("names.hidden") === true;

export class Opening {
  constructor() {
    this.apps = null;
    this.started = false;
    // The open form: { kind: "target", root, pattern } | { kind: "add", root, input, why }
    // | { kind: "app", id, name, path, args, why, busy } | { kind: "drop", id }.
    this.form = null;
    this.root = null;
    this.extra = [];
    this.focusBack = null;
  }

  close() {
    this.drop();
  }

  // Esc closes the form first, then the dialog; a form kept out of sight doesn't hold Esc.
  key(e, cx) {
    if (e.key !== "escape" || !this.form) return false;
    const seen = !(this.form.kind === "app" && hiding());
    this.shut(cx);
    return seen;
  }

  drop() {
    const f = this.form;
    this.form = null;
    for (const s of [f?.input, f?.name, f?.path, f?.args]) s?.release();
  }

  shut(cx) {
    this.drop();
    this.focusBack?.();
    cx.notify();
  }

  // A project's form pins that project, so a change of the focused space doesn't move the draft.
  open(form, cx) {
    this.drop();
    this.form = form;
    if (form.root) this.root = form.root;
    cx.notify();
  }

  // Another project: its draft is dropped, never saved into the new one.
  goTo(root, cx) {
    this.root = root;
    if (this.form?.root && this.form.root !== root) this.shut(cx); else cx.notify();
  }

  look(cx, fresh) {
    this.started = true;
    if (fresh) this.apps = null;
    cx.spawn(async (cx) => {
      try { this.apps = await op.detect(fresh); } catch { this.apps = []; }
      cx.notify();
    });
  }

  save(next) {
    op.write(next);
  }

  // ---- What things are called

  label(w, state, target) {
    if (target === op.BUILTIN) return { text: w.editor };
    if (target === op.SYSTEM) return { text: w.system };
    if (target.startsWith("app:")) {
      const id = target.slice(4), app = this.apps?.find((a) => a.id === id);
      const known = op.CATALOG.find((a) => a.id === id)?.label ?? id;
      return { text: app?.label ?? known, missing: this.apps !== null && !app };
    }
    const i = state.custom.findIndex((c) => `custom:${c.id}` === target);
    if (i < 0) return { text: w.removed, missing: true };
    return { text: hiding() ? w.customN(i + 1) : state.custom[i].name };
  }

  targets(w, state) {
    return [
      { target: op.BUILTIN, text: w.editor },
      { target: op.SYSTEM, text: w.system },
      ...(this.apps ?? []).map((a) => ({ target: `app:${a.id}`, text: a.label })),
      ...state.custom.map((c, i) => ({ target: `custom:${c.id}`, text: hiding() ? w.customN(i + 1) : c.name })),
    ];
  }

  projects(state) {
    const list = [];
    const add = (root, name) => {
      const r = trim(root);
      if (r && r !== trim(home()) && r !== "/" && !list.some((x) => x.root === r)) list.push({ root: r, name: name ?? baseName(r) });
    };
    for (const s of spaces() ?? []) if (!s.machine && s.folder) add(s.folder, s.name);
    for (const p of state.projects) add(p.root, null);
    for (const r of this.extra) add(r, null);
    return list;
  }

  chosen(list) {
    if (this.root && list.some((p) => p.root === this.root)) return this.root;
    const id = focused()?.space, here = (spaces() ?? []).find((s) => s.id === id && !s.machine && s.folder);
    const r = here ? trim(here.folder) : null;
    return list.some((p) => p.root === r) ? r : null;
  }

  // ---- Pieces

  card(t, rows) {
    return v_flex().w_full().rounded(11).border_1().border_color(t.border).bg(t.surface)
      .children(rows.map((r, i) => (i ? r.border_t(1).border_color(t.border) : r)));
  }

  heading(t, text, end) {
    return h_flex().w_full().px(2).gap(8).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(text))
      .when(Boolean(end), (el) => el.child(end));
  }

  caption(t, text, color = t.muted) {
    return div().px(2).text_size(12).line_height("17px").text_color(color).child(text);
  }

  button(t, id, text, run, { strong = false, danger = false } = {}) {
    return h_flex().id(id).h(28).px(10).flex_none().items_center().rounded(7).text_size(12.5).cursor_pointer()
      .bg(strong ? t.solid : t.raised).text_color(strong ? t.solid_foreground : danger ? t.blocked : t.foreground)
      .hover((s) => s.bg(strong ? t.accent : t.hover))
      .on_click((_e, cx) => run(cx)).child(text);
  }

  link(t, id, text, run) {
    return div().id(id).flex_none().text_size(12).text_color(t.accent).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => run(cx)).child(text);
  }

  field(t, el, bad) {
    return div().w_full().rounded(6).border_1().border_color(bad ? t.blocked : t.border).bg(t.background).px(8).py(5).child(el);
  }

  chip(t, id, text, on, run, color) {
    return h_flex().id(id).h(26).px(9).items_center().rounded(7).border_1().text_size(12.5).cursor_pointer()
      .border_color(on ? t.accent : t.border).bg(on ? t.raised : NONE).text_color(color ?? (on ? t.foreground : t.muted))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => run(cx)).child(text);
  }

  // Where a pattern opens: a chip per target; in a project, also back to the rule for all projects.
  choices(t, w, state, key, current, pick, extra) {
    return h_flex().w_full().flex_wrap().gap(6)
      .children(this.targets(w, state).map((x, i) => this.chip(t, `op-${key}-t${i}`, x.text, x.target === current, (cx) => pick(x.target, cx))))
      .when(this.apps === null, (el) => el.child(h_flex().h(26).items_center().text_size(12).text_color(t.dim).child(w.looking)))
      .when(Boolean(extra), (el) => el.children(extra));
  }

  // ---- Rules: for all projects (root null) or one project's exceptions

  ruleRow(t, w, state, key, root, pattern, target, own) {
    const shown = this.label(w, state, target);
    const open = this.form?.kind === "target" && this.form.root === root && this.form.pattern === pattern;
    const head = h_flex().id(`op-${key}`).w_full().min_h(40).px(16).py(8).gap(10).items_center().flex_wrap().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => (open ? this.shut(cx) : this.open({ kind: "target", root, pattern }, cx)))
      .child(div().flex_grow(1).flex_basis(90).min_w(0).truncate().text_size(13).text_color(own ? t.foreground : t.muted).child(pattern))
      .when(root !== null, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(own ? w.own : w.inherited)))
      .child(h_flex().flex_none().max_w_full().gap(6).items_center()
        .child(div().truncate().text_size(13).text_color(shown.missing ? t.blocked : own ? t.foreground : t.muted).child(shown.text))
        .when(Boolean(shown.missing), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(`(${w.notHere})`)))
        .child(svg(open ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim)));
    if (!open) return head;
    const form = this.form;
    const set = (next, cx) => {
      if (this.form !== form) return;
      this.save(op.setRule(op.read(), root, pattern, next));
      this.shut(cx);
    };
    const back = root === null
      ? this.button(t, `op-${key}-remove`, w.remove, (cx) => set(null, cx), { danger: true })
      : own ? this.button(t, `op-${key}-reset`, w.reset, (cx) => set(null, cx)) : null;
    return v_flex().w_full().child(head)
      .child(v_flex().w_full().px(16).pb(12).gap(8)
        .child(div().text_size(12).text_color(t.muted).child(w.opensIn))
        .child(this.choices(t, w, state, key, own ? target : null, (x, cx) => set(x, cx), back ? [back] : null)));
  }

  addRow(t, w, state, key, root) {
    const f = this.form?.kind === "add" && this.form.root === root ? this.form : null;
    if (!f) {
      return h_flex().id(`op-${key}-add`).w_full().h(40).px(16).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          const input = InputState.new({ placeholder: w.pattern });
          input.on("change", (_e, cx) => { if (this.form?.input === input && this.form.why) { this.form.why = null; cx.notify(); } });
          this.open({ kind: "add", root, input, why: null }, cx);
          input.focus();
        })
        .child(div().text_size(13).text_color(t.accent).child(root === null ? w.addRule : w.addException));
    }
    const add = (target, cx) => {
      if (this.form !== f) return;
      const pattern = op.normPattern(f.input.value());
      const why = op.patternWhy(pattern);
      if (why) { f.why = why; cx.notify(); return; }
      this.save(op.setRule(op.read(), root, pattern, target));
      this.shut(cx);
    };
    return v_flex().w_full().px(16).py(12).gap(8)
      .child(this.field(t, Input.new(f.input).w_full().h(22).text_size(13), Boolean(f.why)))
      .child(div().text_size(12).line_height("17px").text_color(f.why ? t.blocked : t.muted).child(f.why ? w.why[f.why] ?? w.why.bad : w.patternHelp))
      .child(div().text_size(12).text_color(t.muted).child(w.opensIn))
      .child(this.choices(t, w, state, `${key}-new`, null, add, [this.button(t, `op-${key}-cancel`, w.cancel, (cx) => this.shut(cx))]));
  }

  commonSection(t, w, state) {
    const rows = Object.entries(state.rules).sort(([a], [b]) => a.localeCompare(b))
      .map(([p, x], i) => this.ruleRow(t, w, state, `a${i}`, null, p, x, true));
    if (!rows.length) rows.push(h_flex().w_full().h(40).px(16).items_center().text_size(13).text_color(t.muted).child(w.noRules));
    rows.push(this.addRow(t, w, state, "a", null));
    return v_flex().w_full().gap(8).child(this.heading(t, w.all)).child(this.card(t, rows));
  }

  projectSection(t, w, state) {
    const list = this.projects(state), root = this.chosen(list), hide = hiding();
    const name = (p) => (hide ? alias.project(p.name) : p.name);
    const chips = h_flex().w_full().flex_wrap().gap(6)
      .children(list.map((p, i) => this.chip(t, `op-p${i}`, name(p), p.root === root, (cx) => this.goTo(p.root, cx))))
      .child(this.chip(t, "op-p-folder", w.folder, false, (cx) => cx.spawn(async (cx) => {
        const dir = await pickFolder({ prompt: w.folderPrompt }).catch(() => null);
        if (!dir) return;
        const r = trim(dir);
        if (!this.extra.includes(r)) this.extra.push(r);
        this.goTo(r, cx);
      })));
    const out = v_flex().w_full().gap(8).child(this.heading(t, w.project)).child(chips);
    if (!root) return out.child(this.caption(t, list.length ? w.pickProject : w.noProjects));
    const own = state.projects.find((p) => p.root === root)?.rules ?? {};
    const patterns = [...new Set([...Object.keys(own), ...Object.keys(state.rules)])].sort((a, b) => a.localeCompare(b));
    const rows = patterns.map((p, i) => this.ruleRow(t, w, state, `p-r${i}`, root, p, own[p] ?? state.rules[p], p in own));
    rows.push(this.addRow(t, w, state, "p", root));
    const p = list.find((x) => x.root === root);
    const where = hide ? alias.path(root, home(), p?.name) : root.replace(trim(home()), "~");
    return out.child(this.caption(t, where, t.dim)).child(this.card(t, rows)).child(this.caption(t, w.projectHelp));
  }

  // ---- Apps

  appForm(t, w, f) {
    const pick = (cx) => cx.spawn(async (cx) => {
      const file = (await pickFiles({ prompt: w.pickPrompt, multiple: false }).catch(() => null))?.[0] ?? null;
      if (file && this.form === f) { f.path.set_value(file); f.why = null; cx.notify(); }
    });
    const keep = (cx) => {
      if (f.busy) return;
      const c = { name: f.name.value().trim(), path: f.path.value().trim(), args: f.args.value().split("\n").map((s) => s.trim()).filter(Boolean) };
      const why = op.customWhy(c);
      if (why) { f.why = why; cx.notify(); return; }
      f.busy = true;
      cx.spawn(async (cx) => {
        const r = await exec("/bin/sh", ["-c", '[ -f "$1" ] && [ -x "$1" ]', "runnable", c.path], { timeout: 4000 }).catch(() => ({ code: 1 }));
        f.busy = false;
        if (this.form !== f) return;
        if (r.code !== 0) { f.why = "runnable"; cx.notify(); return; }
        const state = op.read();
        if (f.id && state.custom.some((x) => x.id === f.id)) {
          this.save({ ...state, custom: state.custom.map((x) => (x.id === f.id ? { id: x.id, ...c } : x)) });
        } else {
          const added = op.addCustom(state, c);
          if (added.why) { f.why = added.why; cx.notify(); return; }
          this.save(added.state);
        }
        this.shut(cx);
      });
    };
    const bad = (k) => f.why === k;
    return v_flex().w_full().px(16).py(12).gap(8)
      .child(div().text_size(12).text_color(t.muted).child(w.name))
      .child(this.field(t, Input.new(f.name).w_full().h(22).text_size(13), bad("name")))
      .child(div().text_size(12).text_color(t.muted).child(w.path))
      .child(h_flex().w_full().gap(6).items_center()
        .child(div().flex_1().min_w(0).child(this.field(t, Input.new(f.path).w_full().h(22).text_size(13), bad("path") || bad("runnable"))))
        .child(this.button(t, "op-app-choose", w.choose, pick)))
      .child(div().text_size(12).text_color(t.muted).child(w.args))
      .child(this.field(t, Textarea.new(f.args).w_full().text_size(13), bad("args")))
      .child(div().text_size(12).line_height("17px").text_color(f.why ? t.blocked : t.muted).child(f.why ? w.why[f.why] ?? w.why.bad : w.argsHelp))
      .child(h_flex().gap(6).child(this.button(t, "op-app-save", w.save, keep, { strong: true })).child(this.button(t, "op-app-cancel", w.cancel, (cx) => this.shut(cx))));
  }

  startApp(w, c, cx) {
    const name = InputState.new({ placeholder: w.name, value: c?.name ?? "" });
    const path = InputState.new({ placeholder: "/usr/local/bin/...", value: c?.path ?? "" });
    const args = TextareaState.new({ placeholder: "{file}", value: (c?.args ?? []).join("\n") });
    args.set_auto_grow(2, 6);
    const form = { kind: "app", id: c?.id ?? null, name, path, args, why: null, busy: false };
    for (const s of [name, path, args]) s.on("change", (_e, cx) => { if (this.form === form && form.why) { form.why = null; cx.notify(); } });
    this.open(form, cx);
    name.focus();
  }

  appsSection(t, w, state) {
    const found = this.apps === null ? [h_flex().w_full().h(40).px(16).items_center().text_size(13).text_color(t.dim).child(w.looking)]
      : !this.apps.length ? [h_flex().w_full().h(40).px(16).items_center().text_size(13).text_color(t.muted).child(w.noneFound)]
      : this.apps.map((a, i) => h_flex().id(`op-found-${i}`).w_full().min_h(40).px(16).py(8).gap(10).items_center().flex_wrap()
        .child(div().flex_grow(1).flex_basis(120).min_w(0).truncate().text_size(13).child(a.label))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(a.cli && a.at ? w.atLine : w.noLine)));
    const hide = hiding(), f = this.form;
    const used = (id) => Object.values(state.rules).filter((x) => x === `custom:${id}`).length
      + state.projects.reduce((n, p) => n + Object.values(p.rules).filter((x) => x === `custom:${id}`).length, 0);
    // While names are hidden an app's form stays out of sight: it holds names and paths as typed.
    const editing = f?.kind === "app" && !hide ? f : null;
    const mine = state.custom.map((c, i) => {
      if (editing?.id === c.id) return this.appForm(t, w, f);
      const row = h_flex().w_full().min_h(44).px(16).py(8).gap(10).items_center().flex_wrap()
        .child(v_flex().flex_grow(1).flex_basis(140).min_w(0).gap(2)
          .child(div().truncate().text_size(13).child(hide ? w.customN(i + 1) : c.name))
          .child(div().truncate().text_size(12).text_color(t.dim).child(hide ? alias.path(c.path, home(), null) : c.path.replace(trim(home()), "~"))));
      if (f?.kind === "drop" && f.id === c.id) {
        return row.child(h_flex().flex_none().gap(6).items_center()
          .child(div().text_size(12).text_color(t.muted).child(w.sure(used(c.id))))
          .child(this.button(t, `op-c${i}-yes`, w.del, (cx) => { this.save(op.removeCustom(op.read(), c.id)); this.shut(cx); }, { danger: true }))
          .child(this.button(t, `op-c${i}-no`, w.cancel, (cx) => this.shut(cx))));
      }
      return row.child(h_flex().flex_none().gap(12).items_center()
        .when(!hide, (el) => el.child(this.link(t, `op-c${i}-edit`, w.edit, (cx) => this.startApp(w, c, cx))))
        .child(this.link(t, `op-c${i}-del`, w.del, (cx) => this.open({ kind: "drop", id: c.id }, cx))));
    });
    if (editing && !editing.id) mine.push(this.appForm(t, w, editing));
    else if (!hide) {
      mine.push(h_flex().id("op-app-add").w_full().h(40).px(16).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.startApp(w, null, cx))
        .child(div().text_size(13).text_color(t.accent).child(w.addApp)));
    }
    return v_flex().w_full().gap(8)
      .child(this.heading(t, w.found, this.apps === null ? null : this.link(t, "op-again", w.again, (cx) => this.look(cx, true))))
      .child(this.card(t, found))
      .child(this.heading(t, w.custom))
      .when(mine.length > 0, (el) => el.child(this.card(t, mine)))
      .child(this.caption(t, hide ? w.hidden : w.noCustom));
  }

  render({ cx, t, lang, width, focus }) {
    const w = WORDS[lang] ?? WORDS.en;
    this.focusBack = focus ?? null;
    if (!this.started) this.look(cx, false);
    const state = op.read();
    return v_flex().w_full().max_w(Math.max(0, width)).gap(20)
      .child(this.caption(t, w.intro))
      .child(this.commonSection(t, w, state))
      .child(this.projectSection(t, w, state))
      .child(this.appsSection(t, w, state));
  }
}
