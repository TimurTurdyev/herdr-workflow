import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { hiding } from "./names.js";
import { tr } from "./i18n.js";
import {
  roles, categories, LEVELS, TYPES, NARROW, sources, editable, rowName, line, small, select, multi, fields, dot, section, foldHead,
  shortName, shownNote, modelOptions, describe, profileName, projectName, reason, diagnosis, toolId, fromText, compactLine, poolLine, queueList,
  originText,
} from "./team.js";

const STRATEGIES = { priority: "Приоритет", balance: "Баланс лимитов", weighted: "По весам" };
const NOTES = {
  priority: "Берет первую доступную модель очереди. Когда очередь кончилась, спрашивает",
  balance: "Берет модель с наибольшим запасом: остаток недели с поправкой на время до сброса",
  weighted: "Делит успешные назначения между доступными моделями по весам",
};
const OTHERWISE = { default: "Обычная очередь", ask: "Спросить" };
const WEIGHTS = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 50, 100];
const MAX = 160;
// team.js imports this module, so its exports are read only inside functions.
const queues = () => [...LEVELS, "reviewer"];

export const strategyName = v => STRATEGIES[v] ?? v;
const scopeText = (state, item) => {
  const scope = item?.scope;
  if (scope === "set") return originText(state, item);
  return Object.hasOwn(sources, scope) && scope !== "legacy" ? sources[scope] : "по умолчанию";
};
const narrowOf = view => (view.teamWidth ?? 700) < NARROW;
// A condition may name people or projects: with names hidden only its number is shown.
const ruleName = (r, i) => hiding() || !r.condition ? `Правило ${i + 1}` : r.condition;
// chain takes one line of text without control characters.
const cleanCondition = text => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();

