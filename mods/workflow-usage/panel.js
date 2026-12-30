// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The Usage panel beside the terminal. Names from the host are already safe to show.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { settings } from "herdr";
import { HOUR_MS, clock, dryAt } from "./limits.js";
import { localMidnight } from "./pace.js";
import Executors from "./executors.js";

const TABS = ["limits", "executors", "projects"];
const DAY_MS = 24 * HOUR_MS;
const NARROW = 330;
const PROJECTS_FIRST = 8;
const ICON = {
  refresh: "mods/workflow-usage/refresh.svg",
  spinner: "mods/workspace-chrome/spinner.svg",
  report: "mods/pane/zoom.svg",
  close: "mods/workspace-chrome/x.svg",
  open: "mods/workspace-chrome/chevron-down.svg",
  shut: "mods/workspace-chrome/chevron-right.svg",
};

const few = (n, [one, some, many]) => {
  const b = n % 10, tens = n % 100;
  if (b === 1 && tens !== 11) return one;
  return b >= 2 && b <= 4 && (tens < 12 || tens > 14) ? some : many;
};

const RU = {
  title: "Расход", tabs: { limits: "Лимиты", executors: "Исполнители", projects: "Проекты" },
  refresh: "Обновить", refreshing: "Обновляется", report: "Подробный отчет", close: "Закрыть",
  used: "Использовано", usedShort: "Расход", short: "5 часов", week: "Неделя",
  today: "сегодня", tomorrow: "завтра", yesterday: "вчера", on: "",
  days: ["вс", "пн", "вт", "ср", "чт", "пт", "сб"],
  onDays: ["в воскресенье", "в понедельник", "во вторник", "в среду", "в четверг", "в пятницу", "в субботу"],
  date: (d) => `${d.getDate()} ${["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"][d.getMonth()]}`,
  limit: { week: "недельный лимит", short: "лимит на 5 часов", other: (l) => `лимит (${l})` },
  willRunOut: (who, day) => `${who} может исчерпать лимит ${day}`,
  ranOut: (who, limit) => `${who}: ${limit} исчерпан`,
  atPace: (limit, time) => `При текущем темпе ${limit} закончится ${time ? `около ${time}` : "в ближайшие полчаса"}.`,
  resetAt: (when) => `Сброс ${when}.`,
  reset: { week: "Сброс недели", short: "Сброс 5 часов", other: (l) => `${l}: сброс` },
  lasts: { week: "Недели хватит до", short: "5 часов хватит до", other: (l) => `${l}: хватит до` },
  ends: { week: "Прогноз недели", short: "Прогноз 5 часов", other: (l) => `${l}: прогноз` },
  left: "Осталось на неделю", toReset: (n) => `${n}% к сбросу`,
  free: "с первого запроса", freeName: { week: "Неделя начнется", short: "5 часов начнутся", other: (l) => `${l}: начало` },
  reading: "Замер", oldReading: "Старый замер", noReading: "Замеров пока нет", chart: "График недели", chartMonth: "График месяца",
  more: (n) => `Еще ${n} ${few(n, ["профиль", "профиля", "профилей"])} без расхода или замера`, fold: "Свернуть",
  dash: "Прочерк: нет замера для этого окна.",
  collecting: "Собираем данные", noLimits: "Данных о лимитах пока нет.",
  failed: "Не удалось обновить.", stale: "Показаны прошлые данные.",
  spread: (pct, who, month) => `Как распределились ${pct} ${month ? "месячного" : "недельного"} лимита ${who}`,
  points: "п. п.", rest: "Остальное", nameless: "Без названия", moreProjects: (n) => `Еще ${n} ${few(n, ["проект", "проекта", "проектов"])}`,
  estimate: "Это оценка. Расход аккаунта поделен между проектами по истории запросов, точных долей сервис не сообщает.",
  noProjects: "Нет аккаунтов с расходом за текущую неделю.",
  collected: "Данные собраны", justNow: "только что", minutes: (n) => `${n} мин назад`, hours: (n) => `${n} ч назад`,
  comma: ",",
};
const EN = {
  title: "Usage", tabs: { limits: "Limits", executors: "Executors", projects: "Projects" },
  refresh: "Refresh", refreshing: "Refreshing", report: "Detailed report", close: "Close",
  used: "Used", usedShort: "Used", short: "5 hours", week: "Week",
  today: "today", tomorrow: "tomorrow", yesterday: "yesterday", on: "on ",
  days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  onDays: ["on Sunday", "on Monday", "on Tuesday", "on Wednesday", "on Thursday", "on Friday", "on Saturday"],
  date: (d) => `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${d.getDate()}`,
  limit: { week: "weekly limit", short: "5-hour limit", other: (l) => `limit (${l})` },
  willRunOut: (who, day) => `${who} may run out ${day}`,
  ranOut: (who, limit) => `${who}: ${limit} is used up`,
  atPace: (limit, time) => `At this pace the ${limit} runs out ${time ? `around ${time}` : "within half an hour"}.`,
  resetAt: (when) => `Resets ${when}.`,
  reset: { week: "Week resets", short: "5 hours reset", other: (l) => `${l}: resets` },
  lasts: { week: "Week lasts until", short: "5 hours last until", other: (l) => `${l}: lasts until` },
  ends: { week: "Week forecast", short: "5 hours forecast", other: (l) => `${l}: forecast` },
  left: "Left this week", toReset: (n) => `${n}% at reset`,
  free: "with the first request", freeName: { week: "Week starts", short: "5 hours start", other: (l) => `${l}: starts` },
  reading: "Reading", oldReading: "Old reading", noReading: "No readings yet", chart: "Week chart", chartMonth: "Month chart",
  more: (n) => `${n} more ${n === 1 ? "profile" : "profiles"} without use or a reading`, fold: "Show less",
  dash: "A dash means no reading for that window.",
  collecting: "Collecting data", noLimits: "No limits data yet.",
  failed: "Refresh failed.", stale: "These are the last figures.",
  spread: (pct, who, month) => `Where ${pct} of ${who}'s ${month ? "monthly" : "weekly"} limit went`,
  points: "pts", rest: "Other", nameless: "Unnamed", moreProjects: (n) => `${n} more ${n === 1 ? "project" : "projects"}`,
  estimate: "An estimate: the account's use is split between projects by request history. The service gives no exact shares.",
  noProjects: "No account has use in its current week.",
  collected: "Collected", justNow: "just now", minutes: (n) => `${n} min ago`, hours: (n) => `${n} h ago`,
  comma: ".",
};

