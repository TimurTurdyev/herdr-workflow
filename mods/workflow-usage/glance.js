// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Modified from Herdr Power Tools 2905dda: a row for each Claude profile with a limit, the block a row taller for each.
// Modified: the dense view (props `dense`): agents in two columns, the block's height from denseHeight.
// Modified: props `open` names the mod a click opens.
// Modified: a failed or empty poll and an older snapshot of the dialog keep the last good reading.
// The glance of the limits: the sidebar widget (props `{ role: "side" }`). A click on it opens
// the dialog.
//
// They never run a collection. Every TICK, while Herdr is the active app, they run the collector's
// limits step (`collect.mjs --limits`): for Claude, the statusline's cache file, a few hundred
// bytes, and limits.json, so the widget believes what the dialog does, a reset of the limit
// too; without node, they read the cache file and its age themselves. For Copilot, its user
// cache's newest reading (copilot-user-cache.json, a few KB), or the dialog's when newer. Every
// CODEX_EVERY, one small `sh` (CODEX_READ) prints the last rate_limits lines of the newest Codex
// session file, and without one the dialog's snapshot stands in. Every dashboard collection
// publishes its limits to the widget. Its refresh button reads every agent immediately using the
// same light poll. An agent turned off in Power Tools Settings (usage-agents.js) is not read.
//
// Each agent has a row for its most urgent window. Hovering previews its forecast in the shared
// footer. The rail keeps every icon and percentage, with the full reading on hover. The layout's
// `usage-side` block takes the height of its rows (SIDE_HS: SIDE_H up to two, SIDE_H3 for three, a
// row more for each more Claude profile), and only from those heights: a block of another height
// is the person's, and keeps it.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { readTextFile, exec, home, appHome, theme, settings, layout, run, checking, agents, shared, setShared, window as app } from "herdr";
import { fromCache, codexLast, codexPick, sampledCodexWeek, widgetRows, widgetForecast, levelColor, FREE_WORDS, DENSE, denseRows, denseHeight, DENSE_HS, limitBlock, shortWhen } from "./limits.js";
import { AGENTS, agentOn, agentsOn } from "./usage-agents.js";
import { WEEK_MS } from "./pace.js";
import { BasicPrograms, NO_DATA } from "./basic.js";
import { ProjectWeek, usageText } from "./project-week.js";
import { GrokQuota, paceAt } from "./grok-quota.js";
import { accounts } from "./overview.js";
import { find, showUsage, usagePanel } from "./navigation.js";
import { language, settle, tr } from "./i18n.js";
import { sh } from "./sh.js";

const CACHE = () => `${home()}/.claude/statusline/.usage-cache.json`;
const COLLECT = () => `${appHome()}/mods/workflow-usage/collect.mjs`;
// The limits step waits for the state folder's lock while a collection holds it (up to 15 s).
const LIMITS_TIMEOUT = 20_000;
const SNAPSHOT = () => `${home()}/.local/state/herdr-workflow-usage/view.json`;
const CODEX_SESSIONS = (id) => `${home()}/.codex${id ? "-" + id : ""}/sessions`;
const SIDE_ID = "usage-side", SIDE_H = 62, SIDE_H3 = 84;
// The block's height for 0 to 5 rows: one more Claude profile, one more row.
const SIDE_HS = [SIDE_H, SIDE_H, SIDE_H, SIDE_H3, 102, 120];
const DASHBOARD_LIMITS = "workflow-usage.limits";
const TICK = 60_000;
const CODEX_EVERY = 5 * 60_000;
// An account the limits step answers without is dropped at this many answers in a row.
const GONE_AFTER = 3;
// The newest Codex session file of the last two day folders (<year>/<month>/<day>), and the last
// lines of its tail with a reading (codexLast picks the newest that is no copy). The folder is the
// script's argument, never part of its text.
const CODEX_READ = `cd "$1" 2>/dev/null || exit 0
set --
for d in $(ls -d [0-9]*/[0-9]*/[0-9]* 2>/dev/null | sort | tail -n 2); do
  for f in "$d"/*.jsonl; do [ -f "$f" ] && set -- "$@" "$f"; done
done
[ $# -gt 0 ] || exit 0
f=$(ls -1t "$@" | head -n 1)
tail -c 524288 "$f" | grep '"rate_limits":{' | tail -n 8`;
const MONO = () => settings()?.font_family ?? "JetBrains Mono";
// The agents' own icons, in full color, from the app's home.
// "other": the models that are neither agent's own vendor's (issue #38), a glyph of this mod's.
export const ICON = { ...Object.fromEntries(AGENTS.map((a) => [a.id, a.icon])), grok: "icons/grok.svg", other: "mods/workflow-usage/other.svg" };
// A one-color glyph (Copilot's, `fill="currentColor"`) is tinted with the theme's text color: as
// an image it would draw black, unseen on a dark theme.
const TINT = new Set(["grok", ...AGENTS.filter((a) => a.tint).map((a) => a.id)]);
export const agentIcon = (agent, size) => (TINT.has(agent) ? svg(ICON[agent]).text_color(theme().foreground) : image(ICON[agent] ?? ICON.claude)).w(size).h(size).flex_none();

