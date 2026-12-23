// Cmd+click on a local text file, picture or PDF in a terminal opens it in the Editor tab of that terminal's space,
// at the line and column. Anything else (folders, other binaries, big or missing files, remote terminals) goes back
// to Herdr's usual opener.
import { exec, readTextFile, panes } from "herdr";
import { openInEditor } from "./editor-tab.js";

// The most text opened here; pictures and PDFs the editor shows as they are, whatever their size.
const MAX = 1024 * 1024;
const MEDIA = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|hei[cf]|avif|pdf)$/i;

// Kind, size, the real path, its repo root and the terminal's real folder. A symlink opens its target: saving
// replaces the file atomically, which would turn the link itself into a copy. git reports roots without symlinks too.
const PROBE = `p=$(realpath "$1") || exit 1
stat -Lf '%HT' "$p" && stat -Lf '%z' "$p" || exit 1
printf '%s\\n' "$p"
git -C "$(dirname "$p")" rev-parse --show-toplevel 2>/dev/null || printf '\\n'
[ -n "$2" ] && realpath "$2" 2>/dev/null || printf '\\n'`;

const alive = (source) => panes().some((p) => p.pane === source.pane && p.tab === source.tab);

export async function handleLink({ link, source }) {
  try {
    if (link?.kind !== "file" || !link.path || source?.machine || !source?.space || !source?.tab || !source?.pane) return "pass";
    const relative = !link.path.startsWith("/");
    if (relative && !source.cwd) return "pass";
    const r = await exec("sh", ["-c", PROBE, "link", link.path, source.cwd ?? ""], { timeout: 5000, ...(relative ? { cwd: source.cwd } : {}) });
    if (r.code !== 0) return "pass";
    const [kind, size, path, top, cwd] = r.stdout.split("\n");
    const media = MEDIA.test(path);
    if (kind !== "Regular File" || !(media || Number(size) <= MAX)) return "pass";
    const text = media ? "" : await readTextFile(path).catch(() => null);
    if (text === null || text.includes("\0")) return "pass";
    if (!alive(source)) return "pass";
    const root = top && path.startsWith(top + "/") ? top : path.replace(/\/[^/]*$/, "");
    const rel = path.slice(root.length + 1);
    // Files and Git follow the Editor tab to "home": the terminal's folder if the file is in it, else the file's repo.
    const home = cwd && path.startsWith(cwd + "/") ? source.cwd : root;
    const at = Math.max(0, (link.column ?? 1) - 1);
    openInEditor(source.space, { from: source.tab, place: { cwd: home, on: null },
      file: { path: `${root}/${rel}`, on: null, select: link.line ? { line: link.line, start: at, end: at } : null } });
    return "handled";
  } catch {
    return "pass";
  }
}
