// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Opening a file by its type: shared rules, a project's exceptions, a one-time "Open with". Rules live only in
// Herdr's shared state (workflow.opening), never in a repository. The same file is in workflow-files,
// workflow-search, workflow-diff and workflow-preferences: a mod can't import another.
//   workflow.opening  { rules: { [pattern]: target }, projects: [{ on: null, root, rules }], custom: [{ id, name, path, args }] }
//   pattern: ".php" (the name's end), "Dockerfile" (the whole name), ".env.*" (* is any text); no case, no "/".
//   target: "builtin" | "system" | "app:<id>" (CATALOG) | "custom:<id>".
import { exec, home, shared, setShared, panes, focused, notify, readTextFile } from "herdr";

export const KEY = "workflow.opening";
export const BUILTIN = "builtin", SYSTEM = "system";
const OPEN = "/usr/bin/open";

// Apps found without starting them. cli: launchers that take a line; bundle: an app /usr/bin/open opens, without the line.
const jb = (id, label, app = label) => ({ id, label, app,
  cli: [`~/Library/Application Support/JetBrains/Toolbox/scripts/${id}`],
  at: ["{project}", "--line", "{line}", "{file}"], args: ["{project}", "{file}"] });
const vscode = (id, label, app, bin) => ({ id, label, app,
  cli: [`/usr/local/bin/${bin}`, `/opt/homebrew/bin/${bin}`, `{app}/Contents/Resources/app/bin/${bin}`],
  at: ["{project}", "--goto", "{file}:{line}:{column}"], args: ["{project}", "{file}"] });
export const CATALOG = [
  jb("phpstorm", "PhpStorm"), jb("goland", "GoLand"), jb("pycharm", "PyCharm"), jb("webstorm", "WebStorm"),
  jb("idea", "IntelliJ IDEA"), jb("rubymine", "RubyMine"), jb("clion", "CLion"), jb("rider", "Rider"),
  vscode("vscode", "VS Code", "Visual Studio Code", "code"), vscode("cursor", "Cursor", "Cursor", "cursor"),
  { id: "zed", label: "Zed", app: "Zed", cli: ["~/.local/bin/zed", "/usr/local/bin/zed", "/opt/homebrew/bin/zed", "{app}/Contents/MacOS/cli"],
    at: ["{project}", "{file}:{line}:{column}"], args: ["{project}", "{file}"] },
  { id: "sublime", label: "Sublime Text", app: "Sublime Text", cli: ["/usr/local/bin/subl", "/opt/homebrew/bin/subl", "{app}/Contents/SharedSupport/bin/subl"],
    at: ["{file}:{line}:{column}"], args: ["{file}"] },
  { id: "textedit", label: "TextEdit", app: "TextEdit", cli: [] },
  { id: "obsidian", label: "Obsidian", app: "Obsidian", cli: [] },
];

// Types macOS may run rather than show when handed to it.
const RUNS = [".app", ".command", ".tool", ".terminal", ".workflow", ".action", ".scpt", ".scptd", ".applescript", ".jar",
  ".pkg", ".mpkg", ".prefpane", ".webloc", ".inetloc", ".fileloc", ".url", ".shortcut", ".definition", ".saver",
  ".kext", ".osax", ".service", ".mobileconfig", ".appex", ".bundle", ".plugin", ".qlgenerator", ".mdimporter"];

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);
const trimSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
const under = (root, path) => path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
const CONTROL = /[\u0000-\u001f\u007f]/;

// ---- Rules

// "*.php" is written for ".php"; patterns are kept in lower case.
export function normPattern(text) {
  const p = String(text ?? "").trim().toLowerCase();
  return /^\*\.[^*]+$/.test(p) ? p.slice(1) : p;
}

// Why a pattern can't be a rule: null when it can.
export function patternWhy(p) {
  if (!p) return "empty";
  if (p.includes("/") || p.includes("\\")) return "slash";
  if (CONTROL.test(p)) return "control";
  if (p.length > 80) return "long";
  return null;
}

const kind = (p) => (p.includes("*") ? "glob" : p.startsWith(".") ? "end" : "name");
const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

export function matches(pattern, name) {
  const base = name.toLowerCase(), k = kind(pattern);
  if (k === "name") return base === pattern;
  if (k === "end") return base.endsWith(pattern);
  return new RegExp(`^${pattern.split("*").map(escape).join(".*")}$`, "s").test(base);
}

// The more of the name a pattern pins down, the more it counts: a whole name, then the longest end (.blade.php before .php).
export function score(pattern) {
  const k = kind(pattern);
  return k === "name" ? 1e6 : pattern.replace(/\*/g, "").length * 2 + (k === "end" ? 1 : 0);
}