// The sidebar's rail goes by its width, as in spaces-sidebar.
const sidebarWidth = () => find(layout(), "sidebar")?.size?.px ?? Infinity;

function snapshotCodex(s, id = null) {
  const w = s?.weeks?.[id ? "codex:" + id : "codex"];
  const lx = id ? s?.codexProfiles?.[id] : s?.codex;
  const sh = [lx?.primary, lx?.secondary].find((x) => x && x.pct != null && x.resets && x.windowMinutes && x.windowMinutes < 1440);
  return {
    at: lx?.at ?? null,
    read: s?.at ?? null,
    week: w && !w.none ? { pct: w.pct, resets: w.end, windowMs: WEEK_MS, samples: w.samples ?? [], at: w.at } : null,
    short: sh ? { pct: sh.pct, resets: sh.resets, windowMs: sh.windowMinutes * 60_000 } : null,
  };
}

// Copilot's month in the dialog's snapshot, as the limits step gives it. A dated unlimited
// reading is kept: newer than a finite one, it takes the row away.
function snapshotCopilot(s) {
  const w = s?.weeks?.copilot;
  if (!w || w.at == null) return null;
  if (w.unlimited) return { at: w.at, pct: null, resets: null, start: null, entitlement: null, unlimited: true };
  if (w.none) return null;
  return { at: w.at, pct: w.pct, resets: w.end, start: w.start, entitlement: w.entitlement ?? null, unlimited: false };
}

export function snapshotLimits(s) {
  // The other Claude profiles' weeks are "claude:<id>" in the dialog's snapshot; beside them a week
  // past its reset (`stale`) is still read, as free (widgetRows).
  const named = Object.keys(s.weeks).some((k) => k.startsWith("claude:"));
  const reading = (w) => (w?.at != null ? { at: w.at, pct: w.pct ?? (named && w.stale ? 0 : null), resets: w.end ?? (named ? w.stale ?? null : null), samples: w.samples ?? [], fiveHour: w.fiveHour ?? null } : null);
  const profiles = {};
  for (const [k, w] of Object.entries(s.weeks)) if (k.startsWith("claude:") && reading(w)) profiles[k.slice(7)] = reading(w);
  const codexProfiles = Object.fromEntries(Object.keys(s.codexProfiles ?? {}).map(id => [id, snapshotCodex(s, id)]));
  return { at: s.at, ...(Object.keys(codexProfiles).length ? { codexProfiles } : {}), claude: reading(s.weeks.claude), ...(Object.keys(profiles).length ? { profiles } : {}), codex: snapshotCodex(s), copilot: snapshotCopilot(s) };
}

export function publishLimits(s) {
  if ((shared(DASHBOARD_LIMITS)?.at ?? 0) >= s.at) return;
  setShared(DASHBOARD_LIMITS, snapshotLimits(s));
}

// A reading with the windows it lacks taken from the one before.
const filled = (r, before) => ({
  ...r, ...(r.pct == null && before?.pct != null ? { pct: before.pct, resets: before.resets, samples: before.samples } : {}),
  fiveHour: r.fiveHour ?? before?.fiveHour ?? null,
});
function newer(known, next) {
  if (!known || !next) return next ?? known ?? null;
  return (next.at ?? 0) >= (known.at ?? 0) ? filled(next, known) : filled(known, next);
}
const measured = (codex) => (codex?.week || codex?.short ? codex : null);

