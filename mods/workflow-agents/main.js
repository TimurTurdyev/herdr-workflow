// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Chain accounts: which agent accounts this project may take, what is left in each, who works where,
// and the coordinator handoff by hand. Everything is read and written through the chain command:
// a mod may write only under ~/.config/herdr-app, and the marks live in the project's kitchen.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, home, checking, spaces, panes, terminals, theme, props, run, shared, setShared, closeOverlay, readTextFile, pickFiles, settings, knownAgents, window as app } from "herdr";
import { chainRoles } from "./roles.js";
import { watchModels } from "./models.js";
import { teamSummary, teamFooter, TeamEditor, describe, reason, targetControls } from "./team.js";
import * as alias from "./alias.js";
import { places, hiding, appIcon, statusMark, STATUS } from "./names.js";
import { GrokQuota } from "./grok-quota.js";
import { ProjectWeek, usageText } from "./project-week.js";
import { enabledBasic, preferChoices } from "./choice.js";
import * as cli from "./chain-cli.js";
import { AreasEditor, areasCard, areasEditor, areasFooter } from "./areas.js";
import { settle } from "./i18n.js";

// chain handoff writes its steps here while it runs.
const PROGRESS = (terminal) => `${home()}/.local/state/chain/handoff-${terminal}.json`;
const EVERY = 30_000;
const STALE_MS = 30 * 60_000;
// Two starts of up to 30 s and up to 120 s for the message to the old one fit with room to spare.
const HANDOFF_MS = 300_000;
const CHEVRON = (open) => `mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`;
const GAP = 10;
const WINDOWS = [["five_hour", "5 часов"], ["seven_day", "неделя"]];
const usedIn = (w, now) => Number.isFinite(w?.used) && (w.resets == null || w.resets > now) ? w.used : null;
// Agent rows: role, account, tab and the handoff button line up across rows.
const AGENT = { role: 96, account: 104, tab: 70, action: 78 };
const NARROW = 560;

// The acting coordinator, only when the handoff still points at that live terminal's own place.
export function actingPlace(agent, seen) {
  const id = agent?.handed_to;
  if (!id || agent.handed_alive !== true) return null;
  const place = seen?.get(id) ?? null;
  if (!place || place.terminal !== id) return null;
  return place;
}

// The row's own place. A coordinator who already handed off is not focused: the link above is.
export function rowPlace(agent, seen) {
  if (agent?.handed_to && agent.handed_alive === true) return null;
  const place = seen?.get(agent?.terminal) ?? null;
  if (!place || place.terminal !== agent.terminal) return null;
  return place;
}

