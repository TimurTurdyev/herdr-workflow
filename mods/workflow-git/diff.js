import { exec, readTextFile } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
export const MAX_LINES = 5000;
export const MAX_LINE = 4000;

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Every character wideGlyph matches is in here: a line with none of them takes as many columns as characters.
const maybeWide = /[\u00a9\u00ae\u1100-\uffff]/;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  if (!maybeWide.test(text)) return text.length;
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
export const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
// A split: a regex like [^\t]*\t rescans the tail after the last tab from each of its characters.
const untab = (text) => {
  if (!text.includes("\t")) return text;
  const parts = text.split("\t"), last = parts.pop();
  return parts.map((s) => s.padEnd(s.length - s.length % 4 + 4)).join("") + last;
};

// Numbers each diff line once (old and new side), so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const first = line[0];
    const match = first === "@" ? /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line) : null;
    if (match) { old = +match[1]; next = +match[2]; return { kind: "hunk", text: line }; }
    const kind = first === "+" ? "add" : first === "-" ? "del" : first === " " ? "same" : "";
    if (!kind) return { kind: "", text: line };
    const text = untab(line.slice(1)) || " ";
    if (kind === "del") return { kind, sign: first, old: old++, text };
    if (kind === "add") return { kind, sign: first, new: next++, text };
    return { kind, sign: "", old: old++, new: next++, text };
  });
}

export function diffState(lines) {
  const rows = diffRows(lines.slice(0, MAX_LINES).map(l => l.length > MAX_LINE ? l.slice(0, MAX_LINE) + "... (line truncated)" : l));
  let longest = 0, number = 0;
  for (const row of rows) {
    longest = Math.max(longest, displayColumns(row.text));
    number = Math.max(number, row.old ?? 0, row.new ?? 0);
  }
  return { rows, longest, gutterChars: Math.max(3, String(number).length), limited: lines.length > MAX_LINES };
}

const hunks = (out) => {
  const all = out.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  return first < 0 ? null : all.slice(first);
};

// An uncommitted file against HEAD, staged or not; a new file, or any file before the first commit, shows whole.
// A rename (orig given) shows as one change between both names.
export async function readWorktreeDiff(root, on, path, orig = null) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
  const head = (await git(["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
  if (head) {
    const r = await git(["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color", ...(orig ? ["-M", "--", orig, path] : ["--", path])]);
    if (r.code !== 0) throw new Error(r.stderr.trim());
    const lines = hunks(r.stdout);
    if (lines) return lines;
    const known = (await git(["ls-files", "--error-unmatch", "--", path])).code === 0 || (await git(["cat-file", "-e", `HEAD:${path}`])).code === 0;
    if (known) return ["No text diff (binary or mode change)"];
  }
  const text = await readTextFile(`${root}/${path}`, { on }).catch(() => undefined);
  if (text === null) return ["Not on disk any more (deleted before the first commit?)"];
  if (text === undefined) return ["Cannot preview this file (binary, too large, or unreadable)"];
  if (text.includes("\0")) return ["Binary file, no text diff"];
  const lines = text.replace(/\n$/, "").split("\n");
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`)];
}

// One file between two trees; from null: to is a commit without parents (a stash's untracked files), shown whole
// whatever log.showRoot says.
export async function readTreeDiff(root, on, from, to, path) {
  const revs = from ? [from, to] : ["--root", "--no-commit-id", to];
  const r = await exec("git", [...READ, "--literal-pathspecs", "diff-tree", "-p", "-r", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", ...revs, "--", path], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr.trim());
  return hunks(r.stdout) ?? ["No text diff (binary or mode change)"];
}

export async function readCommitDiff(root, on, sha, path) {
  const r = await exec("git", [...READ, "show", "--no-show-signature", "--diff-merges=first-parent", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--format=", sha, "--", path], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr.trim());
  return hunks(r.stdout) ?? ["No text diff (binary or mode change)"];
}
