// Where a name is declared and used, by its text (no language server): the name under the cursor,
// what kind of place each line is, and git grep over the file's repository.
import { exec } from "herdr";

// Places shown; the rest are counted.
export const CAP = 200;
// A longer search stops, and the list says it is incomplete.
export const SECONDS = 8;
// Lines read from git grep at most, and the part of each line kept.
const MAX_LINES = 10000, MAX_COLUMNS = 500;

const LANGS = { php: "php", js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", cts: "js", vue: "js", svelte: "js",
  go: "go", py: "py", sh: "sh", bash: "sh", zsh: "sh" };
// Other code, read without knowing its comments and strings; files of any other type (md, json, yaml) only mention names.
for (const ext of ["rb", "java", "kt", "kts", "scala", "rs", "c", "h", "cc", "cpp", "hpp", "cs", "swift", "m", "lua", "pl", "pm", "ex", "exs", "erl", "dart", "groovy", "r", "jl"]) LANGS[ext] = "code";
export const langOf = (path) => { const name = path.split("/").pop(); return LANGS[name.includes(".") ? name.split(".").pop().toLowerCase() : ""] ?? null; };

// In JavaScript `$` is part of a name; in PHP and shell it marks a variable, so `$name` is the name `name`.
const wordClass = (lang) => lang === "js" ? "[\\p{L}\\p{N}_$]" : "[\\p{L}\\p{N}_]";
const isWordChar = (ch, lang) => ch !== undefined && new RegExp(wordClass(lang), "u").test(ch);
const isName = (s, lang) => s.length > 0 && new RegExp(`^${wordClass(lang)}+$`, "u").test(s) && !/^\p{N}/u.test(s);
const escape = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

// The name the cursor is on or just after, or the selected name; null elsewhere.
export function nameAt(text, sel, lang) {
  if (sel.end > sel.start) { const picked = text.slice(sel.start, sel.end).trim(); return isName(picked, lang) ? picked : null; }
  let at = sel.start;
  if (!isWordChar(text[at], lang) && isWordChar(text[at - 1], lang)) at--;
  if (!isWordChar(text[at], lang)) return null;
  let a = at, b = at + 1;
  while (a > 0 && isWordChar(text[a - 1], lang)) a--;
  while (b < text.length && isWordChar(text[b], lang)) b++;
  const name = text.slice(a, b);
  return isName(name, lang) ? name : null;
}

// The line with comments and the insides of strings blanked out, so only code is matched.
// One line is all git grep gives: a comment or string that began on an earlier line isn't seen, except `*` docblock lines.
// Jumps between the characters that can start a string or a comment instead of walking every character.
const SPECIAL = { php: /['"\/#]/g, js: /['"`\/]/g, go: /['"`\/]/g, py: /['"#]/g, sh: /['#]/g };
export function codeOf(line, lang) {
  if (!lang || lang === "code") return line;
  if (/^\s*(\*|\/\*|\*\/)/.test(line) && lang !== "py" && lang !== "sh") return "";
  // In shell, "$name" inside double quotes is still a use of the variable, and a backslash doesn't escape a quote.
  const special = SPECIAL[lang], escapes = lang !== "sh";
  let out = "", from = 0;
  special.lastIndex = 0;
  for (let m; (m = special.exec(line)); ) {
    const i = m.index, c = line[i];
    if (c === "/") {
      if (line[i + 1] === "/") return out + line.slice(from, i);
      if (line[i + 1] !== "*") continue;
      const end = line.indexOf("*/", i + 2);
      if (end < 0) return out + line.slice(from, i);
      out += line.slice(from, i) + " ".repeat(end + 2 - i);
      from = special.lastIndex = end + 2;
      continue;
    }
    // `#[` is a PHP attribute; in shell `#` starts a comment only as a word (`$#`, `${#a}` aren't).
    if (c === "#") {
      if ((lang === "php" && line[i + 1] === "[") || (lang === "sh" && /\S/.test(line[i - 1] ?? " "))) continue;
      return out + line.slice(from, i);
    }
    // A string: its inside turns to spaces, an escape counts two, up to the closing quote or the end of the line.
    let j = i + 1, blank = 0;
    while (j < line.length && line[j] !== c) {
      if (escapes && line[j] === "\\") { blank += 2; j += 2; } else { blank++; j++; }
    }
    out += line.slice(from, i + 1) + " ".repeat(blank) + (j < line.length ? c : "");
    from = special.lastIndex = Math.min(j + 1, line.length);
  }
  return out + line.slice(from);
}

const MODS_JS = "(?:(?:export|default|static|async|get|set|public|private|protected|readonly|override|abstract|declare|accessor)\\s+)";