export default class Glance {
  init(cx, role, props = null) {
    this.basic = new BasicPrograms();
    this.quota = new GrokQuota();
    this.week = new ProjectWeek();
    this.role = role;
    this.overview = props?.overview;
    if (this.overview && !checking()) settle(cx);
    this.dense = Boolean(props?.dense);
    this.opens = props?.open ?? "workflow-usage";
    this.reading = null;   // Claude's limits and the time of their reading
    this.profiles = {};    // the other Claude profiles' readings, by id: the limits step's, else the dialog's
    this.missed = {};      // answers of the limits step in a row without the account
    this.codex = null;     // { week, short, at, read }: the session file's or the snapshot's, by codexPick; `read`: when it was last looked up
    this.codexKeep = { week: null, short: null }; // codexPick's held readings and resets, by kind
    this.codexProfiles = Object.create(null);
    this.profileKeep = new Map();
    this.codexAt = 0;
    this.copilot = null;   // its month: the limits step's or the snapshot's, the newer
    this.dashboardAt = 0;
    this.pollId = 0;
    this.refreshing = false;
    this.sig = null;
    this.hoverAgent = null;
    this.shown = null;     // what render() draws: one forecast per agent with a reading
    if (checking()) return;
    cx.spawn(async (cx) => { await this.look(cx, true); });
    cx.timer.every(TICK, (cx) => {
      if (app()?.active === false) return;
      cx.notify();
      cx.spawn(async (cx) => this.look(cx, false));
    });
  }

  syncDashboard(now) {
    const update = shared(DASHBOARD_LIMITS);
    if (!update || update.at <= this.dashboardAt) return false;
    this.dashboardAt = update.at;
    this.reading = newer(this.reading, update.claude);
    for (const [id, r] of Object.entries(update.profiles ?? {})) this.profiles[id] = newer(this.profiles[id], r);
    for (const [id, r] of Object.entries(update.codexProfiles ?? {})) {
      if (measured(r) && (r.at ?? 0) >= (this.codexProfiles[id]?.at ?? 0)) this.codexProfiles[id] = { ...r, read: update.at };
    }
    const codex = measured(update.codex);
    if (codex && (codex.at ?? 0) >= (this.codex?.at ?? 0)) {
      this.codex = { ...codex, read: update.at };
      this.codexAt = update.at;
    }
    if (update.copilot && (update.copilot.at ?? 0) >= (this.copilot?.at ?? 0)) this.copilot = update.copilot;
    return this.updateShown(now);
  }

  async look(cx, forceCodex, manual = false) {
    if (this.refreshing) return;
    const id = ++this.pollId;

    if (manual) {
      this.basic.rows(cx);
      cx.spawn(async () => this.basic.refreshQuota(this.quota));
      if (this.basic.programs?.some((p) => p.program === "grok")) this.week.read(cx, this.basic.project, true);
      this.refreshing = true;
      cx.notify();
    }
    const now = Date.now();
    if (this.syncDashboard(now)) cx.notify();
    const dashboardAt = this.dashboardAt;
    try {
      const checkCodex = forceCodex || !this.codex || now - this.codexAt >= CODEX_EVERY;
      const on = (id) => agentOn(shared, id);
      const step = on("claude") || on("copilot") || on("codex") ? this.readLimits(on) : Promise.resolve(undefined);
      const [local, profiles, codex, copilot, extra] = await Promise.all([
        on("claude") ? step.then((l) => this.readClaude(l)) : null,
        on("claude") ? step.then((l) => this.readProfiles(l)) : {},
        !on("codex") ? null : checkCodex ? this.readCodex() : this.codex,
        on("copilot") ? step.then((l) => this.readCopilot(l)) : null,
        on("codex") ? step.then((l) => this.readCodexProfiles(l, forceCodex)) : null,
      ]);
      if (this.syncDashboard(Date.now())) cx.notify();
      // A dashboard collection or a manual refresh can finish while a poll is in flight.
      if (id !== this.pollId || dashboardAt !== this.dashboardAt) return;
      const answered = (await step) !== undefined;
      if (!on("claude")) {
        this.reading = null;
        this.profiles = {};
        this.missed = {};
      } else if (answered) {
        // The limits step's reading is the newest of the collector's rule: it stands.
        const reading = this.hold("default", this.reading, local);
        this.reading = reading?.pct == null ? null : reading;
        const ids = new Set([...Object.keys(this.profiles), ...Object.keys(profiles)]);
        this.profiles = Object.fromEntries([...ids].map((id) => [id, this.hold(`profile:${id}`, this.profiles[id], profiles[id])]).filter(([, r]) => r));
      } else if (local && (local.at == null || local.at + 999 >= (this.reading?.at ?? 0))) {
        // The file's own time has whole seconds only: the known peak of the same week is kept.
        if (local.resets === this.reading?.resets) local.pct = Math.max(local.pct, this.reading.pct);
        this.reading = local;
      }
      if (!on("codex")) {
        this.codexProfiles = Object.create(null);
        this.profileKeep.clear();
      } else if (extra) {
        for (const id of new Set([...Object.keys(this.codexProfiles), ...Object.keys(extra)])) {
          const key = "codex:" + id;
          this.missed[key] = extra[id] ? 0 : (this.missed[key] ?? 0) + 1;
          if (extra[id]) this.codexProfiles[id] = extra[id];
          else if (this.missed[key] >= GONE_AFTER) {
            delete this.codexProfiles[id];
            delete this.missed[key];
            this.profileKeep.delete(id);
          }
        }
      }
      this.codex = codex;
      this.copilot = copilot;
      if (checkCodex && codex?.read >= now) this.codexAt = now;
      if (this.updateShown(Date.now())) cx.notify();
    } finally {
      if (manual) {
        this.refreshing = false;
        cx.notify();
      }
    }
  }