export function targetOk(t) {
  return t === BUILTIN || t === SYSTEM || (typeof t === "string" && /^(app:[a-z0-9-]+|custom:[a-z0-9-]+)$/.test(t));
}

function cleanRules(rules) {
  const out = {};
  if (rules && typeof rules === "object" && !Array.isArray(rules)) {
    for (const [p, t] of Object.entries(rules)) if (normPattern(p) === p && !patternWhy(p) && targetOk(t)) out[p] = t;
  }
  return out;
}

export function customWhy(c) {
  if (!c || typeof c !== "object") return "bad";
  const name = String(c.name ?? "").trim();
  if (!name || name.length > 40 || CONTROL.test(name)) return "name";
  if (typeof c.path !== "string" || !c.path.startsWith("/") || c.path.endsWith("/") || CONTROL.test(c.path)) return "path";
  if (!Array.isArray(c.args) || c.args.length > 32 || c.args.some((a) => typeof a !== "string" || CONTROL.test(a))) return "args";
  return null;
}

// The setting as stored, with anything malformed dropped. Only this computer's projects (on null) count.
export function normalize(raw) {
  const out = { rules: {}, projects: [], custom: [] };
  if (!raw || typeof raw !== "object") return out;
  out.rules = cleanRules(raw.rules);
  const seen = new Set();
  for (const p of Array.isArray(raw.projects) ? raw.projects : []) {
    if (typeof p?.root !== "string" || !p.root.startsWith("/") || CONTROL.test(p.root) || (p.on ?? null) !== null) continue;
    const root = trimSlash(p.root);
    if (seen.has(root)) continue;
    seen.add(root);
    out.projects.push({ on: null, root, rules: cleanRules(p.rules) });
  }
  const ids = new Set();
  for (const c of Array.isArray(raw.custom) ? raw.custom : []) {
    if (typeof c?.id !== "string" || !/^[a-z0-9-]+$/.test(c.id) || ids.has(c.id) || customWhy(c)) continue;
    ids.add(c.id);
    out.custom.push({ id: c.id, name: c.name.trim(), path: c.path, args: [...c.args] });
  }
  return out;
}

export const read = () => normalize(shared(KEY));
export const write = (state) => setShared(KEY, normalize(state));

// The project of a path: the deepest root it is under.
export function projectOf(state, path) {
  let best = null;
  for (const p of state.projects) if (under(p.root, path) && (!best || p.root.length > best.root.length)) best = p;
  return best;
}

// The rule for a file, or null. A project's exceptions come before the shared rules; within each, the closest pattern.
export function pick(state, path, on = null) {
  if (on || typeof path !== "string" || !path.startsWith("/")) return null;
  const name = baseName(path), project = projectOf(state, path);
  for (const [scope, rules] of [["project", project?.rules], ["shared", state.rules]]) {
    let best = null;
    for (const [pattern, target] of Object.entries(rules ?? {})) {
      if (!matches(pattern, name)) continue;
      const s = score(pattern);
      if (!best || s > best.score || (s === best.score && pattern < best.pattern)) best = { pattern, target, scope, score: s };
    }
    if (best) return { pattern: best.pattern, target: best.target, scope, root: scope === "project" ? project.root : null };
  }
  return null;
}

// A rule set or (target null) taken out: root null is the shared rules, else that project's exceptions.
export function setRule(state, root, pattern, target) {
  const p = normPattern(pattern);
  if (patternWhy(p) || (target !== null && !targetOk(target))) return state;
  const put = (rules) => {
    const next = { ...rules };
    if (target === null) delete next[p]; else next[p] = target;
    return next;
  };
  if (root === null) return { ...state, rules: put(state.rules) };
  const r = trimSlash(root), had = state.projects.some((x) => x.root === r);
  const projects = (had ? state.projects : [...state.projects, { on: null, root: r, rules: {} }])
    .map((x) => (x.root === r ? { ...x, rules: put(x.rules) } : x))
    .filter((x) => Object.keys(x.rules).length);
  return { ...state, projects };
}

export function addCustom(state, { name, path, args }) {
  const c = { name: String(name ?? "").trim(), path: String(path ?? "").trim(), args: (args ?? []).map(String) };
  const why = customWhy(c);
  if (why) return { why };
  let n = 1;
  while (state.custom.some((x) => x.id === `c${n}`)) n++;
  const id = `c${n}`;
  return { state: { ...state, custom: [...state.custom, { id, ...c }] }, id };
}