// The patterns of a declaration of `n` (the name as a whole word) in code of a language.
function declarations(n, lang) {
  switch (lang) {
    case "php": return [
      `\\bfunction\\s+&?${n}\\s*\\(`, `\\b(?:class|interface|trait|enum)\\s+${n}`,
      `\\bconst\\s+(?:[\\w\\\\?|]+\\s+)?${n}\\s*=`, `\\b(?:(?:public|protected|private|var|readonly)\\b|static\\b(?!\\s*::))[^;=()]*\\$${n}`,
      `\\bcase\\s+${n}\\s*[;=]`];
    case "js": return [
      `\\bfunction\\b\\s*\\*?\\s*${n}\\s*[<(]`, `\\b(?:class|interface|enum|type|namespace)\\s+${n}`, `\\b(?:const|let|var)\\s+${n}`,
      // A method: `name(...) {` on a line of its own, or with a modifier before it.
      `^\\s*${MODS_JS}*\\*?#?${n}\\s*(?:<[^>]*>)?\\s*\\(.*\\)\\s*(?::[^=;]*)?\\{\\s*$`, `^\\s*${MODS_JS}+\\*?#?${n}\\s*(?:<[^>]*>)?\\s*\\(`,
      // A field or key: `name: ...`, `name?: type`, or a function assigned to it.
      `^\\s*${MODS_JS}*#?${n}\\??\\s*:(?!:)`, `^\\s*${MODS_JS}+#?${n}\\??\\s*[=;]`, `^\\s*${MODS_JS}*#${n}\\s*[=;]`,
      `^\\s*${MODS_JS}*#?${n}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]*)?=>|[\\w$]+\\s*=>)`];
    case "go": return [
      `\\bfunc\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*[\\[(]`, `\\btype\\s+${n}`, `\\b(?:var|const)\\s+${n}`,
      // A struct field or interface method: the name first on the line, then its type.
      `^\\s*${n}(?:\\s*,\\s*\\w+)*\\s+[\\w.*\\[\\]]+[\\w\\]{}()]*(?:\\s+\`.*\`)?\\s*$`, `^\\s*${n}\\(.*\\)\\s+[\\w.*\\[\\](]`];
    case "py": return [
      `^\\s*(?:async\\s+)?def\\s+${n}\\s*\\(`, `^\\s*class\\s+${n}`, `^${n}\\s*(?::[^=]+)?=(?!=)`,
      `^\\s+${n}\\s*:\\s*[^=]+(?:=.*)?$`, `\\bself\\.${n}\\s*(?::[^=]+)?=(?!=)`];
    case "sh": return [
      `^\\s*(?:function\\s+)?${n}\\s*\\(\\s*\\)`, `^\\s*function\\s+${n}`,
      `^\\s*(?:export\\s+|local\\s+|readonly\\s+|(?:declare|typeset)(?:\\s+-\\w+)*\\s+)?${n}\\+?=`, `\\bfor\\s+${n}\\s+in\\b`];
    default: return [`\\b(?:function|func|def|fn|class|interface|trait|struct|enum|type|module|sub|macro)\\s+${n}`];
  }
}

// The patterns for one name in one language, compiled once: a search classifies thousands of lines with them.
function classifier(name, lang) {
  const w = wordClass(lang), n = `(?<!${w})${escape(name)}(?!${w})`;
  return { lang, has: new RegExp(n, "u"), uses: new RegExp(n, "gu"), decl: lang ? new RegExp(declarations(n, lang).map((d) => `(?:${d})`).join("|"), "u") : null };
}
// "decl", "call" (a use in code), "other" (a comment, a string, a PHP variable of that name), or null without the name.
export const classify = (line, name, lang) => kindOf(line, classifier(name, lang));

function kindOf(line, c) {
  if (!c.has.test(line)) return null;
  if (!c.lang) return "other";
  const code = codeOf(line, c.lang);
  c.uses.lastIndex = 0;
  if (!c.uses.test(code)) return "other";
  if (c.decl.test(code)) return "decl";
  // `$name` in PHP is a variable that happens to share the name; `$this->name` and `self::$name` are uses.
  if (c.lang === "php") {
    c.uses.lastIndex = 0;
    for (let m; (m = c.uses.exec(code)); ) if (code[m.index - 1] !== "$" || code.slice(0, m.index - 1).trimEnd().slice(-2) === "::") return "call";
    return "other";
  }
  return "call";
}

const ORDER = { decl: 0, call: 1, other: 2 };

// Places in order: declarations, then uses, then other mentions; the first CAP of them, and how many more.
export function arrange(places) {
  const sorted = places.filter((p) => p.kind).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  return { places: sorted.slice(0, CAP), more: Math.max(0, sorted.length - CAP), total: sorted.length };
}

// Places from items a slice at a time: step(ms) works for about that long, then says whether everything is done.
// `place(item)` gives an item's place or null.
function slices(items, place) {
  const places = [];
  let i = 0;
  return {
    places,
    step(ms = Infinity) {
      const until = Date.now() + ms;
      while (i < items.length) {
        const p = place(items[i++]);
        if (p) places.push(p);
        if (Date.now() >= until) return i >= items.length;
      }
      return true;
    },
  };
}

