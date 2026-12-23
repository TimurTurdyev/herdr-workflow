// Chain roles of terminals, from their labels (`terminals()`, as `hc ls --json` plus labels).
// A coordinator that handed off keeps its chain.role label: it counts as handed while someone further along
// its chain of handoffs is live. Links come from chain.handed_to on the old one and, past a closed one, from
// chain.handoff_from on the new one, so a closed middle terminal does not break the chain.
const ROLES = ["coordinator", "executor", "reviewer"];

// A label names a terminal on its own machine: "t8h" next to "box/t7k" is "box/t8h".
export const onMachine = (address, id) => !id || id.includes("/") || !address.includes("/") ? id : `${address.split("/")[0]}/${id}`;

// address -> { role, handedTo }: handedTo is the furthest live successor, the one acting now.
export function chainRoles(terms) {
  const byAddress = new Map(terms.filter((t) => t?.address).map((t) => [t.address, t]));
  const next = new Map();
  for (const t of byAddress.values()) {
    const to = t.labels?.["chain.handed_to"];
    if (to) next.set(t.address, onMachine(t.address, to));
  }
  for (const t of byAddress.values()) {
    const from = onMachine(t.address, t.labels?.["chain.handoff_from"]);
    // chain labels the new one first and the old one only once the new one has started: a live old one waits for that.
    if (from && !next.has(from) && byAddress.get(from)?.state !== "live") next.set(from, t.address);
  }
  const out = new Map();
  for (const t of byAddress.values()) {
    let handedTo = null;
    const seen = new Set([t.address]);
    for (let a = next.get(t.address); a && !seen.has(a); a = next.get(a)) {
      seen.add(a);
      if (byAddress.get(a)?.state === "live") handedTo = a;
    }
    const role = ROLES.includes(t.labels?.["chain.role"]) ? t.labels["chain.role"] : null;
    if (handedTo) out.set(t.address, { role: "coordinator", handedTo });
    else if (role) out.set(t.address, { role, handedTo: null });
  }
  return out;
}

// The terminal part of an address, for showing it after a name that already sits on its machine.
export const shortAddress = (address) => String(address ?? "").split("/").pop();

// Whether a shown name already says the role as a word ("coordinator", "workflow-coord", "exec"), not inside one ("coordinates").
const SHORT = { coordinator: "coord", executor: "exec", reviewer: "review" };
export const namesRole = (name, role) => String(name ?? "").toLowerCase().split(/[^a-z]+/).some((w) => w === role || w === SHORT[role]);
