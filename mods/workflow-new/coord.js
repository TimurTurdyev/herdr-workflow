// Coordinators of a space and the accounts a new one may start on, from what Herdr and chain report.
import { chainRoles, onMachine } from "./roles.js";

const WORKERS = ["executor", "reviewer"];

// Live terminals of the space that lead it: chain's coordinator role not handed on to a live successor,
// or the planner of a live executor or reviewer. A tab only named "coordinator" is not one, nor a shell
// left after its agent quit with the labels still on.
export function coordinatorsIn(space, terms, paneList) {
  if (!space) return [];
  const roles = chainRoles(terms);
  const live = terms.filter((t) => t.state === "live" && t.address && t.program?.agent !== false);
  const planners = new Set(live.filter((t) => WORKERS.includes(t.labels?.["chain.role"]))
    .map((t) => onMachine(t.address, t.labels?.["chain.planner"])).filter(Boolean));
  const tabs = new Map(space.tabs.map((t) => [t.id, t]));
  const tabOf = new Map(paneList.filter((p) => p.terminal && tabs.has(p.tab)).map((p) => [p.terminal, p.tab]));
  return live.filter((t) => {
    if (!tabOf.has(t.address)) return false;
    const r = roles.get(t.address);
    if (r) return r.role === "coordinator" && !r.handedTo;
    return planners.has(t.address);
  }).map((t) => ({ terminal: t.address, tab: tabOf.get(t.address), tabName: tabs.get(tabOf.get(t.address)).name,
    program: t.labels?.["chain.program"] ?? null }));
}

const REASONS = [
  [/вход|залогин/, "signed out"], [/исчерпан|лимит/, "limit reached"], [/не установлен/, "not installed"],
  [/заблокирован/, "blocked"], [/довер/, "folder not trusted"], [/порог/, "over threshold"], [/страж/, "not allowed here"],
];
export const shortReason = (text) => REASONS.find(([re]) => re.test(text))?.[1] ?? "unavailable";

// chain's candidates for the coordinator role, already in its order: its pick, the rest that fit, then why not.
export const accountChoices = (data) => (data?.candidates ?? []).filter((c) => c.kind)
  .map((c) => ({ program: c.program, kind: c.kind, left: c.left ?? null, why: c.out ?? null, prefer: c.chosen }));

// Coordinators started for the space whose tab has not shown up yet: their labels name the space from the start.
export function startingIn(spaceId, terms, paneList) {
  const roles = chainRoles(terms);
  const placed = new Set(paneList.map((p) => p.terminal).filter(Boolean));
  return terms.filter((t) => t.state === "live" && t.labels?.["herdr.space"] === spaceId && !placed.has(t.address)
    && roles.get(t.address)?.role === "coordinator" && !roles.get(t.address).handedTo).map((t) => t.address);
}

// The project folder of a space as the accounts panel takes it: its first terminal's, as Herdr names the space
// after it; the space's own folder is inherited from the space it was made in.
export function projectFolder(space, paneList, fallback) {
  const order = new Map(space?.tabs.map((t, i) => [t.id, i]) ?? []);
  const first = paneList.filter((p) => order.has(p.tab) && p.cwd).sort((a, b) => order.get(a.tab) - order.get(b.tab))[0];
  return first?.cwd ?? (space?.folder || fallback);
}