// git grep -n -z output: `path\0line\0text` per line.
function grepSlices(out, name) {
  const langs = new Map(), of = (path) => {
    const lang = langOf(path);
    if (!langs.has(lang)) langs.set(lang, classifier(name, lang));
    return langs.get(lang);
  };
  return slices(out.split("\n"), (record) => {
    const [path, line, ...rest] = record.split("\0");
    if (rest.length === 0 || !/^\d+$/.test(line)) return null;
    const text = rest.join("\0");
    return { path, line: Number(line), text, kind: kindOf(text, of(path)) };
  });
}

export function parseGrep(out, name) {
  const s = grepSlices(out, name);
  s.step();
  return s.places;
}

// How long one slice of classifying runs before the window gets a turn.
const SLICE = 20;

// Runs the slices; between them `pause()` lets the window draw, and `stale()` (a newer search) stops the work.
async function settle(s, { pause, stale, slice = SLICE }) {
  while (!s.step(pause ? slice : Infinity)) {
    await pause();
    if (stale?.()) return false;
  }
  return true;
}

// Runs the search under a timer and a line limit; the last line says how it ended.
const PERL = `my ($secs, $max, $cols, @cmd) = @ARGV;
my $pid = open(my $out, "-|", @cmd) or die "$!\\n";
my ($n, $how) = (0, "done");
local $SIG{ALRM} = sub { $how = "time"; kill "TERM", $pid; };
alarm $secs;
while (my $l = <$out>) {
  if (++$n > $max) { $how = "more"; kill "TERM", $pid; last; }
  chomp $l; print substr($l, 0, $cols), "\\n";
}
alarm 0; close $out; my $code = $? >> 8;
print "\\0$how $code\\n";`;

// Places of `name` for the file at `file`: its repository's tracked and new files (and ignored ones, when asked),
// or the file's own `text` when it is outside any repository. { root, places, more, total, incomplete, error },
// or null when `stale()` said a newer search took its place. With `pause`, the classifying runs in slices.
export async function findPlaces({ file, name, text, ignored = false, pause = null, stale = null, slice }) {
  const run = { pause, stale, slice };
  const dir = file.replace(/\/[^/]*$/, "");
  // The repository's root spelled as the file's path is (git would resolve symlinks, /tmp to /private/tmp).
  const prefix = await exec("git", ["rev-parse", "--show-prefix"], { cwd: dir }).catch(() => null);
  if (prefix?.code !== 0) {
    const path = file.split("/").pop(), c = classifier(name, langOf(path));
    let line = 0;
    const s = slices(text.split("\n"), (t) => ({ path, line: ++line, text: t.slice(0, MAX_COLUMNS), kind: kindOf(t, c) }));
    if (!await settle(s, run)) return null;
    return { root: dir, outside: true, incomplete: null, error: null, ...arrange(s.places) };
  }
  const up = prefix.stdout.trim().replace(/\/$/, "");
  const root = !up ? dir : dir.endsWith(`/${up}`) ? dir.slice(0, dir.length - up.length - 1)
    : ((await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).catch(() => null))?.stdout ?? "").trim() || dir;
  const args = ["-C", root, "grep", "-n", "-z", "-w", "-F", "-I", "--untracked", "--no-color", ...(ignored ? ["--no-exclude-standard"] : []),
    "-e", name, "--", ".", ":(exclude)*.min.js", ":(exclude)*.min.css", ":(exclude)*.map"];
  const r = await exec("/usr/bin/perl", ["-e", PERL, String(SECONDS), String(MAX_LINES), String(MAX_COLUMNS), "git", ...args], { timeout: (SECONDS + 10) * 1000 })
    .catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  if (stale?.()) return null;
  // The marker follows the last \0: a regular expression over megabytes of output is slow here.
  const at = r.stdout.lastIndexOf("\0"), end = at < 0 ? null : /^\0(done|time|more) (\d+)\n?$/.exec(r.stdout.slice(at));
  // git grep exits 1 when nothing is found.
  const failed = !end || (end[1] === "done" && Number(end[2]) > 1);
  const s = grepSlices(end ? r.stdout.slice(0, at) : "", name);
  if (!await settle(s, run)) return null;
  // `incomplete`: "time" when it ran out of time, "lines" when git grep printed too much.
  return { root, outside: false, incomplete: !end || end[1] === "done" ? null : end[1] === "time" ? "time" : "lines", error: failed ? (r.stderr.trim() || "The search didn't run") : null,
    ...arrange(s.places) };
}

// Where `name` stands as a whole word in a line, or -1.
export function wordIn(line, name, lang = "js") {
  const w = wordClass(lang), m = new RegExp(`(?<!${w})${escape(name)}(?!${w})`, "u").exec(line);
  return m ? m.index : -1;
}