// Rounded: a day with a clock change is 23 or 25 hours long.
const daysTo = (ms, now) => Math.round((localMidnight(ms) - localMidnight(now)) / DAY_MS);
// Seven days ahead the weekday is today's again: a date from there on.
function dayWord(ms, now, w, inText) {
  const n = daysTo(ms, now), d = new Date(ms);
  if (n === 0) return w.today;
  if (n === 1) return w.tomorrow;
  if (n === -1) return w.yesterday;
  if (n > 1 && n < 7) return (inText ? w.onDays : w.days)[d.getDay()];
  return inText ? w.on + w.date(d) : w.date(d);
}
const stamp = (ms, now, w) => `${dayWord(ms, now, w)}, ${clock(ms)}`;
function age(ms, now, w) {
  const m = Math.floor((now - ms) / 60_000);
  if (m < 1) return w.justNow;
  if (m < 60) return w.minutes(m);
  return m < 6 * 60 ? w.hours(Math.floor(m / 60)) : stamp(ms, now, w);
}

const isOut = (b) => b.pace?.state === "out" || b.pct >= 100;
// The forecast moves between readings, so it is said roughly, but never after the reset.
function dryTime(b) {
  const at = b.pace.runsOutAt;
  if (b.resets - b.start < DAY_MS) return Math.floor(at / 300_000) * 300_000;
  const half = dryAt(at);
  return half < b.resets ? half : at;
}
const percent = (b) => (b.pct > 0 && b.pct < 1 ? "<1%" : `${Math.round(b.pct)}%`);
const blocksOf = (r) => [
  ...(r.week ? [{ kind: "week", block: r.week }] : []),
  ...(r.short ? [{ kind: "short", block: r.short }] : []),
  ...(r.extra ?? []).filter((x) => x.block).map((x) => ({ kind: "other", label: x.label, block: x.block })),
];