// A custom app taken out, and the rules that named it: they would open nothing.
export function removeCustom(state, id) {
  const t = `custom:${id}`, keep = (rules) => Object.fromEntries(Object.entries(rules).filter(([, v]) => v !== t));
  return { rules: keep(state.rules), custom: state.custom.filter((c) => c.id !== id),
    projects: state.projects.map((p) => ({ ...p, rules: keep(p.rules) })).filter((p) => Object.keys(p.rules).length) };
}

// ---- Launching

const fill = (args, v) => args.filter((a) => a !== "{project}" || v.project)
  .map((a) => a.replace(/\{(file|line|column|project)\}/g, (_m, k) => v[k]));

// The program and its arguments, each one argument as it is: no shell reads them.
// app: a found CATALOG app ({ ..., cli, bundle }) or a custom one ({ path, args }); file: { path, line, column, project }.
export function argv(app, file) {
  const v = { file: file.path, line: String(file.line ?? 1), column: String(file.column ?? 1), project: file.project ?? "" };
  if (app.custom) {
    const args = app.args.some((a) => a.includes("{file}")) ? app.args : [...app.args, "{file}"];
    return { cmd: app.path, args: fill(args, v) };
  }
  if (app.cli) return { cmd: app.cli, args: fill(file.line ? app.at : app.args, v) };
  return { cmd: OPEN, args: ["-a", app.bundle, file.path] };
}

export function systemRisky(name) {
  const n = name.toLowerCase();
  return RUNS.some((ext) => n.endsWith(ext));
}

let found = null;
// The CATALOG apps on this Mac: { id, label, cli?, bundle? }. Paths are only looked at, nothing is started.
export async function detect(fresh = false) {
  if (!fresh && found && Date.now() < found.until) return found.apps;
  const h = home(), roots = ["/Applications", `${h}/Applications`, "/System/Applications"];
  const cands = [];
  for (const a of CATALOG) {
    for (const r of roots) cands.push({ a, kind: "bundle", path: `${r}/${a.app}.app` });
  }
  const bundles = await existing(cands.map((c) => c.path), "d");
  const apps = [];
  for (const a of CATALOG) {
    const bundle = cands.find((c) => c.a === a && bundles.has(c.path))?.path ?? null;
    const cli = a.cli.map((p) => p.replace(/^~/, h).replace("{app}", bundle ?? "\u0000")).filter((p) => !p.includes("\u0000"));
    apps.push({ a, bundle, cli });
  }
  const clis = await existing(apps.flatMap((x) => x.cli), "x");
  const out = [];
  for (const { a, bundle, cli } of apps) {
    const c = cli.find((p) => clis.has(p)) ?? null;
    if (c || bundle) out.push({ id: a.id, label: a.label, cli: c, bundle, at: a.at, args: a.args });
  }
  found = { apps: out, until: Date.now() + 30000 };
  return out;
}

// Which of the paths are folders ("d") or runnable files ("x"); the paths go as arguments, never into the script.
async function existing(paths, test) {
  if (!paths.length) return new Set();
  const script = test === "d"
    ? 'for p do [ -d "$p" ] && printf "%s\\0" "$p"; done; exit 0'
    : 'for p do [ -f "$p" ] && [ -x "$p" ] && printf "%s\\0" "$p"; done; exit 0';
  const r = await exec("/bin/sh", ["-c", script, "detect", ...paths], { timeout: 8000 }).catch(() => null);
  return new Set((r?.stdout ?? "").split("\0").filter(Boolean));
}

// The path with its links resolved, or null: a path that can't be resolved isn't used.
async function realPath(path) {
  const r = await exec("/bin/realpath", [path], { timeout: 4000 }).catch(() => null);
  const out = r?.code === 0 ? r.stdout.replace(/\n$/, "") : "";
  return out.startsWith("/") && !out.includes("\n") ? out : null;
}

async function gitRoot(dir) {
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 4000 }).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : null;
}

// ---- Unsaved text: the Editor's panes and the viewer keep it in shared state (editor-tab.js, workflow-git).

export function unsaved(path) {
  const editors = Object.entries(shared("workflow-editor.unsaved") ?? {})
    .filter(([tab, files]) => Array.isArray(files) && panes().some((p) => p.mod === "workflow-editor" && p.tab === tab))
    .some(([, files]) => files.some((f) => f?.path === path && !f.on));
  if (editors) return "editor";
  const viewer = Object.entries(shared("workflowGit.editing") ?? {})
    .some(([tab, e]) => !e?.on && e?.file === path && panes().some((p) => p.mod === "workflow-git" && p.tab === tab));
  return viewer ? "viewer" : null;
}

