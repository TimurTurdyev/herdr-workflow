// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The repositories a place stands for besides the one it is in.
import { exec } from "herdr";

// A folder that is not a repo itself (a project home with repos inside): its repos, at most
// two levels down (hidden folders like .worktrees skipped), and the one picked in it. The list is cached for a minute.
export const nested = globalThis[Symbol.for("herdr.workflowGit.nested")] ??= new Map();
export const picked = globalThis[Symbol.for("herdr.workflowGit.picked")] ??= new Map();

export async function nestedRepos(cwd, on) {
  const id = JSON.stringify([on, cwd]), cached = nested.get(id);
  if (cached && Date.now() - cached.at < 60000) return cached.repos;
  // Home and above: no scan, it would walk Library and ask macOS for other apps' data.
  if (cwd.split("/").filter(Boolean).length <= 2) return { repos: [], counts: {} };
  const found = await exec("find", [cwd, "-mindepth", "1", "-maxdepth", "3", "-name", ".git", "-prune", "-print", "-o", "(", "-name", ".*", "-o", "-name", "node_modules", "-o", "-name", "vendor", ")", "-prune"], { cwd, on });
  const repos = found.code === 0 ? found.stdout.split("\n").filter(Boolean).map((git) => git.slice(0, -"/.git".length)).sort().slice(0, 15) : [];
  const counts = {};
  for (const repo of repos) {
    const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], { cwd: repo, on });
    counts[repo] = r.code === 0 ? r.stdout.split("\0").filter(Boolean).length : 0;
  }
  const result = { repos, counts };
  nested.set(id, { at: Date.now(), repos: result });
  return result;
}