  hold(key, known, next) {
    this.missed[key] = next ? 0 : (this.missed[key] ?? 0) + 1;
    if (next) return filled(next, known);
    return this.missed[key] < GONE_AFTER ? known ?? null : null;
  }

  updateShown(now) {
    const on = (id) => agentOn(shared, id);
    const profiles = on("claude") ? Object.keys(this.profiles ?? {}).sort().map((id) => ({ id, reading: this.profiles[id] })) : [];
    const others = on("codex") ? Object.keys(this.codexProfiles).sort().map((id, i) => ({
      id, label: "Codex " + (shared("names.hidden") ? i + 1 : id), reading: this.codexProfiles[id],
    })) : [];
    const shown = widgetRows(on("claude") ? this.reading : null, on("codex") ? this.codex : null, now, on("copilot") && !this.copilot?.unlimited ? this.copilot : null, profiles, others);
    const sig = JSON.stringify(shown);
    if (sig === this.sig) return false;
    this.sig = sig;
    this.shown = shown;
    return true;
  }

  // The collector's limits step, for the agents that are on: its `limits`, or undefined when it
  // could not run (no node).
  async readLimits(on) {
    try {
      const flags = ["claude", "copilot", "codex"].filter((a) => !on(a)).map((a) => `--no-${a}`);
      const r = await exec("node", [COLLECT(), "--limits", ...flags], { timeout: LIMITS_TIMEOUT });
      return r.code === 0 ? JSON.parse(r.stdout)?.limits ?? undefined : undefined;
    } catch {
      return undefined;
    }
  }

  // Claude's reading: the collector's limits step, else the cache file alone (the highest of the
  // window, fromCache).
  async readClaude(limits) {
    try {
      const c = limits?.claude;
      if (c === null) return null;
      if (c && typeof c === "object") {
        const w = c.week;
        return { pct: w?.pct ?? null, resets: w?.resets ?? null, samples: w?.samples ?? [], fiveHour: c.fiveHour ?? null, at: c.at ?? null };
      }
    } catch {}
    let reading, at = null;
    try { reading = fromCache(await readTextFile(CACHE())); } catch {}
    if (!reading) return null;
    try {
      const mac = app()?.platform !== "linux";
      const r = await exec("stat", mac ? ["-f", "%m", CACHE()] : ["-c", "%Y", CACHE()], { timeout: 5000 });
      const s = Number(r.stdout.trim());
      if (r.code === 0 && Number.isFinite(s)) at = s * 1000;
    } catch {}
    return { ...reading, at };
  }

  // The other Claude profiles' readings, from the limits step: { id: reading }, or undefined when
  // it could not run (then the known ones stand).
  readProfiles(limits) {
    if (limits === undefined) return undefined;
    const out = {};
    for (const [id, c] of Object.entries(limits?.claudeProfiles ?? {})) {
      const w = c?.week;
      out[id] = { pct: w?.pct ?? null, resets: w?.resets ?? null, samples: w?.samples ?? [], fiveHour: c.fiveHour ?? null, at: c.at ?? null };
    }
    return out;
  }

  // Codex's reading: the newest session file's or the snapshot's, per window kind (codexPick).
  // A file with no reading yet, or a failed look, leaves the known one.
  async readCodex(id = null, known = this.codex, keep = this.codexKeep) {
    const dashboard = shared(DASHBOARD_LIMITS);
    let file = null, snap = measured(id ? dashboard?.codexProfiles?.[id] : dashboard?.codex);
    try {
      const r = await sh(["-c", CODEX_READ, "sh", CODEX_SESSIONS(id)], { timeout: 5000 });
      if (r.code === 0 && r.stdout.trim()) file = measured(codexLast(r.stdout));
    } catch {}
    if (!file && known) return known;
    if (!snap) {
      try { snap = measured(snapshotCodex(JSON.parse(await readTextFile(SNAPSHOT()) ?? "null"), id)); } catch {}
    }
    if (!file && !snap) return null;
    const pick = (k) => {
      const x = codexPick(file && { at: file.at, r: file[k] }, snap && { at: snap.at, r: snap[k] }, keep[k]);
      keep[k] = x.keep;
      if (k !== "week" || !x.r) return x.r;
      const at = x.r === file?.week ? file.at : snap?.at;
      return sampledCodexWeek(x.r, at, [snap?.week, known?.week], x.keep?.cut);
    };
    return { week: pick("week"), short: pick("short"), at: Math.max(file?.at ?? 0, snap?.at ?? 0) || null, read: file ? Date.now() : snap.read ?? null };
  }