export function warning(rows, now) {
  let best = null;
  for (const r of rows) {
    if (r.old) continue;
    for (const x of blocksOf(r)) {
      const b = x.block, out = isOut(b);
      if (b.free || !(b.resets > now)) continue;
      const at = out ? now : b.pace?.runsOutAt;
      if (!at || (!out && at <= now)) continue;
      // Of an account's windows that are out, the later reset holds it.
      if (!best || at < best.at || (at === best.at && out && r === best.row && b.resets > best.block.resets)) best = { ...x, row: r, at, out };
    }
  }
  return best;
}

const current = (week, now) => Boolean(week) && !week.none && week.end > now;

export function split(week, now) {
  if (!current(week, now) || !week.pts || !(week.pct > 0)) return null;
  const parts = [];
  let rest = week.ptsRest ?? 0;
  for (const [key, points] of week.pts) if (points >= 0.1) parts.push({ key, points }); else rest += points;
  return { total: week.pct, month: Boolean(week.month), parts, rest: rest >= 0.05 ? rest : 0 };
}

export default class Panel {
  constructor() {
    this.tab = "limits";
    this.selected = null;
    this.all = false;
    this.account = null;
    this.allProjects = false;
    this.reveal = false;
    this.entered = null;
    this.width = 0;
    this.scroll = ScrollHandle.new();
    this.executors = new Executors();
  }

  select(key) {
    this.tab = "limits";
    if (key == null) return;
    this.selected = key;
    this.reveal = true;
  }

  show(tab, cx) {
    this.tab = tab;
    this.entered = tab;
    if (tab === "executors") this.executors.load(cx);
    cx.notify();
  }

  update(host, cx) {
    if (this.tab === "executors") this.executors.load(cx);
    else if (!host.busy) host.refresh(cx);
    cx.notify();
  }

  // The host may set the tab itself, and a load can't start in a draw.
  enter(cx) {
    if (this.entered === this.tab) return;
    this.entered = this.tab;
    if (this.tab !== "executors") return;
    cx.spawn(async (cx) => { await cx.sleep(0); this.executors.load(cx); });
  }

  render(cx, host) {
    if (!TABS.includes(this.tab)) this.tab = "limits";
    this.enter(cx);
    const { t, ru, hidden } = host;
    const v = { t, w: ru ? RU : EN, host, now: Date.now(), narrow: this.width > 0 && this.width < NARROW, mono: settings()?.font_family ?? "JetBrains Mono" };
    v.pad = v.narrow ? 12 : 16;
    const body = this.tab === "executors" ? [this.executors.render(t, ru, hidden, v.narrow)]
      : [...this.problem(v), ...(this.tab === "projects" ? this.projects(v) : this.limits(v)), ...this.collected(v)];
    return v_flex().id("usage-panel").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => {
        const was = this.width > 0 && this.width < NARROW;
        this.width = size.width / (Number(settings()?.zoom) || 1);
        if (was !== this.width < NARROW) cx.notify();
      })
      .child(this.header(v))
      .child(this.tabs(v))
      .child(v_flex().id("usage-panel-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(v.pad).pt(12).pb(16).children(body));
  }

  header(v) {
    const { t, w, host } = v, busy = host.busy && this.tab !== "executors";
    return h_flex().flex_none().h(38).pl(v.pad).pr(v.pad - 6).gap(2).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().child(w.title))
      .child(this.icon(v, "refresh", busy ? ICON.spinner : ICON.refresh, busy ? w.refreshing : w.refresh, (cx) => this.update(host, cx), busy))
      .child(this.icon(v, "report", ICON.report, w.report, () => host.report()))
      .child(this.icon(v, "close", ICON.close, w.close, () => host.close()));
  }

