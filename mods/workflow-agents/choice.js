// What the accounts panel shows for basic programs and for "Кого брать первым".
// Without prefer_options_by_role the backend rejects a basic name in `chain prefer`,
// so such a name is never an active button. Coordinator keeps that restriction.

export const NO_DATA = "нет данных";

export function basicNames(data) {
  const names = new Set();
  for (const p of data?.basic?.programs ?? []) if (p?.program) names.add(p.program);
  for (const name of data?.marked ?? []) if (typeof name === "string") names.add(name);
  for (const name of data?.allow_basic ?? []) if (typeof name === "string") names.add(name);
  return names;
}

// Enabled in this project: the place allows basic support and the mark is on.
export function enabledBasic(data) {
  if (!data?.basic?.here) return [];
  return (data.basic.programs ?? []).filter((p) => p?.enabled && p.program).map((p) => ({
    program: p.program,
    name: p.name || p.program,
    note: NO_DATA,
  }));
}

// Chips for one role, "любой свободный" first. `writable` is false for a saved choice
// the list does not offer: the chip stays, a click does not call prefer.
export function preferChoices(data, role) {
  const byRole = data?.prefer_options_by_role;
  const own = Boolean(byRole && Array.isArray(byRole[role]));
  const basic = basicNames(data);
  const enabled = new Set(enabledBasic(data).map((p) => p.program));
  let listed = (own ? byRole[role] : data?.prefer_options ?? []).filter((p) => typeof p === "string");
  // Executor may take an enabled basic program only when this backend listed it.
  // Coordinator, and an old payload, never get an active basic button.
  listed = listed.filter((p) => !basic.has(p) || (own && role === "executor" && enabled.has(p)));
  const current = data?.prefer?.[role]?.program ?? null;
  const chips = [];
  const seen = new Set();
  const add = (program) => {
    if (seen.has(program)) return;
    seen.add(program);
    chips.push(program);
  };
  add(null);
  for (const program of listed) add(program);
  // A saved basic name stays on the executor row, disabled. The coordinator row drops it:
  // the old prefer command rejects that name, and a click must not offer it.
  if (typeof current === "string" && !(role === "coordinator" && basic.has(current))) add(current);
  return chips.map((program) => ({
    program,
    writable: program === null || listed.includes(program),
  }));
}