  async readCodexProfiles(limits, refresh) {
    if (limits === undefined) return null;
    const out = Object.create(null);
    for (const id of limits.codexIds ?? []) {
      if (!id || /[\\/]/.test(id)) continue;
      const known = this.codexProfiles[id] ?? null;
      if (!this.profileKeep.has(id)) this.profileKeep.set(id, { week: null, short: null });
      const due = refresh || !known?.read || Date.now() - known.read >= CODEX_EVERY;
      out[id] = due ? await this.readCodex(id, known, this.profileKeep.get(id)) : known;
    }
    return out;
  }

  // Copilot's reading: the limits step's (its user cache), or the dialog's when newer.
  async readCopilot(limits) {
    const snap = shared(DASHBOARD_LIMITS)?.copilot ?? null;
    const best = [limits?.copilot, snap, this.copilot].filter(Boolean).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
    return best ?? null;
  }

  // The layout's widget block, 62 px, grows to 84 while it shows three rows, and back; a row more
  // for each more Claude profile (SIDE_HS). Never a block of another height: its height is the
  // person's. Run in a task, never in a draw.
  async fitBlock(cx, rows) {
    await cx.sleep(0);
    if (rows !== this.fitted) return;
    const block = find(layout(), SIDE_ID);
    const px = block?.size?.px;
    const want = this.dense ? denseHeight(rows) : SIDE_HS[Math.min(rows, SIDE_HS.length - 1)];
    // The dense view takes over a block of the author's heights too: the layout turned it on.
    const own = this.dense ? [...DENSE_HS, ...SIDE_HS] : SIDE_HS;
    if (!block || px === want || !own.includes(px)) return;
    try { run("layout.resize", { id: SIDE_ID, px: want }); } catch {}
  }

  render(cx) {
    this.syncDashboard(Date.now());
    if (this.overview) return this.summary(cx);
    const rows = [...(this.shown ?? [])];
    this.accountRows = this.shown ?? [];
    const names = [];
    for (const p of this.basic.rows(cx)) {
      const name = p.name || p.program;
      if (p.program !== "grok") { names.push({ name, amount: NO_DATA, tip: `${name}: ${NO_DATA}` }); continue; }
      const group = this.week.read(cx, this.basic.project);
      const quota = this.quota.read(cx);
      const usage = usageText(group, "7 дней");
      const now = Date.now();
      const block = quota.pct == null ? null : limitBlock(quota.pct, quota.reset, WEEK_MS, paceAt(quota.measured, now));
      if (!block) { names.push({ name, amount: quota.amount, tip: `${name} · ${quota.detail} · ${usage}` }); continue; }
      const row = {
        agent: "grok", key: "grok", label: name, weekly: true, pct: Math.round(block.pct),
        even: Math.round(block.even * 2) / 2, level: block.level, old: false, rate: null,
        // The only row has to be the one the footer can speak for.
        primary: rows.length === 0,
        words: `resets ${shortWhen(block.resets, now)}`,
        tip: `${name} week · ${Math.round(block.pct)}% used · ${quota.detail} · ${usage}`,
      };
      const at = rows.findIndex((r) => r.agent === "copilot");
      if (at < 0) rows.push(row); else rows.splice(at, 0, row);
    }
    const count = rows.length + names.length;
    if (!checking() && (this.shown || names.length || rows.length) && this.fitted !== count) {
      this.fitted = count;
      cx.spawn(async (cx) => this.fitBlock(cx, count));
    }
    const t = theme(), width = sidebarWidth();
    if (width < 160) return v_flex().size_full().items_center().pb(2).child(this.rail(t, rows, names)).child(this.refreshButton(t));
    return this.dense ? this.denseSide(t, rows, width, names) : this.side(t, rows, width, names);
  }