const hhmm = (s) => {
  const d = new Date(s * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const when = (s, now) => {
  if (s - now < 86_400) return hhmm(s);
  const d = new Date(s * 1000);
  return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} ${hhmm(s)}`;
};
const ago = (s, now) => {
  const m = Math.max(0, Math.round((now - s) / 60));
  return m < 60 ? `${m} мин назад` : `${Math.round(m / 60)} ч назад`;
};
function usageReport(row, threshold, now) {
  const windows = WINDOWS.map(([key, label]) => {
    const used = usedIn(row.usage?.[key], now);
    return { label, used, limit: threshold?.[key] ?? 100 };
  });
  const known = windows.filter((w) => w.used != null);
  if (!known.length) return { group: 3, remaining: 0, note: "Лимиты неизвестны" };
  const limiting = known.reduce((a, b) => a.limit - a.used <= b.limit - b.used ? a : b);
  const remaining = 100 - Math.max(...known.map((w) => w.used));
  const missing = windows.find((w) => w.used == null);
  const stale = !row.data_at || (now - row.data_at) * 1000 > STALE_MS;
  const notes = [];
  if (missing) notes.push(`${missing.label}: нет данных`);
  if (stale) notes.push(row.data_at ? `данные устарели, ${ago(row.data_at, now)}` : "время измерения неизвестно");
  return { group: stale ? 2 : missing ? 1 : 0, remaining, limiting, note: notes.join(", ") };
}

const ROLES = { executor: "исполнитель", reviewer: "ревьюер", coordinator: "координатор" };
const RANK = { coordinator: 0, executor: 1, reviewer: 2 };
const PREFER = [["executor", "исполнители"], ["coordinator", "координаторы"]];
const base = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop() || path;
// hc names a terminal's place "<space> / <tab>".
const spaceOf = (a) => a.where?.split(" / ")[0] || base(a.cwd) || "?";
// chain's own words for a folder the program has not accepted. The panel does not rephrase them.
const UNTRUSTED = "папка не доверена в этой программе";
const NOBODY_ERROR = "нет годной программы для координатора";
const normPath = (p) => String(p ?? "").replace(/\/+$/, "");

// No fallback on the rule is chain's "Спросить". Anything else with an empty goal is simply nobody fit.
function ruleAsks(route) {
  const rule = route?.rule;
  if (!rule || typeof rule !== "object") return false;
  if (rule.fallback == null) return true;
  return (route.reasons || []).some((s) => String(s).includes("Спросить"));
}

function handoffGoal(route) {
  const named = describe(route?.actual);
  if (named) return named;
  return ruleAsks(route) ? "Спросить" : "годного аккаунта нет";
}

// One line per account. chain repeats the same "program: reason" while it walks the pool; the second copy adds nothing.
function accountReasons(route, candidates) {
  const rows = new Map();
  for (const r of candidates ?? []) {
    if (!r?.program || rows.has(r.program)) continue;
    rows.set(r.program, {
      program: r.program,
      out: r.out || "",
      left: Number.isFinite(r.left) ? r.left : null,
      trust: r.out === UNTRUSTED,
    });
  }
  const seen = new Set();
  for (const raw of route?.reasons ?? []) {
    const text = String(raw).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const cut = text.indexOf(": ");
    const program = cut > 0 ? text.slice(0, cut) : "";
    const why = cut > 0 ? text.slice(cut + 2) : text;
    let row = program ? rows.get(program) : null;
    if (program && !row) {
      row = { program, out: "", left: null, trust: false };
      rows.set(program, row);
    }
    if (!row) {
      if (why) rows.set(`plain:${text}`, { program: "", out: why, left: null, trust: why === UNTRUSTED });
      continue;
    }
    if (why === UNTRUSTED) row.trust = true;
    if (!row.out) row.out = why;
    else if (why && why !== row.out && !row.out.split("; ").includes(why)) row.out = `${row.out}; ${why}`;
  }
  return [...rows.values()].filter((r) => r.out);
}

function shownReason(row) {
  return [...new Set(String(row.out ?? "").split("; ").map((part) => reason(part.trim())).filter(Boolean))].join("; ");
}

function handoffHint(c) {
  if (!c.team) {
    if (!c.pick) return hiding() ? "Годного аккаунта нет" : (c.error ?? "годного аккаунта нет");
    if (hiding()) return c.pick === c.chosen
      ? "Если аккаунт не стартует, chain попробует следующий годный."
      : "Если аккаунт не стартует, передача закончится ошибкой: другой не возьмется.";
    return c.pick === c.chosen
      ? `Если ${c.pick} не стартует, chain попробует следующий годный аккаунт.`
      : `Если ${c.pick} не стартует, передача закончится ошибкой с причиной: другой аккаунт не возьмется.`;
  }
  if (c.target) return "Разовое назначение. Перед стартом chain повторно проверит выбор.";
  if (describe(c.route?.actual)) return "Передача по действующему правилу.";
  if (accountReasons(c.route, c.candidates).some((r) => r.trust)) {
    return "Годного аккаунта нет. Откройте аккаунт и ответьте на экран доверия, затем снова нажмите Передать.";
  }
  if (ruleAsks(c.route)) return "Правило команды останавливает автоматический выбор.";
  return "Годного аккаунта нет.";
}

// Hand-pick stays when someone is still fit, including a manual-only account.
function choosable(candidates) {
  return (candidates ?? []).some((r) => r?.program && !r.out);
}

// The transfer's own space: chain may name it, else the space whose folder is the project, else the coordinator's tab.
function projectSpace(terminal, project, spaceId) {
  const list = spaces();
  const local = (s) => s && !s.machine;
  if (spaceId) {
    const named = list.find((s) => s.id === spaceId && local(s));
    if (named) return named;
  }
  const want = normPath(project);
  const byFolder = list.find((s) => {
    if (!local(s)) return false;
    const order = new Map((s.tabs ?? []).map((tab, i) => [tab.id, i]));
    const first = panes().filter((p) => order.has(p.tab) && p.cwd).sort((a, b) => order.get(a.tab) - order.get(b.tab))[0];
    return normPath(first?.cwd || s.folder) === want;
  });
  if (byFolder) return byFolder;
  const pane = panes().find((p) => p.terminal === terminal);
  return list.find((s) => local(s) && pane && (s.tabs ?? []).some((tab) => tab.id === pane.tab)) ?? null;
}
// The sidebar's agent list reads each agent's account from here and skips its own call while this is fresh.
const SHARED = "chain.agents";
const publish = (asked, d) => setShared(SHARED, { at: Date.now(), asked, project: d.project,
  agents: (d.agents ?? []).map((a) => ({ terminal: a.terminal, program: a.program, role: a.role, in_project: a.in_project })) });

async function chain(args, timeout = 30_000) {
  const r = await cli.run(args, { timeout });
  let data = null;
  try { data = JSON.parse(r.stdout); } catch { /* text or nothing */ }
  // Not chain's own refusal, which is JSON: the command itself is broken.
  if (r.code !== 0 && !data) throw cli.problem(cli.where(), false, (r.stderr || r.stdout).trim().split("\n").pop() || `код ${r.code}`);
  if (r.code !== 0) {
    const e = new Error(data?.error ?? (r.stderr || r.stdout || `chain: код ${r.code}`).trim());
    e.data = data;
    throw e;
  }
  return data;
}

// chain lists only the basic agents it finds on its own PATH, and from Herdr that PATH lacks the shell's additions:
// the project's marks tell which ones went missing instead of being off.
async function basicMarks(file) {
  if (!file) return [];
  try {
    const marks = JSON.parse(await readTextFile(file) ?? "{}").basic;
    return Array.isArray(marks) ? marks.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export default class ChainAccounts extends View {
  init(_props, cx) {
    this.overlay = props()?.overlay ?? null;
    this.fixedFolder = props()?.folder;
    // Opened from the Workflow settings: straight to the project's team setup.
    this.teamFirst = Boolean(props()?.team);
    this.areas = new AreasEditor();
    // Opened on the areas, or with a draft of them left from before.
    if (props()?.areas || this.areas.restored) this.areas.editing = true;
    this.quota = new GrokQuota();
    this.week = new ProjectWeek();
    this.team = null;
    this.data = null;
    this.error = null;
    this.problem = null;
    this.busy = null;
    this.confirm = null;
    this.result = {};
    this.open = {};
    this.width = 0;
    this.scroll = ScrollHandle.new();
    if (checking()) return;
    settle(cx);
    this.reload(cx);
    cx.timer.every(EVERY, (cx) => {
      if (app()?.active === false || this.busy || this.request?.manual) return;
      this.reload(cx);
    });
  }

  folder() {
    if (this.fixedFolder) return this.fixedFolder;
    // A space's folder is inherited from the space it was made in; Herdr names a space by its first terminal.
    const space = spaces().find((s) => s.active);
    if (space?.machine) return home();
    const order = new Map(space?.tabs.map((t, i) => [t.id, i]) ?? []);
    const first = panes().filter((p) => order.has(p.tab) && p.cwd).sort((a, b) => order.get(a.tab) - order.get(b.tab))[0];
    return first?.cwd ?? (space?.folder || home());
  }

  reload(cx, asked = this.folder(), keepError = false, manual = false) {
    if (this.asked !== asked) {
      this.projectVisit = {};
      if (this.team) {
        this.team.staying = false;
        this.team.pending = null;
        if (!this.team.dirty && !this.team.writing) this.team = null;
      }
      this.request = null;
      this.data = null;
      this.error = null;
      this.problem = null;
      this.confirm = null;
      this.result = {};
    }
    this.asked = asked;
    const request = this.request = { manual: manual || this.request?.manual, started: Date.now() };
    cx.spawn(async (cx) => {
      try {
        const d = await chain(["accounts", asked]);
        d.marked = await basicMarks(d.file);
        if (request !== this.request || asked !== this.folder()) return;
        this.data = d;
        publish(asked, d);
        // From the settings with no team here: the areas are where it starts.
        if (this.teamFirst && !d.team_project) {
          this.teamFirst = false;
          this.areas.editing = true;
        }
        this.team?.watch(d.team_project, d.team_revision, request.started);
        this.visitTeam(cx, d.team_project, manual);
        if (d.team_project === this.team?.project) watchModels(this.team, cx, chain);
        this.loadAreas(cx, asked, manual);
        if (request.manual && this.grokHere()) {
          this.projectWeek(cx, true);
          cx.spawn(async () => this.quota.refresh(d.project ?? asked));
        }
        if (!keepError) this.error = null;
        this.problem = null;
      } catch (e) {
        if (request !== this.request) return;
        this.error = String(e.message ?? e);
        this.problem = e.chain ?? null;
        // What the lost chain showed is not written over by its buttons.
        if (this.problem) {
          this.data = null;
          this.confirm = null;
        }
      }
      this.request = null;
      cx.notify();
    });
  }

  visitTeam(cx, project, manual = false) {
    const current = this.team;
    const enter = cx => {
      const currentProject = this.data?.team_project;
      this.team = currentProject ? new TeamEditor(currentProject, { restore: true }) : null;
      if (this.team && (this.team.restored || this.teamFirst)) this.team.editing = true;
      if (this.team) this.teamFirst = false;
      this.team?.load(cx, chain, true);
    };
    if (!current) { enter(cx); return; }
    if (current.project !== project) {
      if (current.writing) return;
      if (current.dirty) {
        if (!current.staying) current.pending = enter;
      } else enter(cx);
    } else if (!current.dirty && !current.writing && !current.loading && (!current.data || manual || !current.editing)) {
      current.load(cx, chain, true);
    }
  }

  // Once per reload, never from drawing: a draft is held and an answer that moved on waits for an explicit update.
  loadAreas(cx, asked, manual) {
    const a = this.areas;
    if (a.writing || a.unsupported && !manual) return;
    a.load(cx, asked, { quiet: Boolean(a.data) && a.cwd === asked && !manual });
  }

  // After the areas are saved the project's set may differ: the accounts and the team editor read again.
  areasSaved(cx) {
    this.reload(cx, this.folder(), false);
    if (this.team && !this.team.writing) this.team.refresh(cx, chain);
  }

  act(cx, key, args, timeout, done) {
    const visit = this.projectVisit;
    this.busy = key;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await chain(args, timeout);
        if (visit === this.projectVisit && done) done(r, null, cx);
      } catch (e) {
        if (visit === this.projectVisit) {
          if (done) done(null, String(e.message ?? e), cx); else this.error = String(e.message ?? e);
        }
      }
      this.busy = null;
      this.reload(cx, this.folder(), true);
      cx.notify();
    });
  }

  toggle(cx, row) {
    this.act(cx, `allow:${row.program}`, ["allow", this.data.project, "--set", `${row.program}=${row.allowed ? "off" : "on"}`], undefined, (_r, err, cx) => this.afterMark(err, cx));
  }

  // A project mark changes which profiles the team may name: the editor rereads them and keeps its draft.
  afterMark(err, cx) {
    if (err) this.error = err;
    else this.team?.refresh(cx, chain);
  }

  // Profiles the project has switched off, named under the grid where a model is missing.
  off() {
    const d = this.data;
    const basic = d.basic?.here ? (d.basic.programs ?? []).filter((p) => !p.enabled).map((p) => p.program) : [];
    return [...(d.accounts ?? []).filter((r) => !r.allowed).map((r) => r.program), ...basic];
  }

  toggleBasic(cx, p) {
    this.act(cx, `basic:${p.program}`, ["basic", this.data.project, "--set", `${p.program}=${p.enabled ? "off" : "on"}`], undefined, (_r, err, cx) => this.afterMark(err, cx));
  }

  expand(cx, key) {
    this.open[key] = !this.open[key];
    cx.notify();
  }

  // The sidebar's own jump: the panel goes, the agent's tab comes up; a helper with no tab is peeked.
  jump(place) {
    if (this.overlay) closeOverlay(this.overlay);
    if (place.pane) run("pane.focus", { pane: place.pane });
    else run("terminal.peek", { terminal: place.terminal });
  }

  ask(cx, a, target = null) {
    const c = this.confirm = { terminal: a.terminal, loading: true };
    const visit = this.projectVisit;
    cx.notify();
    cx.spawn(async cx => {
      let r, error;
      try {
        r = await chain(["handoff", "--from", a.terminal, "--dry-run",
          ...(target ? ["--target", JSON.stringify(target)] : [])], 60_000);
      } catch (e) {
        r = e.data;
        error = e.message;
      }
      if (this.confirm !== c || this.projectVisit !== visit || this.asked !== this.folder()) return;
      Object.assign(c, { candidates: r?.candidates ?? [], chosen: r?.program, pick: r?.program,
        project: r?.project, space: r?.space ?? null, route: r?.team, current: r?.current, target, error, loading: false });
      if (c.project) {
        try {
          const d = await chain(["team", "preview", "--cwd", c.project, "--row", "coordinator"]);
          if (c.project === d.project) c.team = d;
        } catch { /* Older chain and work projects use the account list. */ }
      }
      if (this.confirm === c) cx.notify();
    });
  }

  saveHandoff(cx, a) {
    const c = this.confirm;
    if (!c?.team || !c.route?.actual || this.asked !== this.folder()) return;
    const rule = { primary: c.route.actual, fallback: c.route.rule?.fallback ?? null };
    this.act(cx, "handoff-rule", ["team", "save", "--cwd", c.project, "--from", a.terminal, "--scope", "project", "--request",
      JSON.stringify({ version: c.team.version, base: c.team.base, changes: { coordinator: rule } })], 30_000,
      (_r, err) => { if (err) c.error = err; else { c.saved = true; if (this.team?.project === c.project && !this.team.dirty) this.team.data = null; } });
  }

  handoff(cx, a) {
    if (!this.confirm || this.asked !== this.folder()) return;
    const { pick, chosen, target, route, project } = this.confirm;
    this.confirm = null;
    this.open.previous = true;
    const key = `handoff:${a.terminal}`;
    const visit = this.projectVisit;
    const since = Date.now() / 1000;
    // chain's own choice goes without --program: then a failed start still gets a second account.
    const named = target ? ["--target", JSON.stringify(target), "--expect", JSON.stringify(route.actual)]
      : pick !== chosen ? ["--program", pick] : [];
    if (project) named.push("--expect-project", project);
    this.result[a.terminal] = { steps: [], text: named.length ? `передаю в ${pick}...` : "передаю..." };
    this.act(cx, key, ["handoff", "--from", a.terminal, ...named], HANDOFF_MS, (r, err) => {
      const steps = this.result[a.terminal]?.steps ?? [];
      this.result[a.terminal] = err
        ? { steps, done: true, bad: true, text: `не передан: ${err}` }
        : { steps, done: true, text: [`передан в ${r.terminal} (${r.program}) за ${r.took_s} с, записка ${r.note}`,
          ...(r.warnings ?? [])].join("; ") };
    });
    cx.spawn(async (cx) => {
      while (this.busy === key && this.projectVisit === visit) {
        await cx.sleep(1000);
        let p = null;
        try { p = JSON.parse(await readTextFile(PROGRESS(a.terminal)) ?? "null"); } catch { /* being replaced */ }
        if (this.busy !== key || this.projectVisit !== visit || !p || p.started < since - 1) continue;
        // The last step of a finished handoff is its result, shown before chain is done telling the old one.
        const steps = p.steps.map((s) => s.text);
        this.result[a.terminal] = p.done
          ? { steps: steps.slice(0, -1), done: true, bad: p.ok === false, text: steps.at(-1) }
          : { ...this.result[a.terminal], steps };
        cx.notify();
      }
    });
  }

  // Buttons sit in clickable rows: their click never reaches the row, even while disabled.
  button(t, id, label, onClick, { strong = false, disabled = false, tip = null } = {}) {
    return div().id(id).flex_none().px(8).py(3).rounded(5).text_size(12)
      .bg(strong ? t.solid : t.raised).text_color(strong ? t.solid_foreground : disabled ? t.dim : t.foreground)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)))
      .on_click((_e, cx) => { cx.stop_propagation(); if (!disabled) onClick(cx); })
      .child(label);
  }

  expander(t, key, label, extra) {
    const open = this.open[key];
    return h_flex().id(`open-${key}`).gap(8).items_center().py(7).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.expand(cx, key))
      .child(svg(CHEVRON(open)).size(12).flex_none().text_color(t.muted))
      .child(label)
      .when(Boolean(extra), (el) => el.child(extra));
  }

  count(t, n) {
    return div().flex_1().text_right().text_color(t.muted).child(String(n));
  }

  title(text) {
    return div().pb(4).text_size(13).font_semibold().child(text);
  }

  checkbox(t, id, on, busy) {
    return div().id(id).flex_none().size(16).rounded(3).border_1().border_color(t.input)
      .flex().items_center().justify_center().text_size(14)
      .bg(on ? t.accent : t.background).text_color(t.accent_foreground)
      .when(busy, (el) => el.child("."))
      .when(!busy && on, (el) => el.child(svg("mods/workflow-agents/check.svg").size(12).text_color(t.accent_foreground)));
  }

  mark(t, id, on, busy, { tip, disabled, onClick }) {
    return h_flex().id(id).w(24).flex_none().justify_center()
      .child(this.checkbox(t, `${id}-box`, on, busy))
      .tooltip(tip)
      .when(disabled, (el) => el.opacity(0.4))
      .when(!disabled, (el) => el.cursor_pointer().on_click((_e, cx) => { if (!this.busy) onClick(cx); }));
  }

  noMark() {
    return div().w(24).flex_none();
  }

  meter(t, key, w, limit, now, label) {
    const used = usedIn(w, now);
    const value = used == null ? "нет данных" : `${Math.round(used)}%`;
    return div().id(key).flex_none().whitespace_nowrap().text_color(t.foreground)
      .tooltip([`Порог передачи: ${limit}%`, used != null && w.resets ? `сброс ${when(w.resets, now)}` : null].filter(Boolean).join(", "))
      .child(`${label}: ${value}`);
  }

  limits(t, row, now, prefix) {
    return h_flex().flex_wrap().gap(GAP).items_center().child(div().text_color(t.muted).child("Использовано"))
      .children(WINDOWS.map(([key, label]) => this.meter(t, `${prefix}-${key}-${row.program}`,
        row.usage?.[key], this.data.threshold?.[key] ?? 100, now, label)));
  }

  crowd(t, program) {
    const all = (this.data.agents ?? []).filter((a) => a.program === program);
    const here = all.filter((a) => a.in_project).length;
    return div().text_color(t.muted).child(`Сессии в проекте: ${here}, всего: ${all.length}`);
  }

  reason(r) {
    return r.out ?? (r.past?.length
      ? `за порогом: ${r.past.map((p) => `${p.window === "five_hour" ? "5ч" : "неделя"} ${p.used}%`).join(", ")}` : null);
  }

  accountRow(t, r, now) {
    const d = this.data;
    const why = this.reason(r);
    const [reason, action] = (why ?? "").split(", снять - ");
    const usage = usageReport(r, d.threshold, now);
    const stale = r.data_at && (now - r.data_at) * 1000 > STALE_MS;
    let state = reason;
    if (reason === "папка не доверена в этой программе") state = "Папка проекта не в списке доверенных";
    if (reason.startsWith("исчерпан: траты до ")) state = reason.replace("исчерпан: траты", "Лимит расходов");
    if (action) state = reason.replace(/^заблокирован: ждет проверки в /, "Нужна проверка в ");
    if (!why) state = usage.note || "Доступен по свежим данным";
    if (!r.allowed) state = "Выключен в проекте";
    const key = `account-${r.program}`;
    return v_flex().border_b_1().border_color(t.border)
      .child(h_flex().gap(6).items_center()
        .child(this.mark(t, `allow-${r.program}`, r.allowed, this.busy === `allow:${r.program}`, d.project
          ? { tip: r.allowed ? "выключить в проекте" : "разрешить в проекте", onClick: (cx) => this.toggle(cx, r) }
          : { tip: "у папки нет кухни: отметки писать некуда", disabled: true }))
        .child(div().flex_1().min_w(0).child(this.expander(t, key, div().w(112).flex_none().child(r.program),
          div().flex_1().min_w(0).text_color(t.foreground).child(state)))))
      .when(this.open[key], (el) => el.child(v_flex().pl(50).pb(8).gap(3)
        .child(this.limits(t, r, now, "account"))
        .child(div().text_color(t.muted).child(!r.data_at ? "Время измерения неизвестно" :
          `${stale ? "Устаревшее измерение" : "Последнее измерение"}: ${ago(r.data_at, now)}`))
        .child(this.crowd(t, r.program))
        .when(!r.allowed && Boolean(reason), (el) => el.child(div().child(reason)))
        .when(Boolean(action), (el) => el.child(div().child(`После проверки снять блокировку: ${action}`)))
        .when(!r.default, (el) => el.child(div().text_color(t.muted).child("Вне пула по умолчанию. Запуск разрешает отметка проекта.")))));
  }

  basicRow(t, b, p) {
    const key = `basic-info-${p.program}`;
    const state = !b.here ? "Запуск запрещен здесь" : p.enabled ? "Включен" : "Выключен";
    return v_flex().border_b_1().border_color(t.border)
      .child(h_flex().gap(6).items_center()
        .child(b.here
          ? this.mark(t, `basic-${p.program}`, p.enabled, this.busy === `basic:${p.program}`, {
            tip: p.enabled ? "выключить в этом проекте" : "включить в этом проекте: агент работает без рецензента и стражей",
            onClick: (cx) => this.toggleBasic(cx, p) })
          : this.noMark())
        .child(div().flex_1().child(this.expander(t, key, div().w(112).flex_none().child(p.name || p.program), div().child(state)))))
      .when(this.open[key], (el) => el.child(v_flex().pl(50).pb(8).gap(3)
        .child(this.crowd(t, p.program))
        .child(div().text_color(t.muted).child(p.status ? "Сообщает статус" : "Не сообщает статус"))
        .children((p.lines ?? []).map((line) => div().text_color(t.muted).child(line)))));
  }

  missingRow(t, b, m) {
    // A program missing from PATH may still be unchecked if chain recognizes the mark.
    return h_flex().gap(6).items_center().py(7).border_b_1().border_color(t.border)
      .child(b.here && !m.skipped
        ? this.mark(t, `basic-${m.program}`, true, this.busy === `basic:${m.program}`, {
          tip: "выключить в этом проекте", onClick: (cx) => this.toggleBasic(cx, { program: m.program, enabled: true }) })
        : this.noMark())
      .child(div().pl(20).w(132).flex_none().child(m.program))
      .child(div().flex_1().min_w(0).child(m.skipped ? m.skipped.slice(m.skipped.indexOf("в basic ")) : "Herdr не нашел программу"));
  }

  // Marked but not found by chain from Herdr; skipped - chain drops the mark itself and says so in a warning.
  missing() {
    const d = this.data;
    const known = [...(d.basic?.programs ?? []), ...(d.accounts ?? [])].map((x) => x.program);
    return [...new Set(d.marked ?? [])].filter((p) => !known.includes(p)).map((program) => ({
      program, skipped: (d.warnings ?? []).find((w) => w.includes(`в basic ${program},`)) ?? null }));
  }

  grokHere() {
    return !spaces().find((s) => s.active)?.machine && enabledBasic(this.data).some((p) => p.program === "grok");
  }

  projectWeek(cx, force = false) {
    if (!this.grokHere()) return null;
    return this.week.read(cx, this.data.project ?? this.data.folder, force);
  }

  summary(t, now, cx) {
    const d = this.data;
    const eligible = (d.accounts ?? []).filter((r) => r.allowed && !this.reason(r));
    const ranked = eligible.map((row) => ({ row, ...usageReport(row, d.threshold, now) }))
      .sort((a, b) => a.group - b.group || b.remaining - a.remaining);
    const extra = enabledBasic(d);
    const week = this.projectWeek(cx);
    const quota = this.grokHere() ? this.quota.read(cx) : null;
    const missing = d.basic?.here && !this.open.basic ? this.missing().filter((m) => !m.skipped) : [];
    const brief = (id, name, figure, tip) => h_flex().gap(8).items_center().min_w(0)
      .child(div().id(id).min_w(0).truncate().text_size(13).font_medium().tooltip(tip).child(name))
      .child(div().min_w(0).truncate().text_size(12).tooltip(tip).text_color(t.muted).child(figure));
    return v_flex().gap(4).px(10).py(8).rounded(6).bg(t.surface).border_1().border_color(t.border)
      .child(div().text_size(12).text_color(t.muted).child("Для новой задачи"))
      .children(ranked.map(({ row, limiting, note }) => {
        const figure = limiting ? `${limiting.label} ${Math.round(limiting.used)}%` : (note || "лимиты проверены");
        const tip = [row.program, limiting ? `${limiting.label}: использовано ${Math.round(limiting.used)}%, порог ${limiting.limit}%` : "", note]
          .filter(Boolean).join(" · ");
        return brief(`summary-top-${row.program}`, row.program, figure, tip);
      }))
      .when(!eligible.length, (el) => el.child(div().text_size(12).text_color(t.muted).child("Доступных основных аккаунтов нет")))
      .children(extra.map((p) => {
        const q = p.program === "grok" && quota;
        const row = h_flex().gap(6).items_baseline().flex_wrap().text_size(12)
          .child(div().id(`summary-name-${p.program}`).text_size(13).font_medium().child(p.name))
          .child(div().id(`summary-note-${p.program}`).text_color(t.muted).child(p.program === "grok"
            ? [q?.title || "квота неизвестна", usageText(week, "7 дней")].join(" · ") : p.note));
        return v_flex().id(`summary-${p.program}`).child(row)
          .when(Boolean(q?.timing), (el) => el.child(div().text_color(t.muted).child(q.timing)))
          .when(Boolean(q?.status), (el) => el.child(div().text_color(q.error ? t.blocked : t.muted).child(q.status)));
      }))
      .when(missing.length > 0, (el) => el.child(div().id("summary-missing").text_color(t.muted)
        .child(`Herdr не нашел: ${missing.map((m) => m.program).join(", ")}`)));
  }

  // The project's marks: main accounts and the additional executors.
  accessBlock(t, now) {
    const d = this.data;
    const basic = this.basicBlock(t);
    return v_flex()
      .child(this.expander(t, "accounts", "Основные аккаунты", this.count(t, d.accounts?.length ?? 0)))
      .when(this.open.accounts, (el) => el
        .child(div().text_color(t.muted).pb(5).child(d.allow == null
          ? `Действует пул по умолчанию (${d.setup}). Отметка разрешает аккаунт в проекте.`
          : "Отметка разрешает аккаунт в проекте. Откройте строку для просмотра лимитов и сессий."))
        .children((d.accounts ?? []).map((r) => this.accountRow(t, r, now)))
        .when(d.allow != null && Boolean(d.project), (el) => el.child(h_flex().py(5)
          .child(this.button(t, "reset", "Сбросить отметки", (cx) => this.act(cx, "reset", ["allow", d.project, "--reset"], undefined, (_r, err, cx) => this.afterMark(err, cx)),
            { disabled: Boolean(this.busy), tip: "брать пул по умолчанию" })))))
      .when(Boolean(basic), (el) => el.child(basic));
  }

  basicBlock(t) {
    const d = this.data;
    const b = d.basic ?? { here: false, programs: [] };
    const found = b.programs ?? [];
    const missing = this.missing();
    if (!found.length && !missing.length) return null;
    return v_flex().child(this.expander(t, "basic", "Дополнительные исполнители",
      this.count(t, found.length + missing.length)))
      .when(this.open.basic, (el) => el
        .when(Boolean(b.note), (el) => el.child(div().text_color(t.muted).child(b.note)))
        .when(!b.here && Boolean(b.why), (el) => el.child(div().child(b.why)))
        .children(found.map((p) => this.basicRow(t, b, p)))
        .children(missing.map((m) => this.missingRow(t, b, m))));
  }

  // The account's own tab in the project space, with no first message: the person answers the trust screen.
  openTrust(cx, program) {
    const c = this.confirm;
    if (!c?.project || !program || this.asked !== this.folder()) return;
    c.opening = program;
    c.openNote = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const fail = (text) => {
        if (this.confirm !== c) return;
        c.opening = null;
        c.openNote = text;
        cx.notify();
      };
      const space = projectSpace(c.terminal, c.project, c.space);
      if (!space) return fail("Пространство проекта не найдено");
      let list;
      try {
        list = await knownAgents(space.machine ? { on: space.machine } : {});
      } catch (e) {
        return fail(hiding() ? "Не удалось открыть вкладку" : `Не удалось открыть вкладку: ${e?.message ?? e}`);
      }
      if (this.confirm !== c || this.asked !== this.folder()) return;
      const agent = (list ?? []).find((x) => x.key === program || x.run?.[0] === program);
      if (!agent?.run?.length || agent.installed === false) {
        return fail(hiding() ? "Herdr не нашел программу" : `Herdr не нашел программу ${program}`);
      }
      run("tab.new", { space: space.id, folder: c.project, argv: agent.run, focus: true });
      if (this.confirm === c) this.confirm = null;
      // The panel would cover the new tab's trust screen.
      if (this.overlay) closeOverlay(this.overlay);
      cx.notify();
    });
  }

  reasonLine(t, c, r, i) {
    const hidden = hiding();
    const why = shownReason(r);
    const left = Number.isFinite(r.left) ? `остаток ${Math.round(r.left)}%` : "";
    const id = r.program || `plain-${i}`;
    return h_flex().id(`reason-${id}`).gap(8).items_center().min_w(0).py(2)
      .when(Boolean(r.program), (el) => el.child(div().w(110).flex_none().child(hidden ? alias.label(r.program) : r.program)))
      .child(div().flex_1().min_w(0).child([why, left].filter(Boolean).join(", ")))
      .when(r.trust && Boolean(c.project) && Boolean(r.program), (el) => el.child(this.button(
        t, `open-here-${id}`, "Открыть здесь", (cx) => this.openTrust(cx, r.program),
        { disabled: Boolean(this.busy) || c.opening === r.program, tip: "Вкладка в папке проекта, без первого сообщения" })));
  }

  candidateRow(t, c, r, now) {
    const usable = !r.out;
    const picked = c.pick === r.program;
    const plain = r.out ?? (r.chosen ? "годен, chain взял бы его" : r.avoid ? `годен, ${r.avoid}: только руками` : "годен");
    const state = r.prefer ? `по настройке координаторов; ${plain}` : plain;
    return v_flex().id(`cand-${r.program}`).gap(3).py(6).px(8).rounded(4)
      .when(picked, (el) => el.bg(t.raised))
      .child(h_flex().gap(GAP).items_center()
        .child(div().flex_none().size(12).rounded(6).border_1().border_color(t.input).bg(picked ? t.accent : t.background))
        .child(div().w(110).flex_none().child(r.program))
        .child(div().flex_1().min_w(0).text_color(t.foreground).child(state)))
      .child(div().pl(22).child(this.limits(t, r, now, "candidate")))
      .when(usable, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { if (c.team) this.ask(cx, { terminal: c.terminal }, { provider: r.kind, profile: r.program });
          else { c.pick = r.program; cx.notify(); } }));
  }

  confirmView(t, a, name, now) {
    const c = this.confirm;
    const box = v_flex().gap(2).pl(28).pt(4).pb(4);
    if (c.loading) return box.child(div().text_size(14).text_color(t.muted).child("смотрю, какие аккаунты годны..."));
    const hint = handoffHint(c);
    const reasons = accountReasons(c.route, c.candidates);
    const listed = new Set(reasons.map((r) => r.program));
    const rest = [];
    for (const r of c.candidates ?? []) {
      if (!r?.program || listed.has(r.program)) continue;
      listed.add(r.program);
      rest.push(r);
    }
    return box
      .child(div().text_size(14).text_color(t.foreground).pb(2).child(`Кому передать координатора "${name}"?`))
      .when(Boolean(c.route), el => el.child(div().child(`Текущий при запуске: ${describe(c.current) || (hiding() ? alias.label(a.program) : a.program)}${c.current?.model ? "" : " · модель неизвестна"}${c.current?.effort ? "" : " · усилие неизвестно"}`))
        .child(div().id("handoff-goal").child(`Цель: ${handoffGoal(c.route)}`)))
      .when(reasons.length > 0, (el) => el.children(reasons.map((r, i) => this.reasonLine(t, c, r, i))))
      .when(Boolean(c.project), el => el.child(div().child(`Проект передачи: ${hiding() ? alias.project(base(c.project)) : c.project}`)))
      .when(Boolean(c.team) && choosable(c.candidates), el => el.child(targetControls(this, t, "handoff", "Разовый выбор", c.target || c.route?.actual,
        c.team.profiles, "coordinator", (target, cx) => this.ask(cx, a, target)))
        .child(this.button(t, "save-handoff-rule", c.saved ? "Правило сохранено" : "Сделать правилом проекта",
          cx => this.saveHandoff(cx, a), { disabled: c.saved || !c.route?.actual || Boolean(this.busy),
            tip: hiding() ? alias.project(base(c.project)) : c.project })))
      .when(!c.team, el => el.children(rest.map((r) => this.candidateRow(t, c, r, now))))
      .when(Boolean(c.error) && !(c.route && handoffGoal(c.route) === "годного аккаунта нет" && c.error === NOBODY_ERROR),
        el => el.child(div().text_color(t.blocked).child(hiding() ? "Передача недоступна" : c.error)))
      .when(Boolean(c.openNote), (el) => el.child(div().id("handoff-open-note").text_color(t.muted).child(c.openNote)))
      .child(h_flex().gap(10).items_center().pt(4)
        .child(div().flex_1().min_w(0).text_size(14).text_color(c.pick ? t.muted : t.blocked).child(hint))
        .child(this.button(t, `handoff-yes-${a.terminal}`, "Передать", (cx) => this.handoff(cx, a),
          { strong: true, disabled: !c.pick || Boolean(this.busy) }))
        .child(this.button(t, `handoff-no-${a.terminal}`, "Отмена", (cx) => { this.confirm = null; cx.notify(); })));
  }

  // The name the sidebar gives the agent; chain's own name only for a terminal Herdr shows nowhere.
  agentName(a, place) {
    if (place) return place.text;
    const name = a.name ?? a.terminal;
    return hiding() ? alias.label(name) : name;
  }

  agentRow(t, a, now, seen, action, narrow) {
    const place = seen.get(a.terminal) ?? null;
    const self = rowPlace(a, seen);
    const name = this.agentName(a, place);
    const result = this.result[a.terminal];
    const busy = this.busy === `handoff:${a.terminal}`;
    const asking = this.confirm?.terminal === a.terminal;
    // A handed-over tab gets the button back once its successor is gone.
    const free = !a.handed_to || !a.handed_alive;
    const lead = a.in_project && a.role === "coordinator" && free;
    const status = place?.status ?? a.state ?? null;
    const pic = place ? appIcon(t, place.program, 15) : null;
    const cwd = hiding() ? alias.path(a.cwd, home(), place?.space ?? spaceOf(a)) : a.cwd;
    const where = place?.tab != null ? `вкладка ${place.tab}` : "без вкладки";
    const role = a.role ? ROLES[a.role] ?? a.role : "без метки";
    const tip = [self ? `перейти: ${place.space}, ${where}` : place ? `${place.space}, ${where}` : "этого терминала нет во вкладках Herdr",
      role, a.program ?? "аккаунт ?", STATUS[status] ?? status, `терминал ${a.terminal}`, hiding() ? null : a.name, cwd].filter(Boolean).join(" · ");
    const next = a.in_project && this.data.agents.some(x => x.terminal === a.handed_to && x.in_project)
      ? actingPlace(a, seen) : null;
    const successor = a.handed_to ? this.agentName({ terminal: a.handed_to }, seen.get(a.handed_to)) : null;
    const passed = next ? `-> ${successor}` : successor ? (a.handed_alive ? `передан: ${successor}` : `передан: ${successor} (его уже нет)`) : "";
    return v_flex()
      .child(h_flex().id(`agent-${a.terminal}`).gap(8).items_center().min_h(36).px(6).border_b_1().border_color(t.border).text_size(12.5).flex_wrap()
        .tooltip(tip)
        .when(Boolean(self), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.jump(self)))
        .child(statusMark(t, status))
        .child(div().w(15).flex_none().when(Boolean(pic), (el) => el.child(pic)))
        .child(div().flex_1().min_w(80).truncate().text_color(free && self ? t.foreground : t.muted).child(name))
        .when(!narrow, (el) => el
          .child(div().w(AGENT.role).flex_none().truncate().text_color(lead ? t.accent : a.role ? t.foreground : t.muted)
            .when(lead, (el) => el.font_semibold()).child(role))
          .child(div().w(AGENT.account).flex_none().truncate().text_color(t.muted).child(a.program ?? "аккаунт ?"))
          .child(div().w(AGENT.tab).flex_none().truncate().text_color(t.muted).child(place ? where : "нет в Herdr")))
        .when(action, (el) => el.child(h_flex().w(AGENT.action).flex_none().justify_end()
          .when(a.coordinator && free && !asking, (el) => el.child(this.button(t, `handoff-${a.terminal}`,
            busy ? "передаю..." : "Передать", (cx) => this.ask(cx, a),
            { disabled: Boolean(this.busy), tip: "передать координатора новому агенту в другом аккаунте" }))))))
      .when(Boolean(passed), (el) => el.child(h_flex().pl(43).pb(4).text_size(12)
        .child(div().id(`agent-next-${a.terminal}`).text_color(next ? t.accent : t.muted)
          .when(Boolean(next), (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              const current = (this.data?.agents ?? []).find((x) => x.terminal === a.terminal);
              if (this.asked !== this.folder() || !current?.in_project || current.handed_to !== next.terminal) return;
              if (!this.data.agents.some(x => x.terminal === next.terminal && x.in_project)) return;
              const all = terminals();
              if (chainRoles(all).get(a.terminal)?.handedTo !== next.terminal) return;
              const place = actingPlace(current, places());
              if (place && place.pane === next.pane) this.jump(place);
            }))
          .child(passed))))
      .when(asking, (el) => el.child(this.confirmView(t, a, name, now)))
      .when(Boolean(result), (el) => el.child(v_flex().pl(43).pb(4).text_size(14)
        .children((result?.steps ?? []).map((s) => div().text_color(t.muted).child(s)))
        .when(!result?.done && !result?.steps?.length, (el) => el.child(div().text_color(t.muted).child(result.text)))
        .when(Boolean(result?.done), (el) => el.child(div().text_color(result.bad ? t.blocked : t.foreground).child(result.text)))));
  }

  agentsGroup(t, now, narrow) {
    const d = this.data;
    const agents = d.agents ?? [];
    const planners = new Set(agents.filter((a) => a.role === "executor" && a.planner).map((a) => a.planner));
    const all = agents.map((a) => !a.role && a.coordinator && planners.has(a.terminal)
      ? { ...a, role: "coordinator" } : a);
    const seen = places();
    const gone = (a) => (a.handed_to && a.handed_alive ? 1 : 0);
    const mine = all.filter((a) => a.in_project)
      .sort((a, b) => gone(a) - gone(b) || (RANK[a.role] ?? 3) - (RANK[b.role] ?? 3) || a.terminal.localeCompare(b.terminal));
    const active = mine.filter((a) => !gone(a));
    const previous = mine.filter(gone);
    const others = all.filter((a) => !a.in_project);
    const space = (a) => seen.get(a.terminal)?.space ?? (hiding() ? alias.project(spaceOf(a)) : spaceOf(a));
    // An open question or a running handoff stays in sight even with the list folded.
    const pinned = others.some((a) => this.confirm?.terminal === a.terminal || this.busy === `handoff:${a.terminal}`);
    const open = this.open.others || pinned;
    const groups = [...new Set(others.map(space))];
    const action = (list) => list.some((a) => a.coordinator);
    return v_flex()
      .child(this.title("Вкладки проекта"))
      .when(mine.length === 0, (el) => el.child(div().text_size(14).text_color(t.muted).py(2).child("агентов нет")))
      .children(active.map((a) => this.agentRow(t, a, now, seen, action(active), narrow)))
      .when(previous.length > 0, (el) => el.child(this.expander(t, "previous", "Предыдущие координаторы", this.count(t, previous.length)))
        .when(this.open.previous, (list) => list.children(previous.map((a) => this.agentRow(t, a, now, seen, false, narrow)))))
      .when(others.length > 0, (el) => el.child(v_flex().pt(10)
        .child(this.expander(t, "others", "Сессии других проектов", this.count(t, others.length)))
        .when(open, (el) => el.children(groups.map((g) => {
          const list = others.filter((a) => space(a) === g);
          return v_flex().pt(6)
            .child(div().pl(6).text_size(14).font_semibold().text_color(t.muted).child(g))
            .children(list.map((a) => this.agentRow(t, a, now, seen, action(list), narrow)));
        })))));
  }

  preferRow(t, role, label) {
    const d = this.data;
    const current = d.prefer?.[role]?.program ?? null;
    const chip = ({ program, writable }) => {
      const on = program === current;
      const named = program == null ? "любой свободный"
        : (d.basic?.programs ?? []).find((p) => p.program === program)?.name || program;
      return this.button(t, `prefer-${role}-${program ?? "any"}`,
        this.busy === `prefer:${role}` && !on ? "..." : named,
        (cx) => this.act(cx, `prefer:${role}`, ["prefer", "--set", `${role}=${program ?? "any"}`]),
        { strong: on, disabled: on || !writable || Boolean(this.busy) });
    };
    return h_flex().gap(6).items_center().flex_wrap().py(3)
      .child(div().w(100).flex_none().text_size(14).text_color(t.muted).child(label))
      .children(preferChoices(d, role).map(chip));
  }

  preferGroup(t) {
    const d = this.data;
    const problems = [];
    for (const [role, label] of PREFER) {
      const p = d.prefer?.[role];
      if (!p?.program || !p.problem) continue;
      const same = problems.find((q) => q.program === p.program && q.problem === p.problem);
      if (same) same.labels.push(label);
      else problems.push({ ...p, labels: [label] });
    }
    return v_flex().gap(4)
      .child(this.expander(t, "prefer", "Кого брать первым"))
      .when(this.open.prefer, (el) => el.child(v_flex().pl(18)
        .child(div().text_color(t.muted).pb(4)
          .child("Настройка действует во всех проектах. Если выбранный аккаунт недоступен, берется любой свободный."))
        .children(problems.map((p) => div().text_color(t.muted)
          .child(`${p.labels.join(" и ")}: ${p.program} в этом проекте недоступен: ${p.problem}`)))
        .children(PREFER.map(([role, label]) => this.preferRow(t, role, label)))));
  }

  // Without chain, or with a broken one: what it is for and a way to name its file. Where it was
  // looked for is under the pointer: it is a personal path.
  setup(t) {
    const p = this.problem, pick = this.picking;
    const invite = p.missing && !p.named;
    const line = invite ? "Аккаунты агентов и координатора ведет chain. Файлы, поиск, Git, терминалы и меню + работают без него."
      : p.missing ? "Файла из настройки chain.command нет." : cli.scrub(`Ошибка: ${p.reason}`, "Причина не показана: имена скрыты.");
    const box = v_flex().id("chain-setup").gap(8)
      .child(div().text_size(14).font_semibold().text_color(invite ? t.foreground : t.blocked)
        .child(invite ? "chain не подключен" : p.missing ? "chain не найден" : "chain не запускается"))
      .child(div().id("chain-setup-text").text_color(t.muted).tooltip(`${p.named ? "chain.command" : "Искали здесь"}: ${cli.shown(p.path)}`).child(line));
    if (pick?.file) {
      return box.child(v_flex().id("chain-confirm").gap(6).pt(4)
        .child(div().child(`Подключить ${cli.shown(pick.file)}?`))
        .child(div().text_color(t.muted).child("Для проверки он будет запущен с -h."))
        .child(h_flex().gap(8)
          .child(this.button(t, "chain-connect", pick.busy ? "Проверка..." : "Подключить и запустить", (cx) => this.connectChain(cx, pick.file),
            { strong: true, disabled: Boolean(pick.busy) }))
          .child(this.button(t, "chain-cancel", "Отмена", (cx) => { this.picking = null; cx.notify(); }, { disabled: Boolean(pick.busy) }))));
    }
    return box
      .child(h_flex().gap(8).pt(4)
        .child(this.button(t, "chain-pick", "Указать файл chain...", (cx) => this.pickChain(cx), { strong: true, disabled: Boolean(pick?.busy) }))
        .when(p.named, (el) => el.child(this.button(t, "chain-standard", "Стандартное место", (cx) => {
          setShared(cli.SETTING, null);
          this.rechain(cx);
        }, { tip: cli.shown(cli.standard()) }))))
      .when(Boolean(pick?.error), (el) => el.child(div().id("chain-pick-error").text_color(t.blocked).child(cli.scrub(pick.error, pick.quiet))));
  }

  pickChain(cx) {
    this.picking = { busy: true };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const file = (await pickFiles({ prompt: "Файл chain", multiple: false }))?.[0] ?? null;
        this.picking = !file ? null : file.split("/").pop() === "chain" ? { file }
          : { error: `Нужен файл с именем chain, а выбран ${file}.`, quiet: "Нужен файл с именем chain." };
      } catch (e) {
        this.picking = { error: `Не удалось выбрать файл: ${e?.message ?? e}`, quiet: "Не удалось выбрать файл." };
      }
      cx.notify();
    });
  }

  // Only after the person said so, and only its help: a wrong file must not get real arguments.
  connectChain(cx, file) {
    this.picking = { file, busy: true };
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec(file, ["-h"], { timeout: 10_000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
      if (r.code === 0 && /^usage: chain\b/.test(r.stdout) && /\baccounts\b/.test(r.stdout)) {
        setShared(cli.SETTING, file);
        this.rechain(cx);
      } else {
        const said = (r.stderr || r.stdout).trim().split("\n").pop();
        this.picking = { error: `${file} не похож на chain: ${said || `код ${r.code}`}`, quiet: "Этот файл не похож на chain." };
      }
      cx.notify();
    });
  }

  // Another chain file: the old one's answer still on its way is dropped, and it is no manual refresh.
  rechain(cx) {
    this.picking = null;
    this.request = null;
    this.areas.unsupported = false;
    this.reload(cx, this.folder());
  }

  render(cx) {
    const folder = this.folder();
    if (!checking() && this.asked !== folder) this.reload(cx, folder);
    const t = theme();
    const d = this.data;
    const now = Date.now() / 1000;
    const hidden = hiding();
    const place = d ? d.project ?? d.folder : this.folder();
    const shownPath = hidden ? alias.path(place, home()) : place;
    if (d && this.team && this.team.project !== d.team_project && !this.team.dirty && !this.team.writing) this.visitTeam(cx, d.team_project);
    const areasOpen = Boolean(d && this.areas.editing && !this.areas.unsupported);
    const editing = !areasOpen && Boolean(d && this.team?.editing && (d.team_project || this.team.dirty));
    const narrow = this.width > 0 && this.width < NARROW;
    const head = h_flex().gap(8).items_center().flex_wrap().min_h(38).pb(8).border_b_1().border_color(t.border)
      .child(div().flex_none().text_size(14).font_semibold().child("Аккаунты"))
      .child(div().id("project").min_w(0).truncate().text_size(13).text_color(t.muted).tooltip(shownPath)
        .child(`/ ${hidden ? alias.project(base(place)) : base(place)}`))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.blocked)
        .child(d && !d.project ? "нет кухни, отметок нет" : ""))
      .when(!editing && !areasOpen, (el) => el.child(this.button(t, "usage", "Расход", () => { if (this.overlay) closeOverlay(this.overlay); run("mod.open", { name: "workflow-usage" }); })))
      .child(this.button(t, "reload", "Обновить", (cx) => this.reload(cx, this.folder(), false, true), { disabled: Boolean(this.busy) }));
    const body = v_flex().id("workflow-agents-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).gap(18).pr(12)
      .child(div().flex_none().h(0));
    if (this.problem) body.child(this.setup(t));
    else if (this.error) body.child(div().text_size(14).text_color(t.blocked).child(cli.scrub(this.error, "Ошибка chain: текст не показан, имена скрыты.")));
    const panel = v_flex().size_full().p(narrow ? 12 : 16).font_family("Helvetica Neue").font_normal().text_size(13)
      .bg(t.background).text_color(t.foreground)
      .on_size_change((size, cx) => {
        const next = size.width / (Number(settings()?.zoom) || 1);
        const was = this.width > 0 && this.width < NARROW;
        this.width = next;
        if (was !== (next > 0 && next < NARROW)) cx.notify();
      })
      .child(head);
    if (!d) {
      if (!this.error) body.child(div().text_color(t.muted).child("Загрузка..."));
      return panel.child(body);
    }
    const handled = this.missing().map((m) => m.skipped);
    const warnings = (d.warnings ?? []).filter((w) => !handled.includes(w));
    const th = d.threshold ?? {};
    if (areasOpen) {
      const remote = Boolean(spaces().find((s) => s.active)?.machine);
      const foot = areasFooter(this, t, this.areas, (cx) => this.areasSaved(cx));
      return panel.child(body.child(areasEditor(this, t, this.areas, { remote })))
        .when(Boolean(foot), (el) => el.child(div().flex_none().pr(12).border_t_1().border_color(t.border).child(foot)));
    }
    // While the team is being set up the editor is the whole panel, the project's marks inside it and its buttons under the scroll.
    if (editing) {
      const foot = teamFooter(this, t, this.team, chain);
      return panel.child(body.child(teamSummary(this, t, this.team, chain, { footer: false, access: () => this.accessBlock(t, now), off: this.off() })))
        .when(Boolean(foot), (el) => el.child(div().flex_none().pr(12).border_t_1().border_color(t.border).child(foot)));
    }
    body.child(this.summary(t, now, cx));
    if (this.team && (d.team_project || this.team.dirty)) body.child(teamSummary(this, t, this.team, chain));
    body.child(areasCard(this, t, this.areas));
    body.child(this.agentsGroup(t, now, narrow))
      .child(v_flex().child(this.title("Аккаунты проекта"))
        .child(this.accessBlock(t, now))
        .when(!d.team_project && Boolean(d.project), el => el.child(this.preferGroup(t)))
        .child(this.expander(t, "threshold", "Пороги и диагностика"))
        .when(this.open.threshold, (el) => el.child(v_flex().pl(20).gap(4)
          .child(div().child(`Порог передачи: использовано ${th.five_hour ?? "?"}% за 5 часов или ${th.seven_day ?? "?"}% за неделю.`))
          .when(th.wait_min != null, (el) => el.child(div().child(`Если до сброса меньше ${th.wait_min} мин, chain дождется сброса.`)))
          .when(Boolean(d.allow_basic?.length), (el) => el.child(div().child(`Отметки основных аккаунтов не включают ${d.allow_basic.join(", ")}. У дополнительных исполнителей отдельные отметки.`)))
          .children(warnings.map((w) => div().child(w))))));
    return panel.child(body);
  }
}
