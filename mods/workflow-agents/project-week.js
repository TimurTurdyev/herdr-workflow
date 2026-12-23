// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { appHome, exec, shared, setShared } from "herdr";

const KEY = "workflow-usage.projectWeek";
const TTL = 5 * 60_000;
const day = (t) => [t.getFullYear(), String(t.getMonth() + 1).padStart(2, "0"), String(t.getDate()).padStart(2, "0")].join("-");

export function estimatedUsd(cost) {
  if (!Number.isFinite(cost)) return "нет данных";
  if (cost > 0 && cost < 0.01) return "<$0.01";
  return `≈$${cost.toFixed(2)}`;
}

export function tokenCount(group, amount = group?.T) {
  if (!group || (group.T === 0 && group.partialTokens !== false)) return null;
  return group.partialTokens ? `≥${amount}` : String(amount);
}

export function usageText(group, period, amount = group?.T) {
  const count = tokenCount(group, amount);
  const figures = [period];
  if (count != null) figures.push(`${count} ток.`);
  else figures.push(group ? "токены неизвестны" : "нет данных");
  if (group?.cost != null) figures.push(estimatedUsd(group.cost));
  return figures.join(" · ");
}

const key = (path) => /^[a-z]:[\\/]/i.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path;

export function publishWeek(doc, full = false) {
  if (!Array.isArray(doc?.rows) || !Number.isFinite(doc.at)) return;
  const previous = shared(KEY), now = Date.now();
  if (previous?.at <= now && (previous.at > doc.at || (previous.at === doc.at && !full))) return;
  const last = new Date(doc.at), first = new Date(doc.at);
  first.setDate(first.getDate() - 6);
  const from = day(first), to = day(last);
  const projects = {};
  const unresolved = new Set();
  for (const r of doc.rows) {
    if (r.agent !== "grok" || !r.project || r.d < from || r.d > to) continue;
    if (!full && r.unresolvedTree) {
      unresolved.add(r.unresolvedTree);
      continue;
    }
    const count = (r.in ?? 0) + (r.out ?? 0) + (r.cr ?? 0) + (r.cw ?? 0) + (r.unclassified ?? 0);
    const path = key(r.project);
    const total = projects[path] ??= { T: 0, cost: 0, partialTokens: false };
    total.T += count;
    if (r.partialTokens) total.partialTokens = true;
    total.cost = total.cost == null || !Number.isFinite(r.cost) ? null : total.cost + r.cost;
  }
  if (unresolved.size && previous?.full && fresh(previous, now)) return;
  setShared(KEY, { at: doc.at, projects, full, unresolved: [...unresolved] });
}

const fresh = (report, now) => report?.at <= now && now - report.at < TTL && day(new Date(now)) === day(new Date(report.at));

export class ProjectWeek {
  read(cx, project, force = false) {
    if (!project) return null;
    const now = Date.now(), report = shared(KEY);
    const cached = fresh(report, now);
    const throttled = this.lastRead <= now && now - this.lastRead < 30_000;
    if (!this.pending && (force || (!cached && !throttled))) {
      this.pending = true;
      cx.spawn(async (cx) => {
        try {
          await cx.sleep(0);
          if (!force && fresh(shared(KEY), Date.now())) return;
          const file = `${appHome()}/mods/workflow-usage/collect.mjs`;
          const r = await exec("node", [file, "--no-state", "--no-devcontainers", "--no-claude", "--no-codex", "--no-copilot", "--no-rg"], { timeout: 60_000 });
          if (r.code === 0) publishWeek(JSON.parse(r.stdout));
        } catch {} finally {
          this.pending = false;
          this.lastRead = Date.now();
          cx.notify();
        }
      });
    }
    if (!cached) return null;
    const path = key(project);
    if (report.unresolved?.some((tail) => path.endsWith("/" + (/^[a-z]:/i.test(path) ? tail.toLowerCase() : tail)))) return null;
    return report.projects[path] ?? null;
  }
}