  summary(cx) {
    const t = theme(), ru = language() === "ru", narrow = sidebarWidth() < 160;
    const basic = this.basic.rows(cx);
    const quota = checking() ? null : this.quota.read(cx);
    const source = { claude: this.reading, profiles: this.profiles, codex: this.codex, codexProfiles: this.codexProfiles, copilot: this.copilot };
    const rows = accounts(source, agentsOn(shared), basic, quota, Date.now(), shared("names.hidden") === true, ru);
    const period = shared("workflow-usage.period") === "short" ? "short" : "week";
    const title = period === "week" ? (ru ? "Неделя" : "Week") : (ru ? "5 часов" : "5 hours");
    const visible = rows.filter(r => r.active && (r.week || r.short));
    const show = key => usagePanel() ? showUsage(key) : this.open();
    const box = v_flex().size_full().min_h(0).border_t(1).border_color(t.border).px(narrow ? 2 : 14).py(4);
    const head = h_flex().flex_none().items_center().h(23).text_size(12).gap(4);
    const open = div().id("usage-open").flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground)
      .cursor_pointer().tooltip(tr("Usage")).hover(st => st.text_color(t.accent)).on_click(() => show(null));
    if (narrow) return box.items_center().justify_center()
      .child(open.flex_none().child(svg("mods/workflow-usage/meter.svg").size(15)))
      .child(this.refreshButton(t));
    head.child(open.child(tr("Usage")))
      .child(div().id("usage-period").text_size(11).rounded(4).px(4).py(2).text_color(t.muted).cursor_pointer()
        .hover(st => st.bg(t.hover).text_color(t.foreground)).tooltip(ru ? "Сменить период" : "Change period")
        .on_click(() => setShared("workflow-usage.period", period === "week" ? "short" : "week")).child(title + " ⇄"))
      .child(this.refreshButton(t));
    const body = v_flex().id("usage-list").flex_1().min_h(0).overflow_y_scrollbar().mode("hover");
    if (!visible.length) body.child(div().py(4).truncate().text_size(11).text_color(t.muted)
      .child(!this.shown ? (ru ? "Загрузка..." : "Loading...") : (ru ? "Нет активных лимитов" : "No active limits")));
    for (const [i, row] of visible.entries()) {
      const block = row[period];
      const amount = !block ? "—" : block.pct > 0 && block.pct < 1 ? "<1%" : Math.round(block.pct) + "%";
      const tip = row.label + " · " + title + " · " + amount + (row.old ? (ru ? " · старый замер" : " · old reading") : "");
      body.child(h_flex().id("usage-item-" + i).h(20).flex_none().gap(6).px(2).items_center().rounded(4).text_size(11.5)
        .cursor_pointer().tooltip(tip).hover(st => st.bg(t.hover)).on_click(() => show(row.key))
        .child(div().flex_1().min_w(0).truncate().child(row.label))
        .child(div().w("31%").h(4).rounded(2).bg(t.hover)
          .when(!!block, d => d.child(div().h_full().rounded(2).w(Math.max(0, Math.min(100, block.pct)) + "%")
            .bg(row.old ? t.dim : block.level === "ok" ? t.accent : levelColor(block.level, t)))))
        .child(div().w(33).text_right().font_medium().text_color(!block || row.old ? t.muted : t.foreground).child(amount)));
    }
    const count = Math.min(4, Math.max(1, visible.length)) * 2;
    if (!checking() && this.shown && this.fitted !== count) {
      this.fitted = count;
      cx.spawn(cx => this.fitBlock(cx, count));
    }
    return box.child(head).child(body);
  }

  open() { run("mod.open", { name: this.opens }); }

  refreshButton(t) {
    const b = div().id("usage-refresh").size(18).flex_none().flex().items_center().justify_center().rounded(4).text_color(t.muted)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!this.refreshing) cx.spawn(async (cx) => this.look(cx, true, true));
      });
    if (this.refreshing) return b.tooltip(language() === "ru" ? "Обновление расхода" : "Refreshing usage").child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900));
    return b.cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
      .tooltip(language() === "ru" ? "Обновить расход" : "Refresh usage").child(svg("mods/workflow-usage/refresh.svg").size(12));
  }

  track(t, x, h, tickH) {
    const color = x.old ? t.dim : levelColor(x.level, t);
    return div().relative().w_full().h(h).flex_none().rounded(h / 2).bg(t.hover)
      .child(div().absolute().left(0).top(0).h_full().w(`${Math.max(0, Math.min(100, x.pct))}%`).rounded(h / 2).bg(color))
      .when(tickH > 0, (d) => d.child(div().absolute().left(`${Math.max(0, Math.min(100, x.even))}%`).top((h - tickH) / 2).w(2).h(tickH).ml(-1).bg(x.old ? t.dim : t.foreground)));
  }

  // Other accounts keep their own forecast. The subscription row speaks only while it is the one pointed at, or the only row.
  spoken(rows) {
    if (this.hoverAgent === "grok" || !this.accountRows?.length) return rows;
    return this.accountRows;
  }

  tip(x) {
    if (x.tip) return x.tip;
    // A profile's row is named by the profile alone: its tip says whose it is.
    const who = x.agent === "claude" && !x.label.startsWith("Claude") ? `Claude ${x.label}` : x.label;
    return `${who}${x.weekly ? " week" : x.month ? " month" : ""} · ${x.pct}% used · ${x.words}${x.rate ? ` · last hour ${x.rate}` : ""}`;
  }

  side(t, rows, width, names) {
    const el = v_flex().id("usage-side").size_full().px(16).justify_center().gap(4).cursor_pointer()
      .hover((st) => st.bg(t.hover)).on_click(() => this.open());
    for (const { name, amount, tip } of names) el.child(h_flex().id(`usage-basic-row-${name}`).h(13).items_center().gap(6).tooltip(tip)
      .child(div().flex_1().text_size(11.5).child(name)).child(div().text_size(11).text_color(t.dim).child(amount)));
    if (!rows.length) return el.child(h_flex().items_center()
      .child(div().flex_1().text_size(11.5).text_color(t.dim).child(names.length ? "" : "No reading yet"))
      .child(this.refreshButton(t)));

    const mono = MONO();
    if (rows.length === 1) {
      const x = rows[0];
      el.child(h_flex().gap(5).items_center()
        .child(agentIcon(x.agent, 12))
        .child(div().flex_1().text_size(11.5).text_color(x.old ? t.dim : t.muted).child(x.weekly ? `${x.label} week` : x.month ? `${x.label} month` : x.label))
        .child(div().font_family(mono).text_size(13).font_semibold().text_color(x.old ? t.dim : t.foreground).child(`${x.pct}%`)));
      el.child(this.track(t, x, 4, 8));
    } else {
      el.gap(5);
      for (const x of rows) {
        const key = x.key ?? x.agent;
        const row = h_flex().id(`usage-row-${key}`).h(13).gap(width < 210 ? 4 : 8).items_center()
          .when(width < 250, (d) => d.tooltip(this.tip(x)))
          .on_hover((over, cx) => {
            if (!over && this.hoverAgent !== key) return;
            this.hoverAgent = over ? key : null;
            cx.notify();
          });
        row.child(h_flex().w(width < 210 ? 62 : 74).flex_none().gap(5).items_center()
          .child(agentIcon(x.agent, 12))
          .child(div().text_size(11.5).text_color(x.old ? t.dim : t.muted).child(x.label)))
          .child(div().flex_1().min_w(0).child(this.track(t, x, 4, 8)))
          .child(div().w(32).flex_none().text_right().font_family(mono).text_size(12).font_semibold().text_color(x.old ? t.dim : t.foreground).child(`${x.pct}%`));
        el.child(row);
      }
    }

    const x = widgetForecast(this.spoken(rows), this.hoverAgent);
    const color = x.old ? t.dim : x.level === "ok" ? t.muted : levelColor(x.level, t);
    const footer = h_flex().id("usage-forecast").gap(6).items_center().text_size(11.5)
      .tooltip(x.agent ? this.tip(x) : rows.map((r) => this.tip(r)).join("\n"))
      .when(Boolean(x.agent), (d) => d.child(agentIcon(x.agent, 12)))
      .child(div().flex_1().min_w(0).truncate().text_color(color).child(x.words));
    if (x.rate && width >= 250) footer.child(div().flex_none().font_family(mono).text_size(11).text_color(t.muted).child(x.rate));
    const working = agents().filter((a) => a.status === "working").length;
    if (working) footer.child(div().size(5).rounded(2.5).flex_none().bg(t.working).loop("opacity", { from: 0.25, to: 1, period: 1600 }))
      .child(div().flex_none().text_color(t.muted).child(String(working)));
    return el.child(footer.child(this.refreshButton(t)));
  }

  // Two cells a row: icon, name, percentage, and a thin track with the even-pace tick under them.
  // The order is widgetRows' (default, the profiles by name, Codex, Copilot): a cell stays in place.
  denseSide(t, rows, width, names) {
    const el = v_flex().id("usage-side").size_full().border_t(1).border_color(t.border).px(14).pt(DENSE.top - 1).pb(DENSE.bottom)
      .gap(DENSE.gap).cursor_pointer().hover((st) => st.bg(t.hover)).on_click(() => this.open());
    if (!rows.length && !names.length) return el.justify_center().child(h_flex().items_center()
      .child(div().flex_1().text_size(11.5).text_color(t.dim).child("No reading yet"))
      .child(this.refreshButton(t)));

    const mono = MONO(), gap = 12, cellW = Math.floor((width - 28 - gap) / 2);
    const cell = (x) => {
      const key = x.key ?? x.agent, free = x.words === FREE_WORDS;
      return v_flex().id(`usage-cell-${key}`).w(cellW).h(DENSE.cell).flex_none().gap(2).tooltip(this.tip(x))
        .on_hover((over, cx) => {
          if (!over && this.hoverAgent !== key) return;
          this.hoverAgent = over ? key : null;
          cx.notify();
        })
        .child(h_flex().h(14).gap(4).items_center()
          .child(agentIcon(x.agent, 12))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(x.old || free ? t.dim : t.muted).child(x.label))
          .child(div().flex_none().font_family(mono).text_size(11.5).font_semibold().text_color(x.old || free ? t.dim : t.foreground).child(`${x.pct}%`)))
        .child(this.track(t, free ? { ...x, old: true } : x, 3, 7));
    };
    const cells = rows.map(cell);
    for (const { name, amount, tip } of names) {
      const narrow = cellW < 108;
      const box = narrow ? v_flex().justify_center() : h_flex().items_center().gap(4);
      cells.push(box.id(`usage-basic-cell-${name}`).w(cellW).h(DENSE.cell).flex_none().tooltip(tip)
        .child(div().min_w(0).truncate().text_size(narrow ? 10 : 11.5).line_height(1).child(name))
        .child(div().flex_none().text_size(narrow ? 9 : 10.5).line_height(1).text_color(t.dim).child(amount)));
    }
    const lines = [];
    for (let i = 0; i < cells.length; i += 2) lines.push(h_flex().h(DENSE.cell).flex_none().gap(gap).children(cells.slice(i, i + 2)));
    const shownRows = denseRows(cells.length), gridH = shownRows * DENSE.cell + (shownRows - 1) * DENSE.gap;
    const grid = v_flex().id("usage-cells").h(gridH).flex_none().gap(DENSE.gap).children(lines);
    el.child(lines.length > DENSE.rows ? grid.overflow_y_scroll() : grid);

    if (!rows.length) return el.child(h_flex().h(DENSE.foot).justify_end().child(this.refreshButton(t)));
    const x = widgetForecast(this.spoken(rows), this.hoverAgent);
    const color = x.old ? t.dim : x.level === "ok" ? t.muted : levelColor(x.level, t);
    // With several Claude profiles the line says whose forecast it is.
    const whose = x.agent === "claude" && rows.filter((r) => r.agent === "claude").length > 1 ? `${x.label}${x.words === FREE_WORDS ? " - " : ": "}` : "";
    const footer = h_flex().id("usage-forecast").h(DENSE.foot).flex_none().gap(6).items_center().text_size(11.5)
      .tooltip(x.agent ? this.tip(x) : rows.map((r) => this.tip(r)).join("\n"))
      .when(Boolean(x.agent), (d) => d.child(agentIcon(x.agent, 12)))
      .child(div().flex_1().min_w(0).truncate().text_color(color).child(`${whose}${x.words}`));
    if (x.rate) footer.child(div().flex_none().font_family(mono).text_size(11).text_color(t.muted).child(x.rate));
    const working = agents().filter((a) => a.status === "working").length;
    if (working) footer.child(div().size(5).rounded(2.5).flex_none().bg(t.working).loop("opacity", { from: 0.25, to: 1, period: 1600 }))
      .child(div().flex_none().text_color(t.muted).child(String(working)));
    return el.child(footer.child(this.refreshButton(t)));
  }

  rail(t, rows, names) {
    const el = v_flex().id("usage-rail").flex_1().w_full().items_center().justify_center().gap(2).cursor_pointer()
      .hover((st) => st.bg(t.hover)).on_click(() => this.open());
    if (!rows.length && !names.length) return el.child(div().text_size(11.5).text_color(t.dim).child("—"));
    if (names.length) el.min_h(0).overflow_y_scroll().justify_start();
    for (const x of rows) {
      el.child(v_flex().id(`usage-rail-${x.key ?? x.agent}`).items_center().tooltip(this.tip(x))
        .child(h_flex().gap(2).items_center().h(14)
          .child(agentIcon(x.agent, 10))
          .child(div().font_family(MONO()).text_size(10.5).font_semibold().text_color(x.old ? t.dim : levelColor(x.level, t)).child(`${x.pct}%`)))
        .child(div().w(28).child(this.track(t, x, 2, 0))));
    }
    for (const { name, amount, tip } of names) el.child(v_flex().id(`usage-basic-rail-${name}`).items_center().flex_none().tooltip(tip)
      .child(div().text_size(10).line_height(1).child(name))
      .child(div().text_size(9).line_height(1).text_color(t.dim).child(amount)));
    return el;
  }
}
