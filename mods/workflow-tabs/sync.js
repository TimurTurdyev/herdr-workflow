// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The branch and distance on the Git button, read here while the Git panel hasn't run (its copy starts at its first
// show, then publishes them itself). The same reads as workflow-git' repos.js and readSync (a mod can't import
// another), each with a time limit: one that runs out leaves the button without numbers.
import { exec } from "herdr";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const git = (cwd, on, args, timeout = 5000) => exec("git", [...READ, ...args], { cwd, on, timeout });

// The repository a place stands for, kept a minute: its own; in a folder with repositories below it (at most three
// levels, hidden folders, node_modules and vendor skipped) the one picked there in the panel or the Git tab, else the
// first with changes, else the first.
const roots = new Map();
async function placeRoot(cwd, on, pick) {
  const id = JSON.stringify([on, cwd]), kept = roots.get(id);
  if (kept && Date.now() - kept.at < 60000) return kept.repos.includes(pick) ? pick : kept.root;
  let repos = [], root = null;
  const top = await git(cwd, on, ["rev-parse", "--show-toplevel"]);
  if (top.code === 0) root = top.stdout.trim();
  // Home and above: no scan, it would walk Library and ask macOS for other apps' data.
  else if (cwd.split("/").filter(Boolean).length > 2) {
    const found = await exec("find", [cwd, "-mindepth", "1", "-maxdepth", "3", "-name", ".git", "-prune", "-print", "-o", "(", "-name", ".*", "-o", "-name", "node_modules", "-o", "-name", "vendor", ")", "-prune"], { cwd, on, timeout: 10000 });
    repos = found.code === 0 ? found.stdout.split("\n").filter(Boolean).map((g) => g.slice(0, -"/.git".length)).sort().slice(0, 15) : [];
    for (const repo of repos) {
      const r = await git(repo, on, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], 10000);
      if (r.code === 0 && r.stdout) { root = repo; break; }
    }
    root ??= repos[0] ?? null;
  }
  roots.set(id, { at: Date.now(), root, repos });
  return repos.includes(pick) ? pick : root;
}

// {root, on, branch, detached, upstream, ahead, behind} of the place {cwd, on}, or null outside a repository.
// pick: the repository the panel or the Git tab last showed for this place.
export async function readSync({ cwd, on }, pick = null) {
  if (!cwd) return null;
  const root = await placeRoot(cwd, on ?? null, pick);
  if (!root) return null;
  const branch = (await git(root, on, ["branch", "--show-current"])).stdout.trim();
  const head = branch || (await git(root, on, ["rev-parse", "--short", "HEAD"])).stdout.trim();
  const up = await git(root, on, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const sync = { root, on: on ?? null, branch: head, detached: !branch, upstream: null, ahead: 0, behind: 0 };
  if (up.code !== 0) return sync;
  const [behind, ahead] = (await git(root, on, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"])).stdout.trim().split(/\s+/).map(Number);
  return { ...sync, upstream: up.stdout.trim(), ahead: ahead || 0, behind: behind || 0 };
}
