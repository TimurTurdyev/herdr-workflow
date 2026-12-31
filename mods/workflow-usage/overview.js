import { limitBlock, freeBlock } from "./limits.js";
import { WEEK_MS, HOUR_MS } from "./pace.js";

const SHORT = 5 * HOUR_MS;
const FRESH = 6 * HOUR_MS;

export function accounts(source, enabled, basic, quota, now, hidden, ru) {
  const rows = [];
  // A fresh reading speaks for the window after its reset too: nothing used yet.
  const fresh = (at) => at != null && now - at <= FRESH;
  const add = (key, label, at) => {
    const row = { key, label, at: at ?? null, old: at != null && now - at > FRESH, week: null, short: null, extra: [] };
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
      const free = ids.length > 0 || fresh(value?.at);
      row.week = measure(value, WEEK_MS, free);
      row.short = measure(value?.fiveHour, SHORT, free);
    };
    profile("claude", ids.length ? "default" : "Claude", source.claude);
    ids.forEach((id, i) => profile("claude:" + id, hidden ? "Claude " + (i + 1) : id, source.profiles[id]));
  }
  if (enabled.includes("codex")) {
    const profile = (key, label, c) => {
      const short = c?.short;
      const row = add(key, label, c?.at ?? c?.week?.at);
      // An idle session file is not an old reading; one not looked up for hours is.
      row.old = c?.read != null && !fresh(c.read);
      row.week = measure(c?.week, WEEK_MS, fresh(row.at));
      const block = measure(short, short?.windowMs, short?.windowMs === SHORT && fresh(row.at));
      if (block && short.windowMs === SHORT) row.short = block;
      else if (block) row.extra.push({ label: Math.round(short.windowMs / 60000) + (ru ? " мин" : " min"), block });
    };
    profile("codex", "Codex", source.codex);
    Object.keys(source.codexProfiles ?? {}).sort().forEach((id, i) => {
      profile("codex:" + id, "Codex " + (hidden ? i + 1 : id), source.codexProfiles[id]);
    });
  }
  if (enabled.includes("copilot") && source.copilot) {
    const c = source.copilot;
    const row = add("copilot", "Copilot", c.at);
    const block = c.start && !c.unlimited && measure(c, c.resets - c.start);
    if (block) row.extra.push({ label: ru ? "Месяц" : "Month", block });
    if (c.unlimited) row.label += ru ? " (без лимита)" : " (unlimited)";
  }
  // Grok's week is the account's: the open project decides nothing here.
  const known = quota && (quota.reset > now || fresh(quota.measured));
  const programs = known && !basic.some((p) => p.program === "grok") ? [...basic, { program: "grok", name: "Grok" }] : basic;
  for (const [i, p] of programs.entries()) {
    const q = p.program === "grok" ? quota : null;
    const row = add(p.program, hidden ? (q ? "Grok" : (ru ? "Профиль " : "Profile ") + (i + 1)) : p.name || p.program, q?.measured);
    if (q?.reset > now) row.week = measure({ pct: q.pct, resets: q.reset }, WEEK_MS, false, Math.min(q.measured ?? now, now));
    else if (q && fresh(q.measured)) row.week = freeBlock(0, q.reset ?? q.ended, now);
  }
  for (const row of rows) {
    const blocks = [row.week, row.short, ...row.extra.map(x => x.block)];
    if (blocks.every(b => !b || b.free)) row.old = false;
    row.active = blocks.some(b => b?.pct > 0) || (fresh(row.at) && Boolean(row.week || row.short));
  }
  return rows.sort((a, b) => Number(b.active) - Number(a.active) || (b.week?.pct ?? -1) - (a.week?.pct ?? -1));
}