// ---- Words: the language rule of workflow-preferences' i18n.js (workflow.language, else ru where the kit is deployed).

let deployed = null;
export async function warm() {
  if (deployed === null) deployed = (await readTextFile(`${home()}/.local/state/herdr-workflow/deployed.json`).catch(() => null)) != null;
}
export function language() {
  const v = shared("workflow.language");
  return v === "en" || v === "ru" ? v : deployed ? "ru" : "en";
}

const WORDS = {
  en: {
    editor: "Editor", system: "Default app", custom: "Custom app", removed: "Removed app",
    in: { builtin: "the Editor", system: "the default app", custom: "the custom app", removed: "a removed app" },
    openWith: "Open with...", looking: "Looking for apps...", openNameWith: (n) => `Open ${n} with`, rule: (p) => `(${p} rule)`,
    theFile: "The file", aFile: "the file", notOpened: (n) => `${n} wasn't opened.`, openedHere: (n) => `${n} opened in the Editor.`,
    remote: "Only files on this computer open in other apps", remoteBody: (n) => `${n} is on another machine.`,
    unsaved: (w) => `Unsaved text in the ${w === "editor" ? "Editor" : "viewer"}`,
    unsavedBody: (n) => `${n} is shown there: save it before opening it in another app.`,
    missing: "The file isn't on disk",
    notSystem: "Not handed to the default app", notSystemBody: (n) => `${n} could run as a program there. Pick an app for it instead.`,
    noApp: (a) => `${a} isn't on this Mac`, pickAnother: "Pick another app in Workflow Settings, File opening.",
    gone: "That app was removed from the settings",
    noExe: (a) => `${a} can't run`, noExeBody: "Its program is missing or not runnable.",
    inside: (a) => `${a} wasn't started`, insideBody: "Its program is inside the file's project: a project can't choose what runs.",
    failed: (n, a) => `Couldn't open ${n} in ${a}`, exited: (c) => `It exited with code ${c}.`,
  },
  ru: {
    editor: "Редактор", system: "Приложение по умолчанию", custom: "Свое приложение", removed: "Удаленное приложение",
    in: { builtin: "редакторе", system: "приложении по умолчанию", custom: "своем приложении", removed: "удаленном приложении" },
    openWith: "Открыть с помощью...", looking: "Ищу приложения...", openNameWith: (n) => `Открыть ${n} с помощью`, rule: (p) => `(правило ${p})`,
    theFile: "Файл", aFile: "файл", notOpened: (n) => `${n} не открыт.`, openedHere: (n) => `${n} открыт в редакторе.`,
    remote: "Во внешних приложениях открываются только файлы этого компьютера", remoteBody: (n) => `${n} на другой машине.`,
    unsaved: (w) => `Несохраненный текст в ${w === "editor" ? "редакторе" : "просмотре"}`,
    unsavedBody: (n) => `${n} открыт там: сохраните его, прежде чем открывать в другом приложении.`,
    missing: "Файла нет на диске",
    notSystem: "Не передан приложению по умолчанию", notSystemBody: (n) => `${n} может запуститься там как программа. Выберите для него приложение.`,
    noApp: (a) => `${a} не найден на этом Mac`, pickAnother: "Другое приложение выбирается в Настройках Workflow, раздел \"Открытие файлов\".",
    gone: "Это приложение удалено из настроек",
    noExe: (a) => `${a} не запускается`, noExeBody: "Его программы нет или она не исполняемая.",
    inside: (a) => `${a} не запущен`, insideBody: "Его программа лежит внутри проекта файла: проект не может выбирать, что запускать.",
    failed: (n, a) => `Не удалось открыть ${n} в ${a}`, exited: (c) => `Код выхода ${c}.`,
  },
};
export const words = () => WORDS[language()];
const hiding = () => shared("names.hidden") === true;

// ---- Opening

// How a target is named: as is, or (inside) after "in"; with names hidden a custom app's own name isn't shown.
export function appLabel(target, apps, state, inside = false) {
  const w = words(), say = (k) => (inside ? w.in[k] : w[k === "builtin" ? "editor" : k]);
  if (target === BUILTIN) return say("builtin");
  if (target === SYSTEM) return say("system");
  if (target.startsWith("app:")) return apps?.find((a) => a.id === target.slice(4))?.label ?? CATALOG.find((a) => a.id === target.slice(4))?.label ?? target.slice(4);
  const c = state?.custom.find((x) => `custom:${x.id}` === target);
  return !c ? say("removed") : hiding() ? say("custom") : c.name;
}

