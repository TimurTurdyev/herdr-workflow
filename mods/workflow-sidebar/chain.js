// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Each agent's account and chain role for the list. The role and a launched agent's account are its
// chain labels; an agent started by hand gets the account chain finds (`chain accounts`, the panel's
// source). That call runs in one copy at a time, at most every 30 s, and not while the workflow-agents
// panel has just published the same data. Without chain it asks again only after a while.
import { home, panes, spaces, shared, setShared, agents, window } from "herdr";
import { chainRoles } from "./roles.js";
import * as cli from "./chain-cli.js";
import { tr } from "./i18n.js";

export const EVERY = 30_000;
const MISSING_EVERY = 5 * 60_000;
const SHARED = "chain.agents";
const ROLES = { executor: () => tr("executor"), reviewer: () => tr("reviewer"), coordinator: () => tr("coordinator") };
const roleText = role => Object.hasOwn(ROLES, role) ? ROLES[role]() : role;

// The same folder the workflow-agents panel picks for the shown space.
export function folder() {
  const space = spaces().find(s => s.active);
  const order = new Map(space?.tabs.map((t, i) => [t.id, i]) ?? []);
  const first = panes().filter(p => order.has(p.tab) && p.cwd).sort((a, b) => order.get(a.tab) - order.get(b.tab))[0];
  return first?.cwd ?? (space?.folder || home());
}

export const hasProjectAccounts = (data = shared(SHARED)) => data?.asked === folder();

// Module scope is shared by every copy of this mod.
let reading = false;
let missing = null;

export function refresh(cx) {
  if (reading || window()?.active === false || !agents().length) return;
  if (missing && missing.path === cli.where().path && Date.now() - missing.at < MISSING_EVERY) return;
  const last = shared(SHARED);
  const asked = folder();
  if (last?.asked === asked && Date.now() - last.at < EVERY - 2000) return;
  reading = true;
  cx.spawn(async () => {
    try {
      missing = null;
      const r = await cli.run(["accounts", asked], { timeout: 30_000 });
      const d = r.code === 0 ? JSON.parse(r.stdout) : null;
      if (d) setShared(SHARED, { at: Date.now(), asked, project: d.project,
        agents: (d.agents ?? []).map(a => ({ terminal: a.terminal, program: a.program, role: a.role, in_project: a.in_project })) });
    } catch (e) {
      // No chain or a bad answer: the list goes on with labels only.
      if (e.chain?.missing) missing = { path: e.chain.path, at: Date.now() };
    } finally {
      reading = false;
    }
  });
}

// address -> { account, role, handedTo, inProject }, for live terminals. A coordinator that handed off keeps its
// label: handedTo names the one acting now.
export function accounts(all) {
  const data = shared(SHARED);
  const here = hasProjectAccounts(data);
  const found = new Map((data?.agents ?? []).map(a => [a.terminal, a]));
  const roles = chainRoles(all);
  const out = new Map();
  for (const k of all) {
    const labels = k.labels ?? {};
    const row = found.get(k.address);
    const known = roles.get(k.address);
    const role = known?.handedTo ? tr("former coordinator") : roleText(known?.role ?? labels["chain.role"] ?? null);
    out.set(k.address, { account: labels["chain.program"] ?? row?.program ?? null, role, handedTo: known?.handedTo ?? null,
      inProject: here && Boolean(row?.in_project) });
  }
  return out;
}

export const accountText = info => [info?.account, info?.role].filter(Boolean).join(" · ");
