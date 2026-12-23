// "Open in": the JetBrains IDE a project was opened in last, Zed.
import { exec, readTextFile, home } from "herdr";

export const IDES = { phpstorm: "PhpStorm", goland: "GoLand", pycharm: "PyCharm" };
// Herdr starts with the bare system PATH, so the launchers go by full path.
const launcher = (app) => app === "zed" ? `${home()}/.local/bin/zed` : `${home()}/Library/Application Support/JetBrains/Toolbox/scripts/${app}`;

// The repo a file belongs to, and the JetBrains IDE it (or its wrapper) was last opened in, else by marker files.
// The IDE gets the repo as well as the file, so it opens the project rather than a lone file.
export async function ideFor(dir) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir }).catch(() => null);
  if (top?.code !== 0) return null;
  const root = top.stdout.trim(), base = `${home()}/Library/Application Support/JetBrains`;
  const dirs = ((await exec("ls", ["-1", base]).catch(() => null))?.stdout ?? "").split("\n").filter((d) => /^(PhpStorm|GoLand|PyCharm)\d/.test(d));
  let best = null;
  for (const d of dirs) {
    const xml = await readTextFile(`${base}/${d}/options/recentProjects.xml`).catch(() => null);
    for (const m of (xml ?? "").matchAll(/<entry key="([^"]+)">([\s\S]*?)<\/entry>/g)) {
      const project = m[1].replace("$USER_HOME$", home());
      if (root !== project && !root.startsWith(project + "/")) continue;
      const score = (project === root ? 1e15 : 0) + Number(/"activationTimestamp" value="(\d+)"/.exec(m[2])?.[1] ?? 0);
      if (!best || score > best.score) best = { app: d.replace(/\d.*$/, "").toLowerCase(), score };
    }
  }
  if (best) return { app: best.app, project: root };
  const names = (await exec("ls", ["-1", root])).stdout.split("\n");
  const app = names.includes("composer.json") ? "phpstorm" : names.includes("go.mod") ? "goland"
    : ["pyproject.toml", "requirements.txt", "setup.py"].some((n) => names.includes(n)) ? "pycharm" : null;
  return { app, project: root };
}

// The file at a line in an IDE or Zed, with its project: the IDE opens the project rather than a lone file.
export function openIn(app, project, file, line) {
  return exec(launcher(app), app === "zed" ? [project, `${file}:${line}`] : [project, "--line", String(line), file]);
}
