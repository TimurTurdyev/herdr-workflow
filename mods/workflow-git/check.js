// Syntax check of a file on disk, by its type: { line, message } for the first error, or null.
// The checkers only parse, never run the file, and write nothing next to it. No checker or no answer in time: null.
import { exec } from "herdr";

const PY = `import ast, sys
try:
    ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])
except SyntaxError as e:
    print(f"{e.lineno}\\t{e.msg}"); sys.exit(1)`;
const YAML = `begin; Psych.parse_stream(File.read(ARGV[0])); rescue Psych::SyntaxError => e; puts "#{e.line}\\t#{e.problem} #{e.context}".strip; exit 1; end`;

const SHELLS = { sh: "/bin/sh", dash: "/bin/sh", bash: "/bin/bash", zsh: "/bin/zsh" };
const extOf = (path) => { const name = path.split("/").pop(); return name.includes(".") ? name.split(".").pop().toLowerCase() : ""; };

// The program a script's first line runs (`#!/bin/bash`, `#!/usr/bin/env -S deno run`), by name; null without `#!`.
export function interpreterOf(firstLine) {
  const m = /^#!\s*(.*)$/.exec(firstLine ?? "");
  if (!m) return null;
  let words = m[1].trim().split(/\s+/);
  if (words[0]?.split("/").pop() === "env") words = words.slice(1).filter((w) => !w.startsWith("-") && !w.includes("="));
  return words[0]?.split("/").pop() ?? "";
}

// The shell a script names in its first line; without one, bash: a .sh is most often written for it,
// and `sh -n` calls bash syntax an error. Another interpreter: null.
export function shellOf(firstLine, ext) {
  const name = interpreterOf(firstLine);
  if (name === null) return ext === "zsh" ? "zsh" : "bash";
  return name in SHELLS ? name : null;
}

// The command for a file, and how to read its complaint; a script's first line picks its shell.
function checker(path, firstLine) {
  const ext = extOf(path);
  switch (ext) {
    case "php": return { cmd: "/opt/homebrew/bin/php", args: ["-l", path], read: "php" };
    case "js": case "mjs": case "cjs": return { cmd: "/opt/homebrew/bin/node", args: ["--check", path], read: "node" };
    case "sh": case "bash": case "zsh": {
      const shell = shellOf(firstLine, ext);
      return shell && { cmd: SHELLS[shell], args: ["-n", path], read: shell === "zsh" ? "zsh" : "sh" };
    }
    case "go": return { cmd: "/opt/homebrew/bin/gofmt", args: ["-l", "-e", path], read: "go" };
    case "py": return { cmd: "/opt/homebrew/bin/python3", args: ["-c", PY, path], read: "tab" };
    case "yaml": case "yml": return { cmd: "/usr/bin/ruby", args: ["-rpsych", "-e", YAML, path], read: "tab" };
    default: return null;
  }
}

// Comments are allowed in these, so JSON.parse would call them broken.
const JSONC = /^(tsconfig.*|jsconfig.*|\.?eslintrc|devcontainer|settings|launch|tasks|extensions|keybindings)\.json$|\.(jsonc|json5|code-workspace)$/i;

export const checks = (path) => /\.json$/i.test(path) ? !JSONC.test(path.split("/").pop()) : Boolean(checker(path));

export async function checkFile(path, readText) {
  if (/\.json$/i.test(path)) {
    if (JSONC.test(path.split("/").pop())) return null;
    const text = await readText(path).catch(() => null);
    return typeof text === "string" ? jsonError(text) : null;
  }
  const first = ["sh", "bash", "zsh"].includes(extOf(path)) ? ((await readText(path).catch(() => null)) ?? "").split("\n")[0] : "";
  const c = checker(path, first);
  if (!c) return null;
  const r = await exec(c.cmd, c.args, { timeout: 5000 }).catch(() => null);
  if (!r || r.code === 0) return null;
  return parseComplaint(c.read, r.stdout ?? "", r.stderr ?? "");
}

// The first error a checker printed, or null when its output isn't one (it crashed, say).
export function parseComplaint(kind, stdout, stderr) {
  const out = `${stdout}\n${stderr}`;
  let m;
  switch (kind) {
    case "php":
      m = /(?:Parse|Fatal) error:\s+(.+?) in .+ on line (\d+)/.exec(out);
      return m ? { line: Number(m[2]), message: m[1].trim() } : null;
    case "node": {
      const at = /:(\d+)\s*$/m.exec(stderr.split("\n")[0] ?? ""), what = /^(SyntaxError: .+)$/m.exec(stderr);
      // JSX in a .js file isn't JavaScript to node: not a mistake to report.
      if (!at || !what || /Unexpected token '<'/.test(what[1])) return null;
      return { line: Number(at[1]), message: what[1].replace(/^SyntaxError: /, "") };
    }
    case "sh":
      m = /line (\d+): (syntax error.*)$/m.exec(stderr);
      return m ? { line: Number(m[1]), message: m[2].trim() } : null;
    case "zsh":
      m = /:(\d+): (.+)$/m.exec(stderr);
      return m ? { line: Number(m[1]), message: m[2].trim() } : null;
    case "go":
      m = /:(\d+):\d+: (.+)$/m.exec(stderr);
      return m ? { line: Number(m[1]), message: m[2].trim() } : null;
    case "tab":
      m = /^(\d+)\t(.+)$/m.exec(stdout);
      return m ? { line: Number(m[1]), message: m[2].trim() } : null;
    default: return null;
  }
}

// JSON.parse says what is wrong but not reliably where: find the line of the first mistake.
export function jsonError(text) {
  const src = text.replace(/^\uFEFF/, "");
  try { JSON.parse(src); return null; } catch (e) {
    const at = jsonStop(src);
    return { line: src.slice(0, at).split("\n").length, message: String(e?.message ?? e).replace(/^SyntaxError: /, "") };
  }
}

// Where a strict JSON reader stops.
function jsonStop(s) {
  let i = 0;
  const ws = () => { while (i < s.length && " \t\n\r".includes(s[i])) i++; };
  const fail = () => { throw i; };
  const lit = (w) => { if (s.startsWith(w, i)) i += w.length; else fail(); };
  const str = () => {
    i++;
    while (i < s.length && s[i] !== '"') {
      if (s[i] === "\\") { i++; if (s[i] === "u") { if (!/^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) fail(); i += 4; } else if (!'"\\/bfnrt'.includes(s[i] ?? "x")) fail(); }
      else if (s.charCodeAt(i) < 0x20) fail();
      i++;
    }
    if (s[i] !== '"') fail();
    i++;
  };
  const num = () => { const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i)); if (!m) fail(); i += m[0].length; };
  const value = () => {
    ws();
    const c = s[i];
    if (c === "{") {
      i++; ws();
      if (s[i] === "}") { i++; return; }
      for (;;) { ws(); if (s[i] !== '"') fail(); str(); ws(); if (s[i] !== ":") fail(); i++; value(); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "}") { i++; return; } fail(); }
    }
    if (c === "[") {
      i++; ws();
      if (s[i] === "]") { i++; return; }
      for (;;) { value(); ws(); if (s[i] === ",") { i++; continue; } if (s[i] === "]") { i++; return; } fail(); }
    }
    if (c === '"') return str();
    if (c === "t") return lit("true");
    if (c === "f") return lit("false");
    if (c === "n") return lit("null");
    return num();
  };
  try { value(); ws(); return i < s.length ? i : s.length; } catch (at) { return typeof at === "number" ? at : s.length; }
}
