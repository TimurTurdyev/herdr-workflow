// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Where chain's command is, and whether a failed start means it is missing or there and broken.
// One file copied into every mod that runs chain: the accounts panel, the new menu, the usage
// dialog and the sidebar. Nothing is looked up in the project or on PATH: the shared
// "chain.command" names the file, else it is where the chain skill installs it.
import { exec, home, shared } from "herdr";

export const SETTING = "chain.command";
export const standard = () => `${home()}/.local/bin/chain`;

// { path, named }: named - the path comes from the setting.
export function where() {
  const value = shared(SETTING);
  const set = typeof value === "string" ? value.trim() : "";
  if (!set) return { path: standard(), named: false };
  return { path: set === "~" || set.startsWith("~/") ? home() + set.slice(1) : set, named: true };
}

const hidden = () => shared("names.hidden") === true;

// A path for the screen: home as ~; with names hidden nothing but that it is chain.
export function shown(path) {
  if (hidden()) return String(path).split("/").pop() === "chain" ? ".../chain" : "...";
  return path.startsWith(`${home()}/`) ? `~${path.slice(home().length)}` : path;
}

// An error's text for the screen: home as ~. With names hidden the text is not shown at all,
// `instead` is: stderr can name the project anywhere and in any form.
export function scrub(text, instead) {
  return hidden() ? instead : String(text ?? "").split(`${home()}/`).join("~/");
}

const LOOK = 'if [ -d "$1" ]; then echo folder; elif [ ! -e "$1" ]; then echo missing; elif [ ! -x "$1" ]; then echo "not executable"; fi';

// What keeps the file from running: "missing", "folder", "not executable", or null.
export async function look(path) {
  try {
    return (await exec("sh", ["-c", LOOK, "sh", path], { timeout: 10_000 })).stdout.trim() || null;
  } catch {
    return null;
  }
}

// An error about chain itself, not an answer of its own: `chain` holds { path, named, missing, reason }.
export function problem({ path, named }, missing, reason) {
  const e = new Error(missing ? `chain not found: ${path}` : `chain at ${path}: ${reason}`);
  e.chain = { path, named, missing, reason };
  return e;
}

const relative = (at) => at.named && !/^(\/|[A-Za-z]:[\\/])/.test(at.path);

// For chain run by another program (the new menu's prepare.py): run()'s verdict ahead of time, or null.
export async function check() {
  const at = where();
  if (relative(at)) return problem(at, false, "chain.command is not an absolute path");
  const why = await look(at.path);
  return why ? problem(at, why === "missing", why) : null;
}

// Runs chain. A start that fails throws a problem(); an exit code is the caller's to read.
export async function run(args, options = {}) {
  const at = where();
  if (relative(at)) throw problem(at, false, "chain.command is not an absolute path");
  try {
    return await exec(at.path, args, { timeout: 30_000, ...options });
  } catch (e) {
    const why = await look(at.path);
    throw problem(at, why === "missing", why ?? String(e?.message ?? e));
  }
}
