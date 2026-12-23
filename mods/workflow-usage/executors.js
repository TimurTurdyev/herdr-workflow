import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking } from "herdr";
import { run } from "./chain-cli.js";

const KEYS = ["accepted", "failed", "handoff", "unknown", "start_failed"];
const COPY = {
  true: {
    accepted: "принято", failed: "не принято", handoff: "передано", unknown: "нет итога", start_failed: "сбой старта",
    waiting: "Считаю назначения.", failure: "Не удалось прочитать статистику.", empty: "Нет запусков за период.",
    latest: "Последние назначения", five: "5 ч", week: "Неделя", total: "Всего", ok: "Принято",
    profile: "Профиль", period: days => days === 7 ? "За 7 дней" : `За ${days} дн.`, mark: "От запуска до отметки об итоге",
    note: "Расход в п. п. включает другие задачи профиля. Прочерк означает, что замера нет.",
  },
  false: {
    accepted: "accepted", failed: "not accepted", handoff: "handed off", unknown: "no outcome", start_failed: "did not start",
    waiting: "Reading the attempts.", failure: "Could not read the statistics.", empty: "No attempts in this period.",
    latest: "Recent assignments", five: "5 h", week: "Week", total: "Total", ok: "Accepted",
    profile: "Profile", period: days => `Last ${days} days`, mark: "From start to outcome",
    note: "Percentage point changes include all work on the profile. A dash means no measurement.",
  },
};

const words = (ru) => COPY[ru ? "true" : "false"];
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const count = (v) => { const n = num(v); return n !== null && n >= 0 ? Math.round(n) : 0; };
const plain = (v) => (typeof v === "string" && v && !v.includes("/") && !v.includes("\\") ? v : "");

function parse(result) {
  if (!result || result.code !== 0 || typeof result.stdout !== "string") return null;
  let data;
  try { data = JSON.parse(result.stdout); } catch { return null; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (!Array.isArray(data.summary) || !Array.isArray(data.history)) return null;
  const days = num(data.days);
  return { days: days !== null && days >= 1 ? Math.round(days) : 7, summary: data.summary, history: data.history };
}

function stamp(sec) {
  const n = num(sec);
  if (n === null) return [];
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return [];
  const p = (x) => String(x).padStart(2, "0");
  return [`${p(d.getDate())}.${p(d.getMonth() + 1)}`, `${p(d.getHours())}:${p(d.getMinutes())}`];
}

function took(sec, ru) {
  const n = num(sec);
  if (n === null || n < 0) return "";
  const s = Math.round(n);
  if (s < 60) return ru ? `${s} с` : `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return ru ? `${m} мин` : `${m} min`;
  const h = Math.floor(m / 60), rem = m % 60;
  if (!ru) return rem ? `${h} h ${rem} min` : `${h} h`;
  return rem ? `${h} ч ${rem} мин` : `${h} ч`;
}

function points(v) {
  const n = num(v);
  if (n === null) return "-";
  if (n === 0) return "+0";
  const text = Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
  return n > 0 ? `+${text}` : text;
}

const note = (t, text) => div().flex_none().text_size(11.5).line_height(1.45).text_color(t.muted).child(text);
const label = text => div().flex_1().min_w(0).truncate().tooltip(text).child(text);
const number = (text, width) => div().w(width).flex_none().text_right().child(text);

function header(t, title, first, last) {
  return h_flex().flex_none().gap(6).items_center().pb(6).border_b(1).border_color(t.border).text_size(11.5).text_color(t.muted)
    .child(label(title).font_medium()).child(number(first, 58)).child(number(last, 52));
}

function summary(t, w, group, name) {
  const other = KEYS.slice(1).flatMap(key => {
    const n = count(group[key]);
    return n ? [`${w[key]}: ${n}`] : [];
  });
  return v_flex().flex_none().py(5).gap(2)
    .child(h_flex().gap(6).items_center()
      .child(label(name).font_medium())
      .child(number(String(count(group.accepted)), 58))
      .child(number(String(count(group.attempts)), 52).text_color(t.muted)))
    .when(other.length > 0, e => e.child(note(t, other.join(" / "))));
}

function assignment(t, w, row, name, terminal, time, ru) {
  const key = KEYS.includes(row.outcome) ? row.outcome : "unknown";
  const color = key === "accepted" ? t.ansi2 : key === "handoff" ? t.ansi4 : key === "unknown" ? t.dim : t.ansi1;
  const spent = took(row.elapsed_s, ru);
  const delta = (value, width) => number(points(value), width).text_color(num(value) === null ? t.dim : t.foreground);
  return v_flex().flex_none().py(7).gap(2).border_b(1).border_color(t.border)
    .child(h_flex().gap(6).items_center()
      .child(label(name).font_medium())
      .when(Boolean(terminal), e => e.child(div().flex_none().max_w(64).truncate().tooltip(terminal).text_size(11).text_color(t.muted).child(terminal)))
      .child(delta(row.account_delta_pp?.five_hour, 58))
      .child(delta(row.account_delta_pp?.seven_day, 52)))
    .child(h_flex().gap(7).items_center().text_color(t.muted).text_size(11.5)
      .child(div().flex_none().child(time))
      .child(div().flex_none().size(5).rounded(3).bg(color))
      .child(label(w[key]))
      .when(Boolean(spent), e => e.child(div().flex_none().tooltip(w.mark).child(spent))));
}

export default class Executors {
  constructor() {
    this.phase = "waiting";
    this.data = null;
    this.gen = 0;
  }

  // herdr-app check renders the mod too, and a call here would open the live history.
  load(cx) {
    if (checking()) return;
    const gen = ++this.gen;
    this.phase = "waiting";
    this.data = null;
    cx.notify();
    cx.spawn(async (cx) => {
      let data = null;
      try { data = parse(await run(["stats", "--days", "7", "--json"])); } catch { data = null; }
      if (gen !== this.gen) return;
      this.data = data;
      this.phase = data ? (data.history.length ? "ready" : "empty") : "failure";
      cx.notify();
    });
  }

  render(t, ru, hidden, narrow) {
    const w = words(ru);
    const root = v_flex().id("executors").flex_none().w_full().min_w(0).text_size(narrow ? 12 : 12.5);
    if (this.phase === "waiting") return root.child(note(t, w.waiting));
    if (!this.data || (this.phase !== "ready" && this.phase !== "empty")) return root.child(note(t, w.failure));
    if (this.phase === "empty") return root.child(note(t, w.empty));
    const groups = this.data.summary.filter(g => g && typeof g === "object");
    const names = new Map(groups.map((g, i) => [g.program, `${w.profile} ${i + 1}`]));
    const title = g => hidden ? names.get(g.program) ?? w.profile : plain(g.program) || w.profile;
    root.child(header(t, w.period(this.data.days), w.ok, w.total));
    for (const group of groups) root.child(summary(t, w, group, title(group)));
    root.child(div().mt(14).mb(8).font_semibold().child(w.latest));
    let last = null;
    // The history is newest first, while totals cover the entire period.
    for (const row of this.data.history.filter(r => r && typeof r === "object").slice(0, 10)) {
      const [day = "-", time = "-"] = stamp(row.started);
      if (day !== last) root.child(header(t, day, w.five, w.week).mt(last === null ? 0 : 10));
      last = day;
      root.child(assignment(t, w, row, title(row), hidden ? "" : plain(row.terminal), time, ru));
    }
    return root.child(note(t, w.note).mt(10));
  }
}