function chip(view, t, state, qkey, target, i, weighted) {
  const open = state.chip?.qkey === qkey && state.chip.index === i;
  const accounts = target.profiles ? target.profiles.map(profileName).join(", ") : target.profile ? profileName(target.profile) : "";
  const text = [shortName(target.provider, target.model), target.effort, accounts].filter(Boolean).join(" · ");
  return h_flex().id(`team-q-${qkey}-${i}`).h(30).max_w(280).min_w(0).px(9).gap(6).items_center().rounded(6).border_1()
    .border_color(open ? t.accent : t.border).bg(open ? t.selected : t.raised)
    .when(!state.writing, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
    .tooltip(`${i + 1}. ${describe(target)}${weighted ? ` · вес ${target.weight ?? 1}` : ""}`)
    .on_click((_e, cx) => { view.teamMenu = null; state.openChip(cx, qkey, i); })
    .child(dot(t, target.provider))
    .child(div().min_w(0).truncate().text_size(13).child(text))
    .when(weighted, el => el.child(div().flex_none().text_size(12).text_color(t.muted).child(`×${target.weight ?? 1}`)));
}

function addChip(view, t, state, qkey) {
  const open = state.chip?.qkey === qkey && state.chip.index === null;
  return h_flex().id(`team-q-${qkey}-add`).h(30).w(30).flex_none().items_center().justify_center().rounded(6).border_1()
    .border_color(open ? t.accent : t.border).bg(open ? t.selected : t.surface).text_color(t.muted)
    .when(!state.writing, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
    .tooltip("Добавить модель в очередь")
    .on_click((_e, cx) => { view.teamMenu = null; state.openChip(cx, qkey, null); })
    .child("+");
}

function chips(view, t, state, qkey, q, weighted) {
  const box = h_flex().flex_wrap().gap(5).items_center().min_w(0).flex_1();
  if (!q) return box.child(small(t, "..."));
  q.list.forEach((target, i) => box.child(chip(view, t, state, qkey, target, i, weighted)));
  if (!q.list.length) box.child(small(t, "По настройкам роли"));
  return q.known ? box.child(addChip(view, t, state, qkey)) : box;
}

// "За 12 задач": chain's own count of the next twelve picks, the saved counters included.
function shares(t, state, key) {
  if (state.modelsChanged) return small(t, "Доли требуют обновления прогноза");
  const queue = (state.row(key)?.queue || []).filter(e => e.share != null);
  const text = queue.length
    ? queue.map(e => `${shortName(e.target?.provider, e.target?.model)} ${e.share}`).join(" / ")
    : state.loading ? "считаю..." : "нет доступных моделей";
  return div().id(`team-q-${key}-share`).min_h(16).text_size(12).text_color(t.muted).child(`За 12 задач · ${text}`);
}

// Accounts of the target being edited: none marked means any account of the model.
function accounts(view, t, state, target, level, right) {
  const fit = state.fitting(target.provider, target.model, level);
  const names = target.profiles || (target.profile ? [target.profile] : []);
  const all = [...fit, ...names.filter(n => !fit.includes(n))];
  const set = list => {
    const next = { ...target };
    delete next.profile;
    delete next.profiles;
    if (list.length === 1) next.profile = list[0]; else if (list.length > 1) next.profiles = list;
    state.chip.note = "";
    if (next.effort && !state.efforts(next, level).includes(next.effort)) {
      state.chip.note = `Усилие ${next.effort} недоступно в выбранных аккаунтах: берется из настроек`;
      delete next.effort;
    }
    state.chip.target = next;
  };
  return multi(view, t, "team-chip-accounts", "Аккаунты", names.length ? names.map(profileName).join(", ") : "Все аккаунты",
    [["", "Все аккаунты", !names.length], ...all.map(n => [n, profileName(n), names.includes(n)])], (v, cx) => {
      if (!v) set([]);
      else if (!names.includes(v)) set(all.filter(n => n === v || names.includes(n)));
      else set(names.filter(n => n !== v));
      cx.notify();
    }, { disabled: state.writing, right });
}

function chipEditor(view, t, state, chain, weighted) {
  const c = state.chip;
  const q = state.queue(c.qkey);
  if (!q) return null;
  const busy = state.writing;
  const narrow = narrowOf(view);
  const level = q.level;
  const target = c.target;
  const options = state.tools(level).filter(x => state.fitting(x.provider, x.model, level).length).map(x => [x.id, shortName(x.provider, x.model), x.model, x.provider]);
  if (!options.some(([v]) => v === toolId(target))) options.push([toolId(target), shortName(target.provider, target.model), target.model, target.provider]);
  const efforts = state.efforts(target, level);
  const fixed = !efforts.length;
  if (target.effort && !efforts.includes(target.effort)) efforts.push(target.effort);
  const count = c.index === null ? q.list.length + 1 : q.list.length;
  const box = v_flex().id("team-chip").gap(8).p(10).rounded(6).border_1().border_color(t.accent).bg(t.background)
    .child(small(t, c.index === null ? "Новая модель в очереди" : `Модель ${c.index + 1} в очереди`));
  box.child(fields(view, [
    select(view, t, "team-chip-model", "Модель", toolId(target), modelOptions(options), (v, cx) => { state.chipModel(v); cx.notify(); }, { disabled: busy }),
    select(view, t, "team-chip-effort", "Усилие", target.effort || "", [["", "Из настроек"], ...efforts.map(e => [e, e])], (v, cx) => {
      const next = { ...target };
      if (v) next.effort = v; else delete next.effort;
      c.target = next;
      cx.notify();
    }, { disabled: busy || fixed, right: true }),
  ]));
  box.child(fields(view, [
    accounts(view, t, state, target, level, false),
    select(view, t, "team-chip-position", "Позиция", c.position, Array.from({ length: count }, (_, i) => [i + 1, String(i + 1)]),
      (v, cx) => { c.position = v; cx.notify(); }, { disabled: busy, right: narrow || !weighted }),
    ...(weighted ? [select(view, t, "team-chip-weight", "Вес", target.weight ?? 1, WEIGHTS.includes(target.weight ?? 1)
      ? WEIGHTS.map(w => [w, String(w)]) : [...WEIGHTS, target.weight].sort((a, b) => a - b).map(w => [w, String(w)]),
    (v, cx) => { c.target = { ...target, weight: v }; cx.notify(); }, { disabled: busy, right: true })] : []),
  ]));
  box.child(div().id("team-chip-note").min_h(16).text_size(12).text_color(t.working).child(shownNote(c.note) || ""));
  return box.child(h_flex().gap(8).flex_wrap()
    .when(c.index !== null, el => el.child(view.button(t, "team-chip-remove", "Убрать", cx => state.applyChip(cx, chain, true), { disabled: busy })))
    .child(div().flex_1())
    .child(view.button(t, "team-chip-cancel", "Отмена", cx => { state.chip = null; cx.notify(); }))
    .child(view.button(t, "team-chip-apply", "Применить", cx => state.applyChip(cx, chain), { disabled: busy, strong: true })));
}

function queueRow(view, t, state, chain, key, weighted) {
  const narrow = narrowOf(view);
  const [level, type] = key.split(".");
  const q = state.queue(key);
  const edited = Object.hasOwn(state.changes, key);
  const from = !q ? "уточняется после проверки" : q.own ? "своя очередь" : `наследует: ${fromText(q)}${q.known ? "" : ", уточняется"}`;
  const back = q?.own ? state.inherits(key) : null;
  const head = v_flex().gap(2).min_w(0)
    .child(h_flex().gap(6).items_center().min_w(0)
      .child(div().truncate().font_semibold().child(type ? `${roles[level]} / ${categories[type]}` : roles[level]))
      .when(edited, el => el.child(div().size(5).flex_none().rounded(3).bg(t.accent))))
    .child(small(t, from).truncate());
  const resetTip = !back ? null : back.known
    ? `Будет: ${queueList(back.rule).map(describe).join(" -> ") || "по настройкам роли"} · ${fromText(back)}`
    : `${tr("The parent's full queue is not known yet")} · ${fromText(back)}`;
  const reset = q?.own ? view.button(t, `team-q-${key}-reset`, type ? "Убрать" : "Наследовать", cx => state.edit(cx, chain, { [key]: null }), {
    disabled: state.writing, tip: resetTip,
  }) : null;
  const row = v_flex().id(`team-q-${key}`).gap(6).py(8).border_b_1().border_color(t.border);
  if (narrow) {
    row.child(h_flex().gap(8).items_start().child(head.flex_1()).when(Boolean(reset), el => el.child(reset)))
      .child(chips(view, t, state, key, q, weighted));
  } else {
    row.child(h_flex().gap(10).items_start()
      .child(head.w(150).flex_none().pt(5))
      .child(chips(view, t, state, key, q, weighted))
      .when(Boolean(reset), el => el.child(div().pt(5).child(reset))));
  }
  if (weighted) row.child(shares(t, state, key));
  if (state.chip?.qkey === key) row.child(chipEditor(view, t, state, chain, weighted));
  return row;
}

// Old work-type rows stay visible and editable while this editor is open, once seen; new ones are made by rules.
function typedRows(state, level) {
  return TYPES.map(type => `${level}.${type}`).filter(key => {
    if (state.typed?.has(key)) return true;
    const shown = state.own(key) || state.visible?.[key]?.matched === key || Object.hasOwn(state.changes, key);
    if (shown) (state.typed ??= new Set()).add(key);
    return shown;
  });
}

export function queueSection(view, t, state, chain, off) {
  const busy = state.writing;
  const routing = state.setting("routing");
  const current = state.strategy();
  const weighted = current === "weighted";
  const box = section(t, "team-queues").gap(10);
  box.child(h_flex().gap(8).items_center().flex_wrap()
    .child(div().flex_1().font_semibold().child("Очереди моделей"))
    .child(small(t, routing.own ? "Стратегия своя" : `Стратегия наследуется: ${scopeText(state, routing)}`))
    .when(routing.own, el => el.child(view.button(t, "team-strategy-reset", "Наследовать", cx => state.setStrategy(cx, chain, null), {
      disabled: busy, tip: routing.parent ? `Будет: ${strategyName(routing.parent.strategy ?? "priority")} · ${scopeText(state, routing.parent)}` : null,
    }))));
  box.child(h_flex().gap(4).flex_wrap().children(Object.entries(STRATEGIES).map(([v, name]) => {
    const on = v === current;
    return div().id(`team-strategy-${v}`).px(10).py(5).rounded(5).border_1().border_color(on ? t.accent : t.border)
      .bg(on ? t.selected : t.raised).when(on, el => el.font_semibold())
      .when(!busy && !on, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
      .on_click((_e, cx) => { view.teamMenu = null; if (!busy && !on) state.setStrategy(cx, chain, v); })
      .child(name);
  })));
  box.child(small(t, NOTES[current] ?? ""));
  box.child(small(t, "Порядок слева направо. Нажми на модель, чтобы изменить ее, или на +, чтобы добавить"));
  if (off?.length) box.child(small(t, `Выключены в проекте: ${off.map(profileName).join(", ")}. Включить можно в разделе "Доступ проекта" ниже`));
  const rows = v_flex();
  for (const level of queues()) {
    rows.child(queueRow(view, t, state, chain, level, weighted));
    if (editable(level)) for (const key of typedRows(state, level)) rows.child(queueRow(view, t, state, chain, key, weighted));
  }
  return box.child(rows)
    .child(div().id("team-hint").min_h(18).text_size(12).text_color(state.notice ? t.working : t.muted)
      .child(shownNote(state.notice) || "Точка - несохраненная правка. Правка унаследованной очереди делает ее своей"));
}

function openForm(state, chain, r) {
  state.ruleForm?.text?.release?.();
  const text = InputState.new({ placeholder: "Например: правка стилей без логики", value: r?.condition ?? "" });
  state.ruleForm = { id: r?.id ?? null, text, level: r?.level ?? "complex", otherwise: r?.otherwise ?? "default", note: "" };
  text.on("change", (_e, cx) => cx.notify());
  text.on("submit", (_e, cx) => submitForm(state, chain, cx));
  text.focus?.();
}

function closeForm(state) {
  state.ruleForm?.text?.release?.();
  state.ruleForm = null;
}

function submitForm(state, chain, cx) {
  const f = state.ruleForm;
  if (!f || state.writing || hiding()) return;
  const condition = cleanCondition(f.text.value());
  if (!condition) f.note = "Опиши условие: по нему координатор выберет правило";
  else if (condition.length > MAX) f.note = `Условие длиннее ${MAX} знаков`;
  else if (f.id) {
    if (state.ruleOf(f.id)) state.setRule(cx, chain, f.id, { condition });
    closeForm(state);
  } else {
    f.note = state.addRule(cx, chain, { condition, level: f.level, otherwise: f.otherwise }) ?? "";
    if (!f.note) closeForm(state);
  }
  cx.notify();
}

function ruleForm(view, t, state, chain) {
  const f = state.ruleForm;
  const size = cleanCondition(f.text.value()).length;
  const box = v_flex().id("team-rule-form").gap(8).p(10).rounded(6).border_1().border_color(t.accent).bg(t.background)
    .child(small(t, f.id ? "Условие правила" : "Новое правило: условие, сложность и что делать, если его очередь недоступна"))
    .child(div().w_full().rounded(6).border_1().border_color(size > MAX ? t.blocked : t.border).bg(t.surface).px(8).py(5)
      .child(Input.new(f.text).w_full().h(22).text_size(13)))
    .child(small(t, `${size} из ${MAX}. Только текст для координатора: правило ничего не запускает`));
  if (!f.id) {
    box.child(fields(view, [
      select(view, t, "team-rule-form-level", "Сложность", f.level, LEVELS.map(l => [l, roles[l]]), (v, cx) => { f.level = v; cx.notify(); }),
      select(view, t, "team-rule-form-otherwise", "Если очередь недоступна", f.otherwise, Object.entries(OTHERWISE), (v, cx) => { f.otherwise = v; cx.notify(); }, { right: true }),
    ]));
  }
  return box.child(div().id("team-rule-form-note").min_h(16).text_size(12).text_color(t.working).child(f.note || ""))
    .child(h_flex().gap(8)
      .child(div().flex_1())
      .child(view.button(t, "team-rule-form-cancel", "Отмена", cx => { closeForm(state); cx.notify(); }))
      .child(view.button(t, "team-rule-form-apply", f.id ? "Применить" : "Добавить", cx => submitForm(state, chain, cx), { disabled: state.writing, strong: true })));
}

function ruleCard(view, t, state, chain, r, i, weighted) {
  const busy = state.writing;
  const qkey = "x:" + r.id;
  const q = state.queue(qkey);
  const narrow = narrowOf(view);
  const card = v_flex().id(`team-rule-${r.id}`).gap(8).py(10).border_b_1().border_color(t.border);
  card.child(h_flex().gap(8).items_start()
    .child(div().flex_1().min_w(0).font_semibold().child(ruleName(r, i)))
    .child(view.button(t, `team-rule-${r.id}-text`, "Изменить условие", cx => { view.teamMenu = null; openForm(state, chain, r); cx.notify(); }, {
      disabled: busy || hiding(), tip: hiding() ? "Условие скрыто вместе с именами" : null,
    }))
    .child(view.button(t, `team-rule-${r.id}-remove`, "Убрать", cx => { if (state.ruleForm?.id === r.id) closeForm(state); state.removeRule(cx, chain, r.id); }, { disabled: busy })));
  if (state.ruleForm?.id === r.id && !hiding()) card.child(ruleForm(view, t, state, chain));
  card.child(fields(view, [
    select(view, t, `team-rule-${r.id}-level`, "Сложность", r.level, LEVELS.map(l => [l, roles[l]]), (v, cx) => state.setRule(cx, chain, r.id, { level: v }), { disabled: busy }),
    select(view, t, `team-rule-${r.id}-otherwise`, "Если очередь недоступна", r.otherwise ?? "default", Object.entries(OTHERWISE),
      (v, cx) => state.setRule(cx, chain, r.id, { otherwise: v }), { disabled: busy, right: true }),
  ]));
  card.child((narrow ? v_flex().gap(6) : h_flex().gap(10).items_start())
    .child(small(t, "Очередь правила").when(!narrow, el => el.w(150).flex_none().pt(7)))
    .child(chips(view, t, state, qkey, q, weighted)));
  if (state.chip?.qkey === qkey) card.child(chipEditor(view, t, state, chain, weighted));
  return card;
}

export function rulesSection(view, t, state, chain) {
  const s = state.setting("exceptions");
  const items = state.rules();
  const open = Boolean(state.rulesOpen);
  const busy = state.writing;
  const edited = Object.hasOwn(state.changes, "exceptions");
  const note = [s.own ? "свои" : `наследуются: ${scopeText(state, s)}`, edited ? "с правками" : null].filter(Boolean).join(" · ");
  const box = section(t, "team-rules").child(foldHead(t, "team-rules-head", open, `Особые правила · ${items.length}`, note,
    cx => { state.rulesOpen = !open; view.teamMenu = null; cx.notify(); }));
  if (!open) return box;
  box.child(small(t, "Координатор сравнивает задачу с условием и сложностью и пишет выбранное правило в спеку. Без правила задача идет в обычную очередь"));
  box.child(small(t, tr("Your own list, even an empty one, replaces the parent's rules entirely. If a rule id is missing, the launch stops.")));
  const weighted = state.strategy() === "weighted";
  items.forEach((r, i) => box.child(ruleCard(view, t, state, chain, r, i, weighted)));
  // An open form keeps its text while names are hidden, but is neither drawn nor sent.
  const adding = Boolean(state.ruleForm && !state.ruleForm.id) && !hiding();
  if (adding) box.child(ruleForm(view, t, state, chain));
  return box.child(h_flex().gap(8).items_center().flex_wrap()
    .when(!adding, el => el.child(view.button(t, "team-rule-add", "+ Правило",
      cx => { view.teamMenu = null; openForm(state, chain, null); cx.notify(); },
      { disabled: busy || hiding(), tip: hiding() ? "Новое условие можно написать, когда имена видны" : null })))
    .when(s.own, el => el.child(view.button(t, "team-rules-reset", "Наследовать правила", cx => state.edit(cx, chain, { exceptions: null }), {
      disabled: busy, tip: s.parent ? `Будет правил: ${s.parent.items?.length ?? 0} · ${scopeText(state, s.parent)}` : null,
    }))));
}

const USED = {
  rule: "По правилу",
  default: "Очередь правила недоступна: обычная очередь",
  ask: "Очередь правила недоступна: спросить",
};

function place(row) {
  const i = (row.queue || []).findIndex(e => e.chosen);
  if (i === 0) return "Первая в очереди";
  if (i > 0) return `${i + 1}-я в очереди`;
  return row.actual ? "Вне очереди" : "Выбора нет";
}

function entry(t, e, i) {
  const why = [
    e.chosen ? `возьмет${e.profile ? " " + profileName(e.profile) : ""}` : e.out ? reason(e.out) : null,
    e.score != null ? `запас ${Math.round(e.score)}` : null,
    e.share != null ? `${e.share} из 12` : null,
  ].filter(Boolean).join(" · ");
  return h_flex().gap(6).min_w(0).text_size(12).text_color(e.chosen ? t.foreground : t.muted)
    .child(div().flex_none().child(`${i + 1}.`))
    .child(div().min_w(0).truncate().child([describe(e.target), why].filter(Boolean).join(" · ")));
}

// The forecast of a level or of one rule; a rule that left the draft is named, never swapped for the level's queue.
export function queueForecast(view, t, state, chain) {
  if (state.modelsChanged) return view.button(t, "team-models-check", "Каталог изменился. Обновить прогноз", cx => state.load(cx, chain));
  const rules = state.rules();
  const rule = state.ruleOf(state.exception);
  const missing = Boolean(state.exception) && !rule;
  const key = rule ? "x:" + rule.id : state.key;
  const row = missing ? null : state.row(key);
  const where = state.scope === "project" ? projectName(state.project) : state.scopeName();
  const box = v_flex().id("team-check").gap(10).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface);
  box.child(h_flex().gap(8).items_center().flex_wrap()
    .child(div().flex_1().font_semibold().child("Кто возьмет задачу"))
    .child(small(t, `${where} · ${state.dirty ? "с правками" : "сохраненные правила"}`)));
  const tasks = [...Object.entries(roles), ...rules.map((r, i) => ["x:" + r.id, `Правило: ${ruleName(r, i)}`])];
  if (missing) tasks.push(["x:" + state.exception, "Правило удалено"]);
  const pickTask = (v, cx) => {
    state.category = "";
    state.folded = false;
    if (v.startsWith("x:")) {
      state.exception = v.slice(2);
      state.role = state.ruleOf(state.exception)?.level ?? state.role;
    } else {
      state.exception = null;
      state.role = v;
    }
    state.load(cx, chain);
  };
  const narrow = narrowOf(view);
  box.child(h_flex().gap(8).items_end()
    .child(select(view, t, "team-check-role", null, state.exception ? "x:" + state.exception : state.role, tasks, pickTask, { disabled: state.writing }))
    .child(select(view, t, "team-check-type", null, !state.exception && editable(state.role) ? state.category : "", Object.entries(categories),
      (v, cx) => { state.category = v; state.load(cx, chain); }, { disabled: state.writing || Boolean(state.exception) || !editable(state.role), right: narrow }))
    .when(!narrow, el => el.child(div().flex_basis(0).flex_grow(1))));
  if (missing) return box.child(line(t, "Этого правила больше нет в черновике: прогноз по нему не строится. Выбери задачу"));
  box.child(small(t, rule ? `Координатор выбрал правило · ${roles[rule.level]}` : queues().includes(state.role) ? `Обычная очередь · ${rowName(state.key)}` : roles[state.role]));
  if (!row) return box.child(line(t, state.loading || state.writing ? "Проверяю назначение..." : "Прогноз недоступен"));
  const chosen = (row.queue || []).some(e => e.chosen);
  const bar = row.actual ? (chosen ? t.accent : t.working) : t.blocked;
  const used = rule && row.exception?.used ? USED[row.exception.used] : null;
  const why = diagnosis(row);
  const pool = row.actual && row.pool ? { ...row.pool, provider: row.actual.provider } : null;
  // The last answer stays, dimmed, while the next check runs: the panel keeps its height.
  return box.child(h_flex().gap(10).items_stretch().when(state.loading || state.writing, el => el.opacity(0.55))
    .child(div().w(2).flex_none().rounded(1).bg(bar))
    .child(v_flex().gap(3).min_w(0)
      .child(small(t, [used, place(row), `${row.scope === "set" ? originText(state, row) : row.source} / ${rowName(row.matched) || rowName(state.role)}`, state.loading ? "проверяю..." : null].filter(Boolean).join(" · ")))
      .child(div().font_semibold().child(describe(row.actual) || "Спросить: автоматический выбор остановлен"))
      .children((row.queue || []).map((e, i) => entry(t, e, i)))
      .when(Boolean(row.actual && row.compact), el => el.child(small(t, compactLine(row.compact))))
      .when(Boolean(pool), el => el.child(small(t, poolLine(pool))))
      .when(Boolean(why), el => el.child(small(t, why)))));
}
