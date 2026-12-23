// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// lazygit and micro, each in a tab of its own over the whole window. They start through the user's
// login shell: hooks and editors need the PATH a terminal has, and the one Herdr's processes get is shorter.
import { exec, panes, terminals, spaces, run, home, shared, setShared } from "herdr";
import { openTab, selectTab } from "./tabs.js";
import { userPath } from "./gitops.js";
import { LAZYGIT } from "./git.js";

const NODE = "/opt/homebrew/bin/node";
const lazygitDir = () => `${home()}/Library/Application Support/lazygit`;
const guard = () => `${lazygitDir()}/guard.mjs`;

// $0 marks the terminal as opened here, and the target after it says for what: the core keeps argv, so a later
// click finds its tab again, after a restart too.
// lazygit gets bin/git first in PATH: it refuses the git calls that would skip the user's hooks.
const PROGRAMS = {
  lazygit: { mark: "herdr-lazygit", script: 'cd -- "$1" && shift 2 && PATH="$HOME/Library/Application Support/lazygit/bin:$PATH" && export PATH && exec lazygit "$@"' },
  micro: { mark: "herdr-micro", script: 'cd -- "$1" && exec micro "+$3" "$2"' },
};

let shell = null;
const userShell = () => shell ??= exec("sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"'], { timeout: 5000 })
  .then((r) => /\/(zsh|bash|ksh|sh)$/.test(r.stdout) ? r.stdout : "/bin/zsh", () => "/bin/zsh");

// The live pane in this space opened for this target by the current script (an older one may lack bin/git).
// lazygit counts only while its folder is the target: switching repositories moves it to another root.
export function openedPane(space, program, target) {
  const { mark, script } = PROGRAMS[program], all = panes();
  const tabs = new Set(spaces().find((s) => s.id === space)?.tabs.map((t) => t.id) ?? []);
  for (const t of terminals()) {
    const argv = Array.isArray(t.argv) ? t.argv : [], i = argv.indexOf(mark);
    if (i < 1 || argv[i - 1] !== script || argv[i + 2] !== target) continue;
    const pane = all.find((p) => p.terminal === t.address && tabs.has(p.tab));
    if (pane && (program !== "lazygit" || pane.cwd === target)) return pane;
  }
  return null;
}

// A click while it is still starting doesn't open a second one: the mark holds until the start, then
// until its tab is found or SHOWN_MS pass (the program may have quit at once).
const starting = globalThis[Symbol.for("herdr.workflowGit.starting")] ??= new Map();
const START_MS = 30000, SHOWN_MS = 3000;
const busy = (mark) => Boolean(mark?.at) && Date.now() - mark.at < (mark.started ? SHOWN_MS : START_MS);

// Selects the tab opened for this target, or opens a new one: "focused", "opened", or why not.
// `ready` is asked right before the start and stops it with a reason.
export async function launch(program, { space, from, place, dir, target, args = [], name, sleep, ready = () => null }) {
  const key = JSON.stringify([space, program, target]);
  const found = openedPane(space, program, target);
  if (found) { starting.delete(key); selectTab(found.tab, space, from); return "focused"; }
  if (busy(starting.get(key))) return "starting";
  starting.set(key, { at: Date.now(), started: false });
  try {
    const shell = await userShell();
    const why = ready();
    if (why) { starting.delete(key); return why; }
    const { mark, script } = PROGRAMS[program];
    const result = await openTab({ space, from, place, name, dir, sleep, argv: [shell, "-lic", script, mark, dir, target, ...args] });
    if (result !== "opened") { starting.delete(key); return result; }
    starting.set(key, { at: Date.now(), started: true });
    return "opened";
  } catch (e) { starting.delete(key); throw e; }
}

// Set up: lazygit's folder with config.yml, guard.mjs and bin/git, the node guardCheck runs, lazygit on the login PATH.
// Files first, so without the folder no login shell starts. A broken profile counts as not set up.
const FILES = `[ -f "$1/config.yml" ] && [ -f "$1/guard.mjs" ] && [ -f "$1/bin/git" ] && [ -x "$1/bin/git" ] && [ -f "$2" ] && [ -x "$2" ]`;
export async function lazygitReady(dir = lazygitDir(), node = NODE) {
  const sh = (script, label, ...args) => exec("/bin/sh", ["-c", script, label, ...args], { cwd: "/", timeout: 10000 }).catch(() => null);
  if ((await sh(FILES, "lazygit-files", dir, node))?.code !== 0) return false;
  const path = await userPath().catch(() => null);
  return Boolean(path) && (await sh("PATH=$1 && command -v lazygit >/dev/null", "lazygit-on-path", path))?.code === 0;
}

// Asked at most once a minute by whichever view's timer comes first; a task cut off with its view frees it in 20 s.
const setUp = { at: 0, asking: 0 };
export function checkLazygit(cx) {
  const now = Date.now();
  if (now - setUp.asking < 20000 || now - setUp.at < 60000) return;
  setUp.asking = now;
  cx.spawn(async () => {
    const ready = await lazygitReady();
    setUp.at = Date.now(); setUp.asking = 0;
    if ((shared(LAZYGIT) === true) !== ready) setShared(LAZYGIT, ready);
  });
}

// Why lazygit must not open in this repository (guard.mjs check), or null.
export async function guardCheck(root) {
  const r = await exec(NODE, [guard(), "check"], { cwd: root, timeout: 20000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  if (r.code === 0) return null;
  if (r.code === 3) return `lazygit isn't opened here, it would run without the safeguards:\n${r.stdout.trim()}`;
  return `The check before lazygit failed, so it isn't opened: ${(r.stderr || r.stdout).trim() || `exit code ${r.code}`}`;
}

// The real path of a local file and the folder micro starts in: its repository, or its own folder outside git.
const WHERE = `p=$(realpath "$1") || exit 1
printf '%s\\n' "$p"
git -C "$(dirname "$p")" rev-parse --show-toplevel 2>/dev/null || dirname "$p"`;

export async function microFor(file) {
  const r = await exec("sh", ["-c", WHERE, "where", file], { timeout: 5000 }).catch(() => null);
  const [path, dir] = r?.code === 0 ? r.stdout.split("\n") : [];
  return path && dir ? { path, dir } : null;
}