const sh = (script, name, ...args) => exec("/bin/sh", ["-c", script, name, ...args], { timeout: 4000 }).then((r) => r.code === 0, () => false);

// Opens a file where its rule says, or (choice) where the user picked this once. builtin() opens it in the Editor as
// before; it also takes the file when there is no rule, when it is on another machine, when its text is unsaved,
// when it isn't on disk, and when its app is missing - unless the user has gone to another space meanwhile.
// file: { path (absolute), on, line?, column?, root? (the project, for IDEs) }. Resolves with { how, error? }.
export async function openFile(file, builtin, choice = null) {
  const space = focused()?.space ?? null;
  const fileName = (mid = false) => (hiding() ? words()[mid ? "aFile" : "theFile"] : baseName(file.path));
  const fallback = (error, title, body) => {
    const w = words();
    if (title) notify({ title, body: body ?? (choice ? w.notOpened(fileName()) : w.openedHere(fileName())), level: choice ? "error" : "warning" });
    if (choice || (focused()?.space ?? null) !== space) return { how: "none", error };
    builtin();
    return { how: BUILTIN, error };
  };
  if (file.on && (!choice || choice === BUILTIN)) { builtin(); return { how: BUILTIN }; }
  const state = read(), rule = choice ? null : pick(state, file.path, file.on ?? null), target = choice ?? rule?.target ?? BUILTIN;
  if (target === BUILTIN) { builtin(); return { how: BUILTIN }; }
  await warm();
  const w = words();
  if (file.on) return fallback("remote", w.remote, w.remoteBody(fileName()));
  const held = () => {
    const why = unsaved(file.path);
    return why ? fallback("unsaved", w.unsaved(why), w.unsavedBody(fileName())) : null;
  };
  // The Editor's text isn't lost behind another app's copy of the file.
  const kept = held();
  if (kept) return kept;
  const apps = await detect(), label = appLabel(target, apps, state);
  const project = rule?.root ?? file.root ?? null;
  // A file taken out (a deletion in Git, say) isn't made anew by an app.
  const real = await realPath(file.path);
  if (!real || !await sh('[ -f "$1" ]', "file", real)) return fallback("missing", w.missing);
  let run;
  if (target === SYSTEM) {
    if (systemRisky(baseName(file.path)) || systemRisky(baseName(real)) || !await sh('! [ -x "$1" ]', "plain", real)) {
      return fallback("risky", w.notSystem, w.notSystemBody(fileName()));
    }
    run = { cmd: OPEN, args: [real] };
  } else if (target.startsWith("app:")) {
    const app = apps.find((a) => a.id === target.slice(4));
    if (!app) return fallback("no-app", w.noApp(label), choice ? null : `${w.openedHere(fileName())} ${w.pickAnother}`);
    run = argv(app, { ...file, project });
  } else {
    const c = state.custom.find((x) => `custom:${x.id}` === target);
    if (!c) return fallback("removed", w.gone);
    // The program found now is the one started: no second look up of the link it was set as.
    const exe = await realPath(c.path);
    if (!exe || !await sh('[ -f "$1" ] && [ -x "$1" ]', "runnable", exe)) return fallback("no-exe", w.noExe(label), w.noExeBody);
    const dir = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
    const roots = [...new Set([project, file.root, await gitRoot(dir)].filter(Boolean))];
    const reals = await Promise.all(roots.map(realPath));
    if (reals.includes(null) || [...roots, ...reals].some((r) => under(trimSlash(r), exe) || under(trimSlash(r), c.path))) {
      return fallback("inside", w.inside(label), w.insideBody);
    }
    run = argv({ custom: true, path: exe, args: c.args }, { ...file, project });
  }
  const late = held();
  if (late) return late;
  const r = await exec(run.cmd, run.args, { timeout: 20000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
  if (r.code !== 0) {
    const said = (r.stderr ?? "").trim().slice(0, 300);
    notify({ title: w.failed(fileName(true), appLabel(target, apps, state, true)), body: !hiding() && said ? said : w.exited(r.code), level: "error" });
    return { how: "none", error: "exit" };
  }
  return { how: target };
}

// "Open with" rows: the Editor, the default app, the found apps, the custom ones (no own names while names are hidden).
export async function choices() {
  await warm();
  const state = read(), apps = await detect(), w = words();
  return [
    { target: BUILTIN, label: w.editor },
    { target: SYSTEM, label: w.system },
    ...apps.map((a) => ({ target: `app:${a.id}`, label: a.label })),
    ...state.custom.map((c, i) => ({ target: `custom:${c.id}`, label: hiding() ? `${w.custom} ${i + 1}` : c.name })),
  ];
}