  icon({ t }, id, file, tip, act, busy = false) {
    const glyph = svg(file).size(14);
    return div().id(`usage-panel-${id}`).size(26).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.muted)
      .role("button").accessibility_label(tip).tooltip(tip)
      .when(!busy, (d) => d.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => { if (!busy) act(cx); })
      .child(busy ? glyph.spin(900) : glyph);
  }

  tabs(v) {
    const { t, w } = v;
    return h_flex().role("tab_list").flex_none().px(v.pad).gap(v.narrow ? 12 : 18).border_b(1).border_color(t.border)
      .children(TABS.map((id) => {
        const on = this.tab === id;
        return div().id(`usage-panel-tab-${id}`).role("tab").aria_selected(on).flex_none().pt(4).pb(7).border_b(2).cursor_pointer()
          .text_size(v.narrow ? 12 : 13).font_medium().border_color(on ? t.accent : "#00000000").text_color(on ? t.foreground : t.muted)
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.show(id, cx)).child(w.tabs[id]);
      }));
  }

  note({ t }, text) { return div().flex_none().text_size(12).line_height(1.45).text_color(t.muted).child(text); }

  problem(v) {
    const { t, w, host } = v;
    if (!host.failed || host.busy) return [];
    return [div().flex_none().mb(12).pl(10).border_l(2).border_color(t.ansi1).text_size(12).line_height(1.45).text_color(t.muted)
      .child(host.rows.length ? `${w.failed} ${w.stale}` : w.failed)];
  }

  collected(v) {
    const { t, w, host, now } = v;
    if (!host.snap?.at) return [];
    return [h_flex().flex_none().mt(14).pt(10).gap(8).border_t(1).border_color(t.border).text_size(11.5).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(w.collected)).child(div().flex_none().child(age(host.snap.at, now, w)))];
  }

  limits(v) {
    const { t, w, host } = v, { rows } = host;
    if (!rows.length) return [this.note(v, host.busy ? w.collecting : w.noLimits)];
    const chosen = rows.find((r) => r.key === this.selected);
    if (this.reveal && chosen && !chosen.active) this.all = true;
    const quiet = rows.filter((r) => !r.active).length;
    const whole = this.all || quiet === rows.length;
    const shown = rows.filter((r) => whole || r.active);
    const out = [...this.warn(v), this.columns(v)];
    for (const r of shown) {
      if (this.reveal && r === chosen) { this.scroll.scroll_to_item(out.length); this.reveal = false; }
      out.push(this.account_(v, r));
    }
    if (quiet && quiet < rows.length) {
      out.push(h_flex().id("usage-panel-more").role("button").flex_none().px(6).py(9).gap(8).items_center().rounded(5).cursor_pointer().text_size(12).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          this.all = !this.all;
          if (!this.all && !rows.find((r) => r.key === this.selected)?.active) this.selected = null;
          cx.notify();
        })
        .child(div().flex_1().min_w(0).child(this.all ? w.fold : w.more(quiet)))
        .child(svg(this.all ? ICON.open : ICON.shut).size(12).flex_none()));
    }
    if (shown.some((r) => !this.single(r) && (!r.week || !r.short))) out.push(div().flex_none().mt(8).px(6).text_size(11.5).text_color(t.dim).child(w.dash));
    return out;
  }

  warn(v) {
    const { t, w, now } = v, x = warning(v.host.rows, now);
    if (!x) return [];
    const b = x.block, dry = x.out ? null : dryTime(b);
    const limit = x.kind === "other" ? w.limit.other(x.label) : w.limit[x.kind];
    const title = x.out ? w.ranOut(x.row.label, limit) : w.willRunOut(x.row.label, dayWord(Math.max(dry, now), now, w, true));
    const pace = x.out ? "" : `${w.atPace(limit, dry > now ? clock(dry) : null)} `;
    return [v_flex().id("usage-panel-warning").flex_none().mb(12).pl(10).gap(2).border_l(2).border_color(x.out ? t.ansi1 : t.ansi3).line_height(1.45)
      .child(div().text_size(13).font_semibold().text_color(x.out ? t.ansi1 : t.ansi3).child(title))
      .child(div().text_size(12).text_color(t.muted).child(`${pace}${w.resetAt(`${dayWord(b.resets, now, w, true)}, ${clock(b.resets)}`)}`))];
  }

  line(v, first, short, week) {
    const cell = (el, grow) => el.flex_basis(0).flex_grow(grow).min_w(0);
    const row = h_flex().w_full().gap(v.narrow ? 8 : 12).items_center().child(cell(first, 1.15));
    return week === undefined ? row.child(cell(short, 2)) : row.child(cell(short, 1)).child(cell(week, 1));
  }

  columns(v) {
    const { t, w } = v, head = (text) => div().truncate().child(text);
    return h_flex().flex_none().px(6).pb(6).gap(8).items_center().border_b(1).border_color(t.border).text_size(v.narrow ? 11 : 11.5).text_color(t.dim)
      .child(div().flex_1().min_w(0).child(this.line(v, head(v.narrow ? w.usedShort : w.used), head(w.short).text_right(), head(w.week).text_right())))
      .child(div().size(12).flex_none());
  }

  // An account with only another window: it takes both columns.
  single(r) { return !r.week && !r.short ? (r.extra ?? []).find((x) => x.block) ?? null : null; }

  bar(v, pct, color, h = 3) {
    return div().w_full().h(h).flex_none().rounded(h / 2).bg(v.t.hover).overflow_hidden()
      .child(div().h_full().w(`${Math.max(0, Math.min(100, pct))}%`).rounded(h / 2).bg(color));
  }

  figure(v, r, b, label) {
    const { t } = v;
    if (!b) return div().text_right().font_family(v.mono).text_color(t.dim).child("—");
    const faint = r.old || b.free;
    const color = r.old ? t.dim : b.level === "ok" ? t.ansi4 : b.level === "tight" ? t.ansi3 : t.ansi1;
    const value = div().flex_none().font_family(v.mono).font_medium().text_color(faint ? t.dim : t.foreground).child(percent(b));
    return v_flex().gap(5)
      .child(h_flex().gap(6).justify_end()
        .when(Boolean(label), (d) => d.child(div().flex_1().min_w(0).truncate().text_right().text_color(t.muted).child(label)))
        .child(value))
      .child(this.bar(v, b.pct, color));
  }

  account_(v, r) {
    const { t } = v, open = this.selected === r.key, single = this.single(r);
    const name = div().truncate().font_family(v.mono).font_medium().text_color(r.old ? t.muted : t.foreground).child(r.label);
    const row = h_flex().id(`usage-panel-row-${r.key}`).role("button").aria_selected(open).flex_none().min_h(44).px(6).py(9).gap(8).items_center().cursor_pointer().rounded(5).text_size(12.5)
      .when(open, (d) => d.bg(t.selected)).when(!open, (d) => d.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.selected = open ? null : r.key; cx.notify(); })
      .child(div().flex_1().min_w(0).child(single ? this.line(v, name, this.figure(v, r, single.block, single.label)) : this.line(v, name, this.figure(v, r, r.short), this.figure(v, r, r.week))))
      .child(svg(open ? ICON.open : ICON.shut).size(12).flex_none().text_color(t.dim));
    return v_flex().flex_none().border_b(1).border_color(t.border).child(row).when(open, (d) => d.child(this.detail(v, r)));
  }

  detail(v, r) {
    const { t, w, host, now } = v, lines = [];
    const add = (name, value, color = t.foreground) => lines.push(h_flex().gap(10).items_center()
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(name))
      .child(div().flex_none().text_color(color).child(value)));
    for (const { kind, label, block: b } of blocksOf(r)) {
      const say = (words) => (kind === "other" ? words.other(label) : words[kind]);
      if (b.free) { add(say(w.freeName), w.free, t.muted); continue; }
      add(say(w.reset), stamp(b.resets, now, w));
      if (kind === "week") add(w.left, `${Math.max(0, 100 - Math.round(b.pct))}%`);
      if (r.old || isOut(b) || !b.pace) continue;
      if (b.pace.runsOutAt && b.pace.runsOutAt <= now) continue;
      const dry = b.pace.runsOutAt ? Math.max(now, dryTime(b)) : null;
      if (dry) add(say(w.lasts), `${dayWord(dry, now, w)}, ~${clock(dry)}`, t.ansi1);
      else if (kind !== "short" && b.pace.projected != null) add(say(w.ends), w.toReset(Math.round(b.pace.projected)), b.level === "tight" ? t.ansi3 : t.foreground);
    }
    if (r.at) add(r.old ? w.oldReading : w.reading, age(r.at, now, w), r.old ? t.ansi3 : t.muted);
    else if (!lines.length) lines.push(div().text_color(t.muted).child(w.noReading));
    const week = host.snap?.weeks?.[r.key];
    return v_flex().px(6).pt(6).pb(10).gap(5).text_size(v.narrow ? 11.5 : 12).children(lines)
      .when(current(week, now), (d) => d.child(h_flex().pt(3).child(this.link(v, "chart", week.month ? w.chartMonth : w.chart, () => host.chart(r.key)))));
  }

  link({ t }, id, text, act) {
    return div().id(`usage-panel-${id}`).role("button").flex_none().py(2).cursor_pointer().text_color(t.accent)
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { act(cx); cx.notify(); }).child(text);
  }

  projects(v) {
    const { t, w, host, now } = v;
    // Grok's week has a chart, but its points are not put on projects here.
    const accounts = host.rows.filter((r) => r.key !== "grok").map((r) => ({ r, split: split(host.snap?.weeks?.[r.key], now) })).filter((x) => x.split);
    if (!accounts.length) return [this.note(v, host.busy && !host.snap ? w.collecting : w.noProjects)];
    const { r, split: s } = accounts.find((x) => x.r.key === this.account) ?? accounts.find((x) => x.r.key === this.selected) ?? accounts[0];
    const out = [];
    if (accounts.length > 1) {
      out.push(h_flex().flex_none().flex_wrap().gap(4).mb(12).children(accounts.map(({ r: a }) => {
        const on = a === r;
        return div().id(`usage-panel-account-${a.key}`).role("button").aria_selected(on).flex_none().px(8).py(3).rounded(5).cursor_pointer().text_size(12)
          .text_color(on ? t.foreground : t.muted).when(on, (d) => d.bg(t.selected)).when(!on, (d) => d.hover((h) => h.bg(t.hover)))
          .on_click((_e, cx) => { this.account = a.key; this.allProjects = false; cx.notify(); }).child(a.label);
      })));
    }
    out.push(div().flex_none().mb(10).text_size(12.5).line_height(1.45).child(w.spread(percent({ pct: s.total }), r.label, s.month)));
    const hidden = this.allProjects ? 0 : Math.max(0, s.parts.length - PROJECTS_FIRST);
    const part = (name, points, color) => v_flex().flex_none().pb(11).gap(5)
      .child(h_flex().gap(8).items_center().text_size(12.5)
        .child(div().size(8).flex_none().rounded(2).bg(color))
        .child(div().flex_1().min_w(0).truncate().child(name))
        .child(div().flex_none().font_family(v.mono).child(`${this.pointsText(points, w)} ${w.points}`)))
      .child(this.bar(v, points / s.total * 100, color, 4));
    s.parts.slice(0, s.parts.length - hidden).forEach((p) => out.push(part(host.name(p.key) || w.nameless, p.points, host.color(p.key) ?? t.dim)));
    if (hidden) out.push(h_flex().flex_none().pb(9).text_size(12).child(this.link(v, "projects", w.moreProjects(hidden), () => { this.allProjects = true; })));
    if (s.rest) out.push(part(w.rest, s.rest, t.dim));
    out.push(this.note(v, w.estimate));
    return out;
  }

  pointsText(v, w) { return v >= 9.95 ? String(Math.round(v)) : v < 0.1 ? `<0${w.comma}1` : v.toFixed(1).replace(".", w.comma); }
}
