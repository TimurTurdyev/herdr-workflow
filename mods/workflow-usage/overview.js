import { limitBlock, freeBlock } from "./limits.js";
import { WEEK_MS, HOUR_MS } from "./pace.js";

const SHORT = 5 * HOUR_MS;

export function accounts(source, enabled, basic, quota, now, hidden, ru) {
  const rows = [];
  const add = (key, label, at) => {
    const row = { key, label, at: at ?? null, old: at != null && now - at > 6 * HOUR_MS, week: null, short: null, extra: [] };
    rows.push(row);
    return row;
  };
  const measure = (v, duration, free = false, time = now) => {
    if (!Number.isFinite(v?.pct) || !Number.isFinite(v.resets) || !(v.resets > 0) || !(duration > 0)) return null;
    return limitBlock(v.pct, v.resets, duration, time) ?? (free ? freeBlock(v.pct, v.resets, now) : null);
  };
  if (enabled.includes("claude")) {
    const ids = Object.keys(source.profiles ?? {}).sort();
    const profile = (key, label, value) => {
      const row = add(key, label, value?.at);
      row.week = measure(value, WEEK_MS, ids.length > 0);
      row.short = measure(value?.fiveHour, SHORT, ids.length > 0);
    };
    profile("claude", ids.length ? "default" : "Claude", source.claude);
    ids.forEach((id, i) => profile("claude:" + id, hidden ? "Claude " + (i + 1) : id, source.profiles[id]));
  }
  if (enabled.includes("codex")) {
    const c = source.codex, short = c?.short;
    const row = add("codex", "Codex", c?.at ?? c?.week?.at);
    row.week = measure(c?.week, WEEK_MS);
    const block = measure(short, short?.windowMs);
    if (block && short.windowMs === SHORT) row.short = block;
    else if (block) row.extra.push({ label: Math.round(short.windowMs / 60000) + (ru ? " мин" : " min"), block });
  }
  if (enabled.includes("copilot") && source.copilot) {
    const c = source.copilot;
    const row = add("copilot", "Copilot", c.at);
    const block = c.start && !c.unlimited && measure(c, c.resets - c.start);
    if (block) row.extra.push({ label: ru ? "Месяц" : "Month", block });
    if (c.unlimited) row.label += ru ? " (без лимита)" : " (unlimited)";
  }
  for (const [i, p] of basic.entries()) {
    const q = p.program === "grok" ? quota : null;
    const row = add(p.program, hidden ? (q ? "Grok" : (ru ? "Профиль " : "Profile ") + (i + 1)) : p.name || p.program, q?.measured);
    if (q?.reset > now) row.week = measure({ pct: q.pct, resets: q.reset }, WEEK_MS, false, Math.min(q.measured ?? now, now));
  }
  for (const row of rows) {
    const blocks = [row.week, row.short, ...row.extra.map(x => x.block)];
    if (row.key === "codex" || blocks.every(b => !b || b.free)) row.old = false;
    row.active = blocks.some(b => b?.pct > 0);
  }
  return rows.sort((a, b) => Number(b.active) - Number(a.active) || (b.week?.pct ?? -1) - (a.week?.pct ?? -1));
}
