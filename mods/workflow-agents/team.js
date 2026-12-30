// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { home, settings, shared, setShared } from "herdr";
import { modelSection } from "./models.js";
import * as alias from "./alias.js";
import { hiding } from "./names.js";
import { tr } from "./i18n.js";
import { queueSection, rulesSection, queueForecast, strategyName } from "./queues.js";

export const roles = { coordinator: "Координатор", simple: "Простая", medium: "Средняя", complex: "Сложная", reviewer: "Ревью" };
export const categories = { "": "Все виды работ", interface: "Интерфейс", code: "Код", research: "Исследование", text: "Тексты" };
const kinds = { ...categories, "": "По умолчанию" };
export const LEVELS = ["simple", "medium", "complex"];
export const TYPES = ["interface", "code", "research", "text"];
const scopes = { project: "Этот проект", set: "Набор", common: "Общие" };
export const sources = { project: "Проект", set: "Набор", common: "Общие", legacy: "Настройки роли" };
// A set row names the real set. Hidden mode keeps the alias from areas.sets and drops the path.
export function originText(state, item) {
  if (!item) return "";
  if (item.scope === "profile") return "Настройки профиля";
  if (!item.scope || item.scope === "legacy") return sources.legacy;
  if (item.scope !== "set") return sources[item.scope] || sources.legacy;
  if (hiding()) return state?.setName?.(item.sourceSet) || "Набор";
  const named = item.sourceSet && state?.setName ? state.setName(item.sourceSet) : null;
  const name = named && named !== "?" ? named : item.sourceName;
  const label = name ? `Набор "${name}"` : sources.set;
  if (!item.sourceRoot) return label;
  return `${label} · ${shortPath(item.sourceRoot)}`;
}
const strategies = { priority: "По приоритету", remaining: "По остатку", round_robin: "По кругу" };
const DOT = { codex: "#9dbdf6", claude: "#e9a47d", grok: "#c3b9d8" };
const PROVIDERS = Object.keys(DOT);
const CHEVRON = open => `mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`;
// Below this width the table drops its header and the fields go two in a row.
export const NARROW = 560;
const COLUMNS = [1, 1.25, 1.15, 0.9];
// Unsaved drafts per project in shared state: closing the panel does not lose them.
const DRAFT = "chain.teamDraft";
const DAY = 86_400_000;
const leaf = path => String(path).split("/").pop();
export const projectName = path => hiding() ? alias.project(leaf(path)) : leaf(path);
export const profileName = name => hiding() ? alias.label(name) : name;
const shortPath = path => hiding() ? alias.path(path, home()) : String(path).replace(home(), "~");
const COMPACT = "autocompact.";
const POOL = "pool.";
const ROUTING = "routing", EXCEPTIONS = "exceptions";
function knownRow(key, data) {
  if (Object.hasOwn(roles, key) || key === ROUTING || key === EXCEPTIONS) return true;
  if (key.startsWith(COMPACT)) return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(key.slice(COMPACT.length));
  if (key.startsWith(POOL)) return Object.hasOwn(data.pools ?? {}, key.slice(POOL.length));
  const [level, type, extra] = key.split(".");
  return LEVELS.includes(level) && TYPES.includes(type) && extra === undefined;
}

export const rowName = key => {
  if (key === ROUTING) return "Стратегия очередей";
  if (key === EXCEPTIONS) return "Особые правила";
  if (key?.startsWith(COMPACT)) return `Автосжатие ${profileName(key.slice(COMPACT.length))}`;
  if (key?.startsWith(POOL)) return `Пул ${providerName(key.slice(POOL.length))}`;
  const [role, type] = (key || "").split(".");
  return [roles[role], type && categories[type]].filter(Boolean).join(" / ");
};
const editRule = row => row.rule || { primary: row.planned || row.actual, fallback: row.fallback ?? null };
const sameTarget = (a, b) => ["provider", "profile", "model", "effort"].every(k => a?.[k] === b?.[k])
  && JSON.stringify(a?.profiles ?? null) === JSON.stringify(b?.profiles ?? null);
const sameRule = (a, b) => sameTarget(a?.primary, b?.primary) && sameTarget(a?.fallback, b?.fallback);
const sameModel = (a, b) => Boolean(a && b) && a.provider === b.provider && (a.model ?? null) === (b.model ?? null);
// A target names only what it pins: the forecast fits it when every pinned field matches.
const fits = (target, actual) => Boolean(target && actual) && ["provider", "profile", "model", "effort"]
  .every(k => !target[k] || target[k] === actual[k]) && (!target.profiles || target.profiles.includes(actual.profile));
export const editable = row => LEVELS.includes(row);
export const line = (t, text) => div().text_color(t.muted).child(text);
export const small = (t, text) => div().text_size(12).text_color(t.muted).child(text);
const providerName = key => ({ claude: "Claude", codex: "Codex", grok: "Grok" })[key] || key;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const zoom = () => Number(settings()?.zoom) || 1;
// Key order differs between a saved file and a rule built here.
const canon = v => JSON.stringify(v ?? null, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x);

// A queue is the rule's primary, fallback and tail. chain refuses a write that would drop a saved tail or a saved
// weight of the same place unless it is named, so the tail is always sent and a weight leaving its place says 1.
export const queueList = rule => rule ? [rule.primary, rule.fallback, ...(rule.extra || [])].filter(Boolean) : [];
const queueRule = (rule, list, saved = null) => {
  const before = queueList(saved);
  const next = list.map((t, i) => t.weight === undefined && (before[i]?.weight ?? 1) !== 1 ? { ...t, weight: 1 } : t);
  return { ...rule, primary: next[0], fallback: next[1] ?? null, extra: next.slice(2) };
};
// Weight 1 and an empty tail are chain's defaults: a draft equal to the saved row up to them leaves the draft.
const bare = t => t && t.weight === 1 ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== "weight")) : t;
const plain = rule => !rule?.primary ? rule
  : { ...rule, primary: bare(rule.primary), fallback: bare(rule.fallback ?? null), extra: rule.extra?.length ? rule.extra.map(bare) : undefined };

// Codex models are gpt-<version>-<name>, Claude ones claude-<family>-<major>-<minor>; anything else stays as is.
export const shownId = id => hiding() && /[\\/]/.test(id) ? alias.project(id) : id;

export function modelName(id, short = false) {
  if (!id) return "";
  let m = /^gpt-(\d[\d.]*)((?:-[a-z]+)*)$/.exec(id);
  if (m) return [short ? null : "Codex", m[1], ...m[2].split("-").filter(Boolean).map(cap)].filter(Boolean).join(" ");
  m = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d+))?)?$/.exec(id);
  if (m) return [short ? null : "Claude", cap(m[1]), m[3] ? `${m[2]}.${m[3]}` : m[2]].filter(Boolean).join(" ");
  return shownId(id);
}
const title = target => !target ? "" : target.model ? modelName(target.model) : providerName(target.provider);
export const describe = target => {
  if (!target) return "";
  const names = target.profiles ? target.profiles.map(profileName).join(", ")
    : target.profile && (target.model || target.provider !== target.profile) ? profileName(target.profile) : null;
  return [title(target), names, target.effort].filter(Boolean).join(" · ");
};
// A grid cell and a palette button are narrow: the short model name, with the provider when it is only a number.
export const shortName = (provider, model) => {
  if (!model) return providerName(provider);
  const s = modelName(model, true);
  return /^\d/.test(s) && !/codex/i.test(s) ? `${providerName(provider)} ${s}` : s;
};
export function modelOptions(options) {
  const first = new Map(), repeated = new Set(), mixed = new Set();
  for (const [, name, , provider] of options) {
    if (first.has(name)) {
      repeated.add(name);
      if (first.get(name) !== provider) mixed.add(name);
    } else first.set(name, provider);
  }
  return options.map(([value, name, model, provider]) => {
    if (!repeated.has(name)) return [value, name];
    const id = model ? shownId(model) : "Из настроек";
    return [value, mixed.has(name) ? providerName(provider) + " · " + id : id];
  });
}
const label = target => target ? shortName(target.provider, target.model) : "Авто";
export const toolId = target => target.model == null ? `auto-${target.provider}` : `${target.provider}-${target.model}`;
export const shownNote = note => note && hiding() ? "Проверьте модель и профиль назначения" : note;

// chain's reasons name profiles and paths: with names hidden only the kind of reason is left.
export function reason(s) {
  s = String(s ?? "");
  if (!hiding()) return s;
  const pct = s.match(/(5ч|5 часов|неделя) [\d.]+% \(порог [\d.]+%\)/g);
  if (pct) return pct.join(", ");
  if (s.includes("устарели")) return "Данные об остатке устарели";
  if (s.includes("не подтверждена")) return "Доступность модели не подтверждена";
  if (s.includes("неизвестен")) return "Остаток неизвестен";
  if (s.includes("Спросить")) return "Спросить";
  if (s.includes("папка не доверена")) return "Папка не доверена";
  if (s.includes("модел")) return "Модель недоступна";
  return "Профиль недоступен";
}

export const diagnosis = result => (result?.reasons || []).map(reason).join(" · ");

// Names the project does not see keep their place after the same neighbour, as chain merges a pool order.
function merged(old, next, visible) {
  const result = [...next];
  old.forEach((name, i) => {
    if (visible.includes(name) || result.includes(name)) return;
    const before = old.slice(0, i).reverse().find(n => result.includes(n));
    result.splice(before ? result.indexOf(before) + 1 : 0, 0, name);
  });
  return result;
}

const drafts = () => {
  const all = { ...(shared(DRAFT) || {}) };
  for (const [project, d] of Object.entries(all)) if (!(Date.now() - (d?.at ?? 0) < DAY)) delete all[project];
  return all;
};

export class TeamEditor {
  constructor(project, { restore = false } = {}) {
    this.project = project;
    this.scope = "project";
    this.role = "complex";
    this.category = "";
    this.changes = {};
    this.original = {};
    this.seq = 0;
    // What a grid cell inherits from outside the edited scope, learned from chain's answers: it does not depend on the draft.
    this.outer = {};
    this.history = [];
    this.tool = null;
    this.notice = "";
    const kept = restore ? drafts()[project] : null;
    if (kept?.changes && Object.keys(kept.changes).length) {
      this.scope = Object.hasOwn(scopes, kept.scope) ? kept.scope : "project";
      // A set's draft belongs to the set it was made in, not to whichever set the project is in later.
      if (this.scope === "set") this.setId = kept.set ?? null;
      this.changes = kept.changes;
      this.stale = kept.base ?? {};
      this.moved = Array.isArray(kept.moved) ? kept.moved : [];
      this.restored = true;
    }
  }
  get key() { return this.role + (this.category && editable(this.role) ? "." + this.category : ""); }
  get dirty() { return Object.keys(this.changes).length > 0; }
  get localKeys() {
    return Object.keys({ ...this.data?.base, ...this.changes }).filter(key => this.own(key) != null);
  }

  get inheriting() {
    return this.scope === "project" && !!this.data && !this.custom && !this.localKeys.length;
  }

  get resetProblem() {
    if (this.ruleForm || this.chip) return tr("Finish or cancel the open edit first.");
    if (Object.keys(this.data?.base ?? {}).some(key => !knownRow(key, this.data))) return tr("Some project rules are unknown. Update the panel before resetting.");
    return null;
  }

  get modeBusy() {
    return this.loading || this.writing || this.modelBusy || this.pending || !this.data || this.scope !== "project";
  }

  useCustom(cx, chain) {
    if (this.modeBusy || !this.inheriting) return;
    if (chain && this.history.at(-1)?.reset) return this.undo(cx, chain);
    this.custom = true;
    cx.notify();
  }

  useInherited(cx, chain) {
    if (this.modeBusy || this.inheriting || this.resetProblem || this.conflict || this.outside || this.error) return;
    this.custom = false;
    this.tool = null;
    const before = this.changes;
    const next = Object.fromEntries(Object.keys(this.data.base ?? {}).map(key => [key, null]));
    if (!this.exception && canon(before) === canon(next)) { cx.notify(); return; }
    this.checkpoint(before, true);
    this.changes = next;
    this.exception = null;
    this.notice = "";
    this.after(cx, chain);
  }

  leaveScope() {
    this.history = [];
    this.custom = false;
    this.added = [];
    this.exception = null;
    this.closeForms();
  }

  get selected() { return this.row(this.key) || this.data?.rows[this.role]; }
  // chain with pools answers every row and takes profile lists; the older one has neither.
  get modern() { return Boolean(this.data && "pools" in this.data); }
  // chain with queues answers routing, even when no scope sets it.
  get queues() { return Boolean(this.data && ROUTING in this.data); }
  row(key) { return (this.previewKey === key && this.preview) || this.visible?.[key] || this.data?.rows?.[key] || null; }
  // The project's area as chain last said it: its set, the sets' names and whether there is one.
  get set() { return this.areas?.set ?? null; }
  setName(id = this.setId ?? this.set) {
    const list = this.areas?.sets ?? [];
    const n = list.findIndex(s => s.id === id) + 1;
    return hiding() ? `Набор ${n || "?"}` : list.find(s => s.id === id)?.name ?? "?";
  }
  scopeName(scope = this.scope) { return scope === "set" ? `Набор "${this.setName()}"` : scopes[scope]; }

  // Two set-scope rows are the same area only when they name this set. A missing id keeps the old reading.
  sameArea(row, scope = this.scope) {
    if (!row?.scope || row.scope !== scope) return false;
    if (scope !== "set") return true;
    const id = this.setId ?? this.set;
    return !row.sourceSet || row.sourceSet === id;
  }

  // The set tab edits the set the project is in now; a draft made for another set must not go there.
  drift() {
    if (this.scope !== "set") return null;
    if (!this.areas) return "эта версия chain не знает наборов";
    if (this.areas.set !== this.setId) {
      return this.areas.set ? `проект теперь в наборе "${this.setName(this.areas.set)}", черновик сделан для "${this.setName()}"`
        : `проект больше не в наборе "${this.setName()}"`;
    }
    return null;
  }

  // The accounts panel's reread names the saved settings' revision: a change made elsewhere after this
  // editor's last full read is shown, the draft stays. An answer asked before that read says nothing.
  watch(project, revision, started) {
    if (project !== this.project || revision == null || this.revision == null || this.writing || this.loading) return;
    if (!(started > (this.readAt ?? Infinity))) return;
    this.outside = revision !== this.revision;
  }

  enterSet() {
    this.scope = "set";
    this.setId = this.set;
  }

  args(action, request) {
    // An exception's forecast is asked on its level; a write never names one.
    const rule = action === "save" || action === "restore" ? null : this.ruleOf(this.exception);
    const typed = !rule && this.category && editable(this.role);
    return ["team", action, "--summary", "--cwd", this.project, "--scope", this.scope, "--row", rule ? rule.level : this.role,
      ...(typed ? ["--category", this.category] : []), ...(rule ? ["--exception", rule.id] : []),
      "--request", JSON.stringify(request)];
  }

  load(cx, chain, full = false) {
    if (this.modelBusy) {
      this.modelLoad = { full: Boolean(full || this.modelLoad?.full) };
      return;
    }
    const seq = ++this.seq;
    const exception = this.ruleOf(this.exception)?.id;
    const key = exception ? "x:" + exception : this.key;
    const scope = this.scope;
    const args = this.args(full ? "show" : "preview", { changes: this.changes });
    const stale = full ? this.stale : null;
    this.loading = true;
    this.full = full;
    this.checking = !full;
    this.stale = null;
    this.error = null;
    this.failure = null;
    this.saved = null;
    this.restoreAsked = false;
    cx.spawn(async cx => {
      try {
        const d = await chain(args, 90_000);
        if (seq !== this.seq) return;
        this.modelsChanged = false;
        if (this.data && d.models_version) {
          this.data.models_version = d.models_version;
          this.data.profiles = d.profiles;
        }
        if (full || !this.data) {
          if (stale) {
            this.markMoved(stale, d.base);
          } else {
            this.original = {};
            this.moved = null;
          }
          if (this.scope === "project" && stale && Object.values(this.changes).some(v => v === null)) {
            const added = Object.keys(d.base).filter(k => !Object.hasOwn(stale, k) && !Object.hasOwn(this.changes, k));
            this.added = [...new Set([...(this.added ?? []), ...added])];
          } else this.added = [];
          this.outer = {};
          this.typed = new Set();
          this.data = d;
          this.conflict = null;
          if ("areas" in d) this.areas = d.areas ?? null;
          // Viewing a set with no draft follows the project into its new set.
          if (this.scope === "set" && !this.dirty && this.areas?.set) this.setId = this.areas.set;
          this.revision = d.team_revision ?? null;
          // Only a panel reread asked after this answer came can tell a change made elsewhere.
          this.readAt = Date.now();
          this.outside = false;
        }
        // Rows stay until the next answer replaces them, so nothing shrinks while a check runs.
        this.visible = exception ? { ...d.rows } : { ...d.rows, [key]: d.selected };
        this.views = { [ROUTING]: d.routing, [EXCEPTIONS]: d.exceptions };
        this.learn(this.visible, scope);
        // The draft's models decide which own window a profile shows; base and version stay from the full read.
        this.compact = d.compact;
        this.poolView = d.pools;
        this.preview = d.selected;
        this.previewKey = key;
        if (!full && JSON.stringify(this.data.version) !== JSON.stringify(d.version)) this.conflict ||= CHANGED;
        this.inheritors = d.inheritors;
      } catch (e) {
        if (seq === this.seq) this.error = e.message;
      } finally {
        if (seq === this.seq) {
          this.loading = false;
          this.checking = false;
          // A press during the check saves after it, only if the check went through and the draft is the one pressed on.
          const queued = this.queued;
          this.queued = null;
          if (queued && !full && queued === JSON.stringify(this.changes)) this.save(cx, chain, "save");
          if (this.again && !this.writing) this.refresh(cx, chain);
          cx.notify();
        }
      }
    });
  }

  learn(rows, scope) {
    for (const [k, r] of Object.entries(rows || {})) {
      if (!r || !(editable(k.split(".")[0]) || k === "reviewer")) continue;
      if (r.scope && !this.sameArea(r, scope)) {
        // The whole rule: a queue's tail and weights stay when the row is copied into this scope.
        const rule = r.rule || { primary: r.planned ?? null, fallback: r.fallback ?? null };
        this.outer[k] = { rule, known: true, scope: r.scope, key: r.matched || k,
          sourceSet: r.sourceSet, sourceRoot: r.sourceRoot, sourceName: r.sourceName };
      } else if (r.parent && !this.sameArea(r.parent, scope) && !this.outer[k]?.known) {
        // parent.rule is the whole queue. An older answer has only planned, so a reset must not promise the rest.
        const told = Object.hasOwn(r.parent, "rule");
        this.outer[k] = {
          rule: r.parent.rule ?? { primary: r.parent.planned ?? null, fallback: null },
          known: told, scope: r.parent.scope, key: r.parent.key,
          sourceSet: r.parent.sourceSet, sourceRoot: r.parent.sourceRoot, sourceName: r.parent.sourceName,
        };
      }
    }
  }

  own(key) { return Object.hasOwn(this.changes, key) ? this.changes[key] : this.data?.base?.[key] ?? null; }

  // What the cell would inherit without its own row.
  inherits(key) {
    const [level, type] = key.split(".");
    const up = type ? this.own(level) : null;
    if (up) return { rule: up, own: false, known: true, scope: this.scope, key: level };
    const out = this.outer[key] || (type && this.outer[level] && { ...this.outer[level], known: false, guess: true });
    const rule = out?.rule ? { ...out.rule, fallback: out.rule.fallback ?? null } : null;
    return out ? { rule, own: false, known: out.known, guess: out.guess,
      scope: out.scope, key: out.key, sourceSet: out.sourceSet, sourceRoot: out.sourceRoot, sourceName: out.sourceName } : null;
  }

  cell(key) {
    const own = this.own(key);
    return own ? { rule: own, own: true, known: true, scope: this.scope, key } : this.inherits(key);
  }

  // Palette: one button per model a profile offers to some executor level (or to the level given); a provider whose profiles list no models gives one button.
  tools(level = null) {
    const found = new Map();
    const add = (provider, model) => {
      const tool = { provider, model, id: toolId({ provider, model }) };
      if (!found.has(tool.id)) found.set(tool.id, tool);
    };
    const usable = Object.values(this.data?.profiles || {}).filter(p => level ? p.rows?.includes(level) : p.rows?.some(editable));
    for (const p of usable) for (const model of Object.keys(p.models || {})) add(p.provider, model);
    for (const p of usable) if (![...found.values()].some(x => x.provider === p.provider)) add(p.provider, null);
    const rank = t => PROVIDERS.indexOf(t.provider) + 1 || PROVIDERS.length + 1;
    return [...found.values()].sort((a, b) => rank(a) - rank(b));
  }

  fitting(provider, model, level) {
    return Object.entries(this.data?.profiles || {})
      .filter(([, p]) => p.provider === provider && p.rows?.includes(level) && (!model || Object.hasOwn(p.models || {}, model)))
      .map(([name]) => name);
  }

  efforts(target, level) {
    if (!target?.model) return [];
    const names = target.profiles || (target.profile ? [target.profile] : null);
    const found = new Set();
    for (const name of this.fitting(target.provider, target.model, level)) {
      if (!names || names.includes(name)) for (const e of this.data.profiles[name].models[target.model] || []) found.add(e);
    }
    return [...found];
  }

  // A new model for a target: another provider drops the rest; the same one keeps the profiles and effort that still fit.
  retarget(prev, tool, level, notes) {
    const next = { provider: tool.provider, ...(tool.model ? { model: tool.model } : {}) };
    if (!prev || prev.provider !== tool.provider) return next;
    const names = prev.profiles || (prev.profile ? [prev.profile] : []);
    if (names.length) {
      const fit = this.fitting(tool.provider, tool.model, level);
      const kept = names.filter(n => fit.includes(n));
      // A pinned profile never widens to any profile on its own.
      if (!kept.length) {
        notes.push(`${names.map(profileName).join(", ")} без ${shortName(tool.provider, tool.model)}: сначала смени профиль в деталях`);
        return null;
      }
      if (kept.length < names.length) notes.push(`Убраны профили без ${shortName(tool.provider, tool.model)}: ${names.filter(n => !kept.includes(n)).map(profileName).join(", ")}`);
      if (kept.length === 1) next.profile = kept[0]; else next.profiles = kept;
    }
    if (prev.effort) {
      if (this.efforts(next, level).includes(prev.effort)) next.effort = prev.effort;
      else notes.push(`Усилие ${prev.effort} недоступно для ${shortName(tool.provider, tool.model)}: берется из настроек`);
    }
    return next;
  }

  choose(id, cx) {
    this.tool = id === null || this.tool === id ? null : id;
    this.notice = "";
    cx.notify();
  }

  focus(key) {
    const [level, type = ""] = key.split(".");
    this.role = level;
    this.category = type;
    this.folded = false;
    return !this.visible?.[key];
  }

  pick(cx, chain, key) {
    if (this.writing || !this.data) return;
    this.notice = "";
    const unseen = this.focus(key);
    const done = () => { if (unseen) this.load(cx, chain); cx.notify(); };
    const cell = this.cell(key);
    if (this.tool === "inherit") {
      if (cell?.own) return this.edit(cx, chain, { [key]: null });
      return done();
    }
    const tool = this.tools().find(x => x.id === this.tool);
    if (!tool) return done();
    const level = key.split(".")[0];
    if (!this.fitting(tool.provider, tool.model, level).length) {
      this.notice = `${shortName(tool.provider, tool.model)} нельзя назначить на задачи "${roles[level]}"`;
      return done();
    }
    if (!cell || cell.known === false) {
      this.notice = "Назначение ячейки уточняется, нажми еще раз после проверки";
      return done();
    }
    const was = cell.rule.primary;
    if (was && sameModel(was, tool)) return done();
    const notes = [];
    const primary = this.retarget(was, tool, level, notes);
    if (!primary) { this.notice = notes.join(". "); return done(); }
    let fallback = cell.rule.fallback ?? null;
    if (sameModel(fallback, primary)) {
      fallback = null;
      notes.push(`Запасной совпал с основным. Выбран режим "Спросить"`);
    }
    this.edit(cx, chain, { [key]: { ...cell.rule, primary, fallback } }, notes.join(". "));
  }

  // One target of a cell from the details; an inherited cell gets its own row.
  setSlot(cx, chain, key, slot, target, notes = []) {
    const cell = this.cell(key);
    if (this.writing || !cell || cell.known === false) return;
    const rule = { ...cell.rule, fallback: cell.rule.fallback ?? null, [slot]: target };
    if (slot === "primary" && sameModel(rule.fallback, rule.primary)) {
      rule.fallback = null;
      notes.push(`Запасной совпал с основным. Выбран режим "Спросить"`);
    }
    this.edit(cx, chain, { [key]: rule }, notes.join(". "));
  }

  // A whole-row setting (routing, exceptions) as the draft makes it: this scope's own or the one it inherits.
  setting(name) {
    const drafted = Object.hasOwn(this.changes, name);
    const own = drafted ? this.changes[name] : this.data?.base?.[name] ?? null;
    const view = this.views?.[name] ?? this.data?.[name] ?? null;
    const parent = view?.parent ?? null;
    const place = item => ({ sourceSet: item?.sourceSet, sourceRoot: item?.sourceRoot, sourceName: item?.sourceName });
    if (own) return { value: own, own: true, scope: this.scope, parent,
      ...(this.scope === "set" ? { sourceSet: this.setId ?? this.set } : {}) };
    const up = this.inherited(name);
    return { value: up, own: false, scope: up?.scope ?? "legacy", parent, ...place(up) };
  }

  // A view of this set is its own row. Another set with the same scope is the parent that applies.
  inherited(name) {
    const view = this.views?.[name] ?? this.data?.[name] ?? null;
    if (!view) return null;
    if (!this.sameArea(view)) return view;
    return view.parent ?? null;
  }

  strategy() { return this.setting(ROUTING).value?.strategy ?? "priority"; }
  rules() { return this.setting(EXCEPTIONS).value?.items ?? []; }
  ruleOf(id) { return id ? this.rules().find(r => r.id === id) ?? null : null; }

  setStrategy(cx, chain, strategy) {
    this.edit(cx, chain, { [ROUTING]: strategy === null ? null : { strategy } });
  }

  // A queue by key: a level row, or "x:<id>" for an exception's own queue.
  queue(qkey) {
    if (qkey.startsWith("x:")) {
      const item = this.ruleOf(qkey.slice(2));
      return item && { list: queueList(item.rule), rule: item.rule, level: item.level, own: true, known: true };
    }
    const c = this.cell(qkey);
    return c && { ...c, list: queueList(c.rule), level: qkey.split(".")[0], known: c.known !== false };
  }

  setQueue(cx, chain, qkey, list, notes = []) {
    const q = this.queue(qkey);
    if (this.writing || !q?.known || !list.length) return;
    const id = qkey.startsWith("x:") ? qkey.slice(2) : null;
    const saved = id ? this.data.base[EXCEPTIONS]?.items?.find(r => r.id === id)?.rule : this.data.base[qkey];
    const rule = queueRule(q.rule, list, saved);
    if (id) this.setRule(cx, chain, id, { rule }, notes);
    else this.edit(cx, chain, { [qkey]: rule }, notes.join(". "));
  }

  // Exceptions are one row: changing a rule of an inherited list makes the whole list this scope's own.
  setRules(cx, chain, items, notes = []) {
    this.edit(cx, chain, { [EXCEPTIONS]: { items } }, notes.join(". "));
  }

  setRule(cx, chain, id, patch, notes = []) {
    if (this.writing || !this.ruleOf(id)) return;
    this.setRules(cx, chain, this.rules().map(r => r.id === id ? { ...r, ...patch } : r), notes);
  }

  removeRule(cx, chain, id) {
    if (this.writing || !this.ruleOf(id)) return;
    if (this.chip?.qkey === "x:" + id) this.chip = null;
    this.setRules(cx, chain, this.rules().filter(r => r.id !== id));
  }

  // A new rule starts with the first model of its level's queue; the coordinator picks it by the condition.
  addRule(cx, chain, { condition, level, otherwise }) {
    if (this.writing) return "Идет сохранение";
    const items = this.rules();
    const first = this.queue(level)?.list[0]
      ?? this.tools().filter(x => this.fitting(x.provider, x.model, level).length).map(x => ({ provider: x.provider, ...(x.model ? { model: x.model } : {}) }))[0];
    if (!first) return `Для задач "${roles[level]}" нет доступных моделей`;
    const { weight: _w, ...primary } = first;
    let id;
    do id = "r" + Math.random().toString(36).slice(2, 8); while (!/^r[a-z0-9]{6}$/.test(id) || items.some(r => r.id === id));
    this.setRules(cx, chain, [...items, { id, condition, level, otherwise, rule: { primary, fallback: null, extra: [] } }]);
    return null;
  }

  // The chip being edited: a copy of one target of a queue, or a new one; nothing reaches the draft before "Применить".
  openChip(cx, qkey, index) {
    if (this.writing) return;
    this.notice = "";
    const q = this.queue(qkey);
    if (this.chip?.qkey === qkey && this.chip.index === index) this.chip = null;
    else if (!q?.known) this.notice = "Очередь уточняется, нажми еще раз после проверки";
    else {
      let target = index === null ? null : q.list[index];
      if (!target) {
        const tool = this.tools(q.level).find(x => !q.list.some(y => sameModel(y, x)));
        if (tool) target = { provider: tool.provider, ...(tool.model ? { model: tool.model } : {}) };
      }
      if (target) {
        this.chip = { qkey, index, target: { ...target }, position: index === null ? q.list.length + 1 : index + 1, was: canon(q.list), note: "" };
      } else this.notice = "Все доступные модели уже в очереди";
    }
    cx.notify();
  }

  chipModel(id) {
    const c = this.chip, q = c && this.queue(c.qkey);
    const tool = q && this.tools(q.level).find(x => x.id === id);
    if (!tool) return;
    const notes = [];
    const next = this.retarget(c.target, tool, q.level, notes);
    if (next && c.target.weight !== undefined) next.weight = c.target.weight;
    if (next) c.target = next;
    c.note = notes.join(". ");
  }

  // Applies the chip on the queue it was opened on; a queue changed meanwhile (undo, another answer) is not guessed at.
  applyChip(cx, chain, remove = false) {
    const c = this.chip, q = c && this.queue(c.qkey);
    if (!c || this.writing) return;
    if (!q || canon(q.list) !== c.was) {
      this.chip = null;
      this.notice = "Очередь изменилась, открой модель еще раз";
      cx.notify();
      return;
    }
    const list = [...q.list];
    if (c.index !== null) list.splice(c.index, 1);
    if (remove) {
      if (!list.length) { c.note = "В очереди нужна хотя бы одна модель. Наследование возвращает \"Сбросить\""; cx.notify(); return; }
    } else {
      if (list.some(x => sameModel(x, c.target))) { c.note = "Эта модель уже есть в очереди"; cx.notify(); return; }
      list.splice(Math.min(c.position - 1, list.length), 0, c.target);
    }
    this.chip = null;
    this.setQueue(cx, chain, c.qkey, list, c.note ? [c.note] : []);
  }

  closeForms() {
    this.chip = null;
    this.ruleForm?.text?.release?.();
    this.ruleForm = null;
  }

  unchanged(key, rule) {
    const saved = this.data.base[key] ?? null;
    if (key.startsWith(POOL) && rule && saved) {
      const seen = this.poolOf(key.slice(POOL.length))?.admitted ?? [];
      return (rule.strategy ?? "priority") === (saved.strategy ?? "priority")
        && canon(merged(saved.order || [], rule.order || [], seen)) === canon(saved.order || []);
    }
    // Nothing saved here and the same as inherited: an own copy would only cut the scope off from its parent.
    if (!saved && rule && key === ROUTING) return (rule.strategy ?? "priority") === (this.inherited(key)?.strategy ?? "priority");
    if (!saved && rule && key === EXCEPTIONS) return canon(rule.items ?? []) === canon(this.inherited(key)?.items ?? []);
    return canon(plain(rule)) === canon(plain(saved));
  }

  // Grid, details and pools change the draft here: a row equal to the saved one leaves the draft, every step can be undone.
  edit(cx, chain, edits, notice = "") {
    if (this.writing) return;
    const before = this.changes;
    const changes = { ...before };
    for (const [key, rule] of Object.entries(edits)) {
      if (this.unchanged(key, rule)) delete changes[key]; else changes[key] = rule;
    }
    this.notice = notice;
    if (canon(changes) === canon(before)) { cx.notify(); return; }
    this.checkpoint(before);
    this.changes = changes;
    this.after(cx, chain);
  }

  after(cx, chain) {
    // Keep individual edits open even when they remove the last override.
    if (this.scope === "project" && !this.history.at(-1)?.reset) this.custom = true;
    this.remember();
    this.queued = null;
    this.load(cx, chain);
    cx.notify();
  }

  checkpoint(changes, reset = false) {
    this.history.push({ changes, base: this.data.base, role: this.role, category: this.category, exception: this.exception, reset });
  }

  markMoved(before, base) {
    const moved = Object.keys(this.changes).filter(k => canon(before[k]) !== canon(base[k]));
    this.moved = [...new Set([...(this.moved ?? []), ...moved])];
  }

  track(before) {
    if (canon(before) !== canon(this.changes)) this.checkpoint(before);
  }

  change(cx, chain, rule) {
    const before = { ...this.changes };
    const own = this.data.base[this.key];
    if (!Object.hasOwn(this.changes, this.key) && this.selected) this.original[this.key] = editRule(this.selected);
    if ((!own && rule === null) || sameRule(own || this.original[this.key], rule)) delete this.changes[this.key];
    else this.changes[this.key] = rule;
    this.track(before);
    this.after(cx, chain);
  }

  undo(cx, chain) {
    if (this.writing || !this.history.length) return;
    const last = this.history.pop();
    this.closeForms();
    if (last.reset) {
      this.custom = true;
      this.exception = last.exception;
    }
    this.changes = last.changes;
    if (last.base !== this.data.base) this.markMoved(last.base, this.data.base);
    this.role = last.role;
    this.category = last.category;
    this.notice = "";
    this.after(cx, chain);
  }

  // Rereads the settings with the draft on top; rows saved elsewhere meanwhile stay named until the draft is saved.
  refresh(cx, chain) {
    if (this.writing || !this.data) return;
    if (this.loading) { this.again = true; return; }
    this.again = false;
    this.queued = null;
    this.stale = this.data.base;
    this.load(cx, chain, true);
  }

  recheck(cx, chain) {
    if (this.full) this.refresh(cx, chain); else this.load(cx, chain);
  }

  // An executor compaction window of one Claude profile in this scope; null inherits.
  setCompact(cx, chain, key, window) {
    const before = { ...this.changes };
    const own = this.data.base[key]?.window ?? null;
    if (window === own) delete this.changes[key];
    else this.changes[key] = window === null ? null : { window };
    this.track(before);
    this.after(cx, chain);
  }

  // The pool in force for a provider as the draft makes it; the order lists only the profiles this project sees.
  poolOf(provider) {
    const shown = this.poolView?.[provider] ?? this.data?.pools?.[provider];
    if (!shown) return null;
    const admitted = [...shown.order];
    const key = POOL + provider;
    const drafted = Object.hasOwn(this.changes, key);
    const own = drafted ? this.changes[key] : this.data.base[key] ?? null;
    const parent = shown.parent ?? null;
    const place = setting => ({ sourceSet: setting?.sourceSet, sourceRoot: setting?.sourceRoot, sourceName: setting?.sourceName });
    if (drafted && own === null) return { ...(parent || shown), admitted, own: false, parent };
    if (own) {
      const order = (own.order || []).filter(n => admitted.includes(n)).concat(admitted.filter(n => !(own.order || []).includes(n)));
      return { order, strategy: own.strategy ?? "priority", scope: this.scope, admitted, own: true, parent,
        ...(this.scope === "set" ? { sourceSet: this.setId ?? this.set } : {}) };
    }
    return { order: shown.order, strategy: shown.strategy, scope: shown.scope, ...place(shown), admitted, own: false, parent };
  }

  setPool(cx, chain, provider, { order, strategy }) {
    const now = this.poolOf(provider);
    if (!now) return;
    // A pool made here keeps the inherited strategy; under the role's settings it starts by priority.
    const kept = now.own || now.scope !== "legacy" ? now.strategy : "priority";
    this.edit(cx, chain, { [POOL + provider]: { order: order ?? now.order, strategy: strategy ?? kept } });
  }

  movePool(cx, chain, provider, i, step) {
    const order = [...(this.poolOf(provider)?.order || [])];
    const j = i + step;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    this.setPool(cx, chain, provider, { order });
  }

  remember() {
    const all = drafts();
    if (this.dirty) {
      const moved = this.moved?.filter(key => Object.hasOwn(this.changes, key));
      all[this.project] = { ...(moved?.length ? { moved } : {}), scope: this.scope, changes: this.changes, base: this.data?.base ?? {}, at: Date.now(),
        ...(this.scope === "set" ? { set: this.setId } : {}) };
    }
    else delete all[this.project];
    setShared(DRAFT, Object.keys(all).length ? all : null);
  }

  drop() {
    this.leaveScope();
    this.changes = {};
    this.queued = null;
    this.notice = "";
    this.restored = false;
    this.remember();
  }

  discard(cx, chain) {
    this.drop();
    if (this.drift()) { this.scope = "project"; this.setId = null; this.data = null; }
    this.load(cx, chain, true);
  }

  // The older chain refuses pools and profile lists, and must not get them.
  unsupported() {
    if (this.modern) return null;
    const keys = Object.entries(this.changes).filter(([k, r]) => k.startsWith(POOL) || [r?.primary, r?.fallback].some(x => x?.profiles));
    return keys.length ? `эта версия chain не знает пулов и списков профилей: ${keys.map(([k]) => rowName(k)).join(", ")}` : null;
  }

  save(cx, chain, action, done) {
    if (this.writing || this.conflict || this.error || !this.data || this.drift()) return;
    if (this.loading) {
      if (this.checking && action === "save" && !done) { this.queued = JSON.stringify(this.changes); cx.notify(); }
      return;
    }
    const refused = action === "save" && this.unsupported();
    if (refused) { this.failure = refused; cx.notify(); return; }
    this.writing = true;
    this.failure = null;
    this.saved = null;
    const saved = { action, scope: this.scope, project: this.project };
    const args = this.args(action, { changes: this.changes, version: this.data.version, base: this.data.base,
      ...(this.scope === "set" ? { set: this.setId } : {}) });
    cx.notify();
    cx.spawn(async cx => {
      try {
        await chain(args);
        this.drop();
        this.pending = null;
        this.data = null;
        if (done) done(cx); else this.load(cx, chain, true);
        this.saved = saved;
      } catch (e) {
        // chain refuses a stale version with this text; anything else, a timeout included, may be pressed again.
        if (/^настройки изменились/i.test(e.data?.error ?? "")) this.conflict = e.message;
        else this.failure = e.message;
      } finally {
        this.writing = false;
        cx.notify();
      }
    });
  }
}

const CHANGED = "Настройки изменились в другом месте";

const savedText = s => s.action === "restore" ? "Предыдущие настройки восстановлены"
  : "Сохранено. Новые задачи уже используют эти правила";

// Why the draft is not saved yet, next to the save button.
function saveStatus(t, state) {
  const hide = hiding();
  const bad = text => div().text_color(t.blocked).child(text);
  const lines = [];
  if (state.restored && state.dirty) lines.push(line(t, "Восстановлен несохраненный черновик: проверь и сохрани или отмени"));
  const drift = state.drift();
  if (drift) lines.push(bad(`Набор не сохранить: ${hide ? "набор проекта изменился" : drift}. Отмените черновик или перенесите правки вручную`));
  if (state.outside && !state.conflict) lines.push(bad("Настройки изменились в другом месте. Черновик на месте: обновите, чтобы увидеть их"));
  if (state.conflict) {
    lines.push(bad(`${hide ? CHANGED : cap(state.conflict)}. Черновик на месте: обновите настройки, проверьте и сохраните снова`));
  }
  if (state.error) lines.push(bad(`Прогноз не получен: ${hide ? "ошибка чтения настроек" : state.error}. Сохранение после повторной проверки`));
  if (state.failure) lines.push(bad(`Не сохранено: ${hide ? "ошибка записи настроек" : state.failure}. Черновик на месте, можно повторить`));
  const changed = (state.moved || []).filter(k => Object.hasOwn(state.changes, k));
  if (changed.length) lines.push(bad(`Изменены в другом месте: ${changed.map(rowName).join(", ")}. Сохранение запишет черновик поверх них`));
  else if (state.moved && state.dirty && !state.conflict) lines.push(line(t, "Настройки обновлены, черновик на месте"));
  if (state.dirty && state.added?.some(k => state.own(k))) {
    lines.push(bad(tr("New project rules remain. Review them before choosing Inherit all again.")));
  }
  if (state.queued) lines.push(line(t, "Идет проверка прогноза, сохраню этот черновик сразу после нее"));
  return lines;
}

const changedNames = state => {
  const names = Object.keys(state.changes).map(rowName);
  return names.length > 6 ? `${names.slice(0, 5).join(", ")} и еще ${names.length - 5}` : names.join(", ");
};

function field(t, label) {
  const box = v_flex().gap(3).flex_basis(0).flex_grow(1).min_w(0);
  return label ? box.child(small(t, label)) : box;
}

function opener(t, id, shown, off) {
  return h_flex().id(id).h(30).tooltip(String(shown)).px(10).gap(6).items_center().rounded(5).border_1().border_color(t.border)
    .bg(off ? t.surface : t.raised).text_color(off ? t.muted : t.foreground)
    .when(!off, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
    .child(div().flex_1().min_w(0).truncate().child(shown))
    .when(!off, el => el.child(svg(CHEVRON(true)).size(10).flex_none().text_color(t.muted)));
}

// The open list is remembered on the view, so a single list is open at a time.
// A list near the right edge opens leftwards so it stays inside the panel.
function dropdown(view, t, id, trigger, rows, right) {
  const open = view.teamMenu === id;
  const list = v_flex().id(id + "-list").min_w(170).max_w(Math.min(380, (view.teamWidth ?? 700) - 40)).max_h(300).overflow_y_scroll().py(4).rounded(6)
    .border_1().border_color(t.border).bg(t.popover).shadow_md().children(rows);
  return Popover.new(id + "-menu").anchor(right ? "top_right" : "top_left").open(open)
    .on_open_change((now, cx) => {
      if (now) view.teamMenu = id; else if (view.teamMenu === id) view.teamMenu = null;
      cx.notify();
    })
    .trigger(trigger)
    .when(open, el => el.content(list));
}

function option(t, id, name, on) {
  return h_flex().id(id).px(10).py(5).gap(8).items_center().cursor_pointer()
    .when(on, el => el.bg(t.selected).font_semibold())
    .hover(s => s.bg(t.hover))
    .tooltip(String(name));
}

export function select(view, t, id, label, value, options, pick, { disabled = false, right = false } = {}) {
  const shown = options.find(([v]) => v === value)?.[1] ?? value;
  const off = disabled || options.length < 2;
  const trigger = opener(t, id, shown, off);
  if (off) return field(t, label).child(trigger);
  return field(t, label).child(dropdown(view, t, id, trigger, options.map(([v, name], i) => option(t, `${id}-o${i}`, name, v === value)
    .on_click((_e, cx) => { view.teamMenu = null; if (v !== value) pick(v, cx); cx.notify(); })
    .child(div().min_w(0).truncate().child(name))), right));
}

// Several values at once: the list stays open while the marks are switched.
export function multi(view, t, id, label, shown, options, pick, { disabled = false, right = false } = {}) {
  const off = disabled || options.length < 2;
  const trigger = opener(t, id, shown, off);
  if (off) return field(t, label).child(trigger);
  return field(t, label).child(dropdown(view, t, id, trigger, options.map(([v, name, on], i) => option(t, `${id}-o${i}`, name, on)
    .on_click((_e, cx) => { pick(v, cx); cx.notify(); })
    .child(div().size(12).flex_none().when(on, el => el.child(svg("mods/workflow-agents/check.svg").size(12).text_color(t.accent))))
    .child(div().min_w(0).truncate().child(name))), right));
}

export function fields(view, cells) {
  if ((view.teamWidth ?? 700) >= NARROW || cells.length <= 2) return h_flex().gap(8).items_end().children(cells);
  return v_flex().gap(8)
    .child(h_flex().gap(8).items_end().children(cells.slice(0, 2)))
    .child(h_flex().gap(8).items_end().children(cells.slice(2)));
}

// Provider, model, effort and profile of one target; a provider change drops the rest, a model change the effort.
export function targetControls(view, t, key, label, target, profiles, role, change, fallback = false, disabled = false, editor = null) {
  const box = v_flex().gap(6);
  if (label) box.child(div().font_semibold().child(label));
  const available = Object.entries(profiles).filter(([, p]) => p.rows.includes(role));
  const providers = [...new Set(available.map(([, p]) => p.provider))];
  if (target && !providers.includes(target.provider)) providers.push(target.provider);
  const provider = select(view, t, `team-${key}-provider`, "Провайдер", target?.provider ?? "",
    [...(fallback ? [["", "Спросить"]] : []), ...providers.map(v => [v, providerName(v)])],
    (v, cx) => change(v ? { provider: v } : null, cx), { disabled });
  if (!target) {
    return box.child(fields(view, [provider, v_flex().flex_basis(0).flex_grow(3).min_w(0).pb(6)
      .child(line(t, "Автоматический выбор остановится и спросит"))]));
  }
  const profilesOf = available.filter(([, p]) => p.provider === target.provider);
  const names = profilesOf.map(([name]) => name);
  if (target.profile && !names.includes(target.profile)) names.push(target.profile);
  const patch = (field, value, cx) => {
    const next = { ...target };
    if (value) next[field] = value; else delete next[field];
    if (field === "model") delete next.effort;
    if (field === "profile") delete next.profiles;
    change(next, cx);
  };
  const models = new Map();
  for (const [name, p] of profilesOf) {
    if (target.profile && target.profile !== name) continue;
    if (target.profiles && !target.profiles.includes(name)) continue;
    for (const [model, efforts] of Object.entries(p.models)) {
      models.set(model, [...new Set([...(models.get(model) || []), ...efforts])]);
    }
  }
  const ids = [...models.keys()];
  if (target.model && !models.has(target.model)) ids.push(target.model);
  const efforts = [...(models.get(target.model) || [])];
  if (target.effort && !efforts.includes(target.effort)) efforts.push(target.effort);
  const grok = target.provider === "grok";
  const right = i => (view.teamWidth ?? 700) < NARROW ? i % 2 === 1 : i >= 2;
  // A list of profiles set elsewhere shows as one value; picking another one replaces it.
  const list = target.profiles ? [["*", target.profiles.map(profileName).join(", ")]] : [];
  return box.child(fields(view, [provider,
    select(view, t, `team-${key}-model`, "Модель", target.model || "", [["", "Из настроек"], ...modelOptions(ids.map(m => [m, modelName(m, true), m]))],
      (v, cx) => patch("model", v, cx), { disabled: disabled || grok, right: right(1) }),
    select(view, t, `team-${key}-effort`, "Усилие", target.effort || "", [["", "Из настроек"], ...efforts.map(e => [e, e])],
      (v, cx) => patch("effort", v, cx), { disabled: disabled || grok, right: right(2) }),
    editor?.modern ? profileControl(view, t, editor, key, target, role, "Профиль", disabled, true, change) :
    select(view, t, `team-${key}-profile`, "Профиль", target.profiles ? "*" : target.profile || "", [["", "Авто"], ...list, ...names.map(n => [n, profileName(n)])],
      (v, cx) => patch("profile", v, cx), { disabled: disabled || grok, right: true })]));
}

export const dot = (t, provider) => div().size(7).flex_none().rounded(4).bg(DOT[provider] ?? t.muted);
const column = (i, el) => el.flex_basis(0).flex_grow(COLUMNS[i]).min_w(0);
const aim = (t, row) => h_flex().gap(7).items_center().min_w(0).tooltip(describe(row.planned) || "По доступности")
  .when(Boolean(row.planned), el => el.child(dot(t, row.planned.provider)))
  .child(div().min_w(0).truncate().font_semibold().child(title(row.planned) || "По доступности"));
const spare = row => {
  const first = title(row.fallback) || (row.rule ? "Спросить" : "По пулу роли");
  return row.rule?.extra?.length && row.fallback ? `${first} +${row.rule.extra.length}` : first;
};

function tableHead(t) {
  return h_flex().px(10).pb(8).gap(10).border_b_1().border_color(t.border).text_size(13).text_color(t.muted)
    .children(["Роль или задача", "Основной выбор", "Если недоступен", "Источник"].map((s, i) => column(i, div().truncate().child(s))));
}

function tableRow(view, t, key, row, { type, current, chevron, onClick, disabled }) {
  const narrow = (view.teamWidth ?? 700) < NARROW;
  const source = div().truncate().text_color(row.scope === "project" ? t.accent : t.muted)
    .child(row.scope === "set" ? originText(null, row) : row.source);
  const name = h_flex().id(`team-${key}-name`).gap(6).items_center().min_w(0)
    .when(Boolean(type), el => el.tooltip(`${roles[key]} / ${type}`))
    .when(chevron !== undefined, el => el.child(svg(CHEVRON(chevron)).size(10).flex_none().text_color(t.muted)))
    .child(div().truncate().font_semibold().child(roles[key]));
  const head = v_flex().min_w(0).child(name).when(Boolean(type), el => el
    .child(div().pl(chevron !== undefined ? 16 : 0).truncate().text_size(12).text_color(t.muted).child(type)));
  const el = h_flex().id(`team-${key}`).relative().px(10).gap(10).items_center().border_b_1().border_color(t.border)
    .when(current, el => el.bg(t.selected).child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(current ? t.selected : t.hover)))
    .on_click((_e, cx) => { if (!disabled) onClick(cx); });
  if (narrow) {
    return el.py(8).items_start()
      .child(v_flex().gap(2).flex_basis(0).flex_grow(1).min_w(0).child(head).child(source.text_size(13)))
      .child(v_flex().gap(2).flex_basis(0).flex_grow(1.5).min_w(0).child(aim(t, row))
        .child(div().truncate().text_size(13).text_color(t.muted).child(`Запасной · ${spare(row)}`)));
  }
  return el.when(!type, el => el.h(38)).when(Boolean(type), el => el.py(6))
    .child(column(0, head))
    .child(column(1, aim(t, row)))
    .child(column(2, div().truncate().child(spare(row))))
    .child(column(3, source));
}

// Which of the row's two targets the forecast took, by what each pins.
function slot(row) {
  if (!row.actual) return "Выбора нет";
  if (fits(row.planned, row.actual)) return "Основной выбор";
  if (fits(row.fallback, row.actual)) return "Запасной выбор";
  return "Замена";
}

export const poolLine = p => `Профиль ${providerName(p.provider)}: ${(strategies[p.strategy] || p.strategy).toLowerCase()}${p.scope === "legacy" ? "" : ` · ${p.scope === "set" ? originText(null, p) : sources[p.scope]}`}`;

function forecast(view, t, state, chain) {
  const row = state.loading ? null : state.row(state.key);
  const box = v_flex().id("team-check").gap(10).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface);
  const where = state.scope === "common" ? "Общие" : projectName(state.project);
  box.child(h_flex().gap(8).items_center().flex_wrap()
    .child(div().flex_1().font_semibold().child("Проверить выбор"))
    .child(small(t, `${where} · ${state.dirty ? "с правками" : "сохраненные правила"}`)));
  const pickRole = (v, cx) => { state.role = v; state.category = ""; state.folded = false; state.load(cx, chain); };
  const pickType = (v, cx) => { state.category = v; state.load(cx, chain); };
  box.child(h_flex().gap(8).items_end()
    .child(select(view, t, "team-check-role", null, state.role, Object.entries(roles), pickRole, { disabled: state.writing }))
    .child(select(view, t, "team-check-type", null, editable(state.role) ? state.category : "", Object.entries(categories), pickType,
      { disabled: state.writing || !editable(state.role), right: (view.teamWidth ?? 700) < NARROW }))
    .when((view.teamWidth ?? 700) >= NARROW, el => el.child(div().flex_basis(0).flex_grow(1))));
  if (state.loading || state.writing) return box.child(line(t, "Проверяю назначение..."));
  if (!row) return box.child(line(t, "Прогноз недоступен"));
  const kind = slot(row);
  const bar = kind === "Основной выбор" ? t.accent : row.actual ? t.working : t.blocked;
  const why = diagnosis(row);
  const pool = row.actual && row.pool ? { ...row.pool, provider: row.actual.provider } : null;
  return box.child(h_flex().gap(10).items_stretch()
    .child(div().w(2).flex_none().rounded(1).bg(bar))
    .child(v_flex().gap(2).min_w(0)
      .child(small(t, `${kind} · ${row.scope === "set" ? originText(state, row) : row.source} / ${rowName(row.matched) || rowName(state.role)}`))
      .child(div().font_semibold().child(describe(row.actual) || "Спросить: автоматический выбор остановлен"))
      .when(Boolean(row.actual && row.compact), el => el.child(small(t, compactLine(row.compact))))
      .when(Boolean(pool), el => el.child(small(t, poolLine(pool))))
      .when(Boolean(why), el => el.child(small(t, why)))));
}

const compactSources = { ...sources, profile: "Настройки профиля" };
const windowName = v => v === "auto" ? "Авто Claude" : v === "profile" ? "Настройки профиля"
  : typeof v === "number" ? (v % 1_000_000 === 0 ? `${v / 1_000_000}M` : v % 1000 === 0 ? `${v / 1000}k` : String(v)) : String(v ?? "");

// The profile's own window for the models its executors take; empty when some model is not a full id.
function ownWindow(p) {
  const models = Object.entries(p.own || {});
  if (!models.length || p.unknown?.length) return "";
  const text = v => v == null ? "не задан" : v === "auto" ? "авто" : windowName(v);
  const values = [...new Set(models.map(([, v]) => text(v)))];
  return values.length === 1 ? values[0] : models.map(([m, v]) => `${modelName(m, true)}: ${text(v)}`).join(", ");
}

function inherited(state, p, own) {
  const { value, scope } = p.parent;
  const from = originText(state, p.parent);
  if (value === "profile") return `Наследовать · Настройки профиля${own ? ` (${own})` : ""}${scope === "profile" ? "" : ` · ${from}`}`;
  return `Наследовать · ${windowName(value)} · ${from}`;
}

// The executor's compaction as launched: an unconfirmed window is named as unconfirmed, never as set.
export function compactLine(c) {
  const place = c.scope === "set" ? originText(null, c) : compactSources[c.scope];
  const from = c.scope === "profile" ? "" : ` · ${place}`;
  const chosen = c.value === "profile" ? "настройки профиля" : windowName(c.value);
  if (!c.confirmed) return `Автосжатие: ${chosen}${from} · порог не подтвержден: ${c.note}`;
  if (c.value !== "profile") return `Автосжатие: ${chosen}${from}`;
  return `Автосжатие: ${chosen}${from} · ${c.window == null ? "свой порог не задан" : windowName(c.window)}`;
}

export function foldHead(t, id, open, name, note, toggle) {
  return h_flex().id(id).gap(8).items_center().cursor_pointer()
    .on_click((_e, cx) => toggle(cx))
    .child(svg(CHEVRON(open)).size(10).flex_none().text_color(t.muted))
    .child(div().flex_1().min_w(0).truncate().font_semibold().child(name))
    .child(small(t, note));
}

export const section = (t, id) => v_flex().id(id).gap(8).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface);

// Executor compaction per Claude profile in this scope; a row overrides the other scope and the role's setting.
function compactSection(view, t, state, chain) {
  const data = state.compact || state.data.compact;
  const names = Object.keys(data?.profiles || {});
  if (!names.length) return null;
  const value = key => Object.hasOwn(state.changes, key) ? state.changes[key]?.window ?? null : state.data.base[key]?.window ?? null;
  const own = names.filter(n => value(data.profiles[n].key) !== null).length;
  const edited = names.some(n => Object.hasOwn(state.changes, data.profiles[n].key));
  const open = Boolean(state.compactOpen);
  const narrow = (view.teamWidth ?? 700) < NARROW;
  const busy = state.loading || state.writing;
  const box = v_flex().id("team-compact").gap(8).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface);
  box.child(h_flex().id("team-compact-head").gap(8).items_center().cursor_pointer()
    .on_click((_e, cx) => { state.compactOpen = !open; view.teamMenu = null; cx.notify(); })
    .child(svg(CHEVRON(open)).size(10).flex_none().text_color(t.muted))
    .child(div().flex_1().min_w(0).truncate().font_semibold().child("Автосжатие исполнителей Claude"))
    .child(small(t, [own ? `своих: ${own}` : "все наследуют", edited ? "с правками" : null].filter(Boolean).join(" · "))));
  if (!open) return box;
  box.child(small(t, "Только новые исполнители chain. Текущие сессии, координатор, ревью и передача не меняются. Порог выше окна модели работает как окно"));
  names.forEach((name, i) => {
    const p = data.profiles[name];
    const base = state.data.base[p.key]?.window ?? null;
    const mine = ownWindow(p);
    const options = p.registered
      ? [[null, inherited(state, p, mine)], ["profile", mine ? `Настройки профиля (${mine})` : "Настройки профиля"],
        ["auto", "Авто Claude"], ...data.options.map(n => [n, windowName(n)])]
      : [...(base !== null ? [[base, windowName(base)]] : []), [null, "Убрать строку"]];
    const note = !p.registered ? "нет в реестре Herdr" : !p.pool ? "не в пуле исполнителей" : "";
    const label = v_flex().min_w(0).flex_basis(0).flex_grow(1)
      .child(div().truncate().child(profileName(name)))
      .when(Boolean(note), el => el.child(small(t, note)));
    const pick = select(view, t, `team-compact-${i}`, null, value(p.key), options,
      (v, cx) => state.setCompact(cx, chain, p.key, v), { disabled: busy, right: true });
    box.child(narrow ? v_flex().gap(4).child(label).child(pick)
      : h_flex().gap(10).items_center().child(label).child(h_flex().flex_basis(0).flex_grow(1.4).min_w(0).child(pick)));
  });
  return box;
}

export const fromText = c => [originText(null, c), c.scope === "legacy" ? null : rowName(c.key)].filter(Boolean).join(" / ");

function rowCard(view, t, state, chain, key) {
  const shown = state.row(state.key);
  const box = v_flex().id("team-card").gap(12).p(12).my(8).rounded(6).border_1().border_color(t.border).bg(t.surface);
  box.child(h_flex().gap(8).items_center().flex_wrap()
    .child(div().flex_1().font_semibold().text_size(15).child(roles[key]))
    .when(editable(key), el => el.child(h_flex().gap(8).items_center()
      .child(line(t, "Вид работы"))
      .child(h_flex().w(170).child(select(view, t, "team-type", null, state.category, Object.entries(categories),
        (v, cx) => { state.category = v; state.load(cx, chain); }, { disabled: state.writing, right: true }))))));
  if (!shown) return box.child(line(t, state.loading ? "Проверяю назначение..." : "Назначение недоступно"));
  const draft = state.changes[state.key];
  const rule = draft || editRule(shown);
  const busy = state.loading || state.writing;
  box.child(targetControls(view, t, "primary", "Основной выбор", rule.primary, state.data.profiles, key,
    (v, cx) => state.change(cx, chain, { ...rule, primary: v }), false, busy, state));
  if (rule.primary) box.child(targetControls(view, t, "fallback", "Если недоступен", rule.fallback, state.data.profiles, key,
    (v, cx) => state.change(cx, chain, { ...rule, fallback: v }), true, busy, state));
  if (draft || (draft !== null && state.data.base[state.key])) {
    const parent = shown.parent;
    const from = parent ? [originText(state, parent), parent.key !== state.key ? rowName(parent.key) : null].filter(Boolean).join(" / ") : "";
    const back = parent ? parent.scope : state.scope === "project" ? (state.set ? "set" : "common") : state.scope === "set" ? "common" : "legacy";
    const title = parent?.scope === "set" && parent.sourceSet ? state.setName(parent.sourceSet)
      : (!hiding() && parent?.sourceName) || null;
    const named = title && title !== "?" ? (hiding() ? `Вернуть ${title}` : `Вернуть набор "${title}"`) : null;
    const reset = state.category ? "Убрать исключение для типа" : named || (back === "set" ? "Вернуть набор" : back === "common" ? "Вернуть общие" : "Вернуть настройки роли");
    const narrow = (view.teamWidth ?? 700) < NARROW;
    box.child((narrow ? v_flex().items_start().gap(6) : h_flex().gap(10).items_center().flex_wrap())
      .child(view.button(t, "team-reset", reset, cx => state.change(cx, chain, null), { disabled: busy }))
      .when(Boolean(parent), el => el.child(line(t, `Будет: ${describe(parent.planned) || "По доступности"} · ${from}`).min_w(0).when(narrow, el => el.w_full()))));
  }
  return box;
}

function hint(state) {
  if (state.notice) return shownNote(state.notice);
  if (state.tool === "inherit") return `Нажми на ячейку со своим назначением, чтобы вернуть наследование. "Детали" завершают выбор`;
  const tool = state.tools().find(x => x.id === state.tool);
  if (tool) return `${shortName(tool.provider, tool.model)} · Можно назначить сразу на несколько задач. Повторное нажатие или "Детали" завершают выбор`;
  return "Просмотр и детали. Выбери ячейку, чтобы уточнить назначение";
}

function palette(view, t, state) {
  const tool = state.tools().find(x => x.id === state.tool) ? state.tool : state.tool === "inherit" ? "inherit" : null;
  const chip = (id, name, provider, tip) => {
    const on = (id === "details" ? null : id) === tool;
    return h_flex().id(`team-tool-${id}`).h(30).px(9).gap(6).items_center().rounded(6).border_1()
      .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised)
      .when(!state.writing, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
      .when(Boolean(tip), el => el.tooltip(tip))
      .on_click((_e, cx) => { view.teamMenu = null; if (!state.writing) state.choose(id === "details" ? null : id, cx); })
      .when(Boolean(provider), el => el.child(dot(t, provider)))
      .child(div().text_size(13).child(name));
  };
  return h_flex().flex_wrap().gap(5)
    .children(state.tools().map(x => chip(x.id, shortName(x.provider, x.model), x.provider, x.model ? shownId(x.model) : providerName(x.provider))))
    .child(chip("inherit", "Наследовать"))
    .child(chip("details", "Детали"));
}

function gridCell(view, t, state, chain, key, narrow) {
  const c = state.cell(key);
  const target = c?.rule?.primary ?? null;
  const own = Boolean(c?.own);
  const unsure = !c || c.known === false;
  const [level, type = ""] = key.split(".");
  const where = !c ? "уточняется после проверки" : own ? "свое назначение"
    : `наследует: ${fromText(c)}${c.guess ? ", уточняется после проверки" : ""}`;
  return h_flex().id(`team-cell-${key}`).relative().flex_basis(0).flex_grow(1).min_w(0).h(narrow ? 42 : 48).px(narrow ? 3 : 8).gap(6)
    .items_center().justify_center().rounded(7).border_1()
    .border_color(editable(state.role) && state.key === key ? t.accent : own ? t.border : t.surface)
    .bg(own ? t.raised : t.surface).text_color(own ? t.foreground : t.muted)
    .when(own, el => el.font_semibold())
    .when(c?.guess, el => el.opacity(0.6))
    .when(!state.writing, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
    .tooltip(`${kinds[type]} · ${roles[level]} · ${describe(target) || "По доступности"}\n${where}`)
    .on_click((_e, cx) => { view.teamMenu = null; state.pick(cx, chain, key); })
    .when(Boolean(target) && !narrow, el => el.child(dot(t, target.provider)))
    .child(div().min_w(0).truncate().text_size(narrow ? 12 : 13).child(unsure && !c ? "..." : label(target)))
    .when(Object.hasOwn(state.changes, key), el => el.child(div().absolute().top(5).right(5).size(5).rounded(3).bg(t.accent)));
}

function grid(view, t, state, chain) {
  const narrow = (view.teamWidth ?? 700) < NARROW;
  const gap = narrow ? 3 : 5;
  const name = (text, grow) => div().flex_basis(0).flex_grow(grow).min_w(0).truncate().text_size(narrow ? 12 : 13).child(text);
  const box = v_flex().id("team-grid").gap(gap)
    .child(h_flex().gap(gap).child(name("", 1.04)).children(LEVELS.map(l => name(roles[l], 1).text_center().text_color(t.muted))));
  for (const type of ["", ...TYPES]) {
    const row = h_flex().gap(gap).items_center().when(!type, el => el.mb(6)).child(name(kinds[type], 1.04));
    for (const level of LEVELS) row.child(gridCell(view, t, state, chain, level + (type ? "." + type : ""), narrow));
    box.child(row);
  }
  return box;
}

function profileControl(view, t, state, slot, target, level, name, busy, right, change) {
  const fit = state.fitting(target.provider, target.model, level);
  const names = target.profiles || (target.profile ? [target.profile] : []);
  const all = [...fit, ...names.filter(n => !fit.includes(n))];
  const id = `team-detail-${slot}-profile`;
  const apply = (list, cx) => {
    const next = { ...target };
    delete next.profile;
    delete next.profiles;
    if (list.length === 1) next.profile = list[0]; else if (list.length > 1) next.profiles = list;
    const notes = [];
    if (next.effort && !state.efforts(next, level).includes(next.effort)) {
      notes.push(`Усилие ${next.effort} недоступно в выбранных профилях: берется из настроек`);
      delete next.effort;
    }
    state.notice = notes.join(". ");
    change(next, cx, notes);
  };
  if (!state.modern) {
    return select(view, t, id, name, target.profile || "", [["", "Авто"], ...all.map(n => [n, profileName(n)])],
      (v, cx) => apply(v ? [v] : [], cx), { disabled: busy, right });
  }
  return multi(view, t, id, name, names.length ? names.map(profileName).join(", ") : "Авто",
    [["", "Авто", !names.length], ...all.map(n => [n, profileName(n), names.includes(n)])], (v, cx) => {
      if (!v) return names.length ? apply([], cx) : undefined;
      if (!names.includes(v)) return apply(all.filter(n => n === v || names.includes(n)), cx);
      if (names.length > 1) return apply(names.filter(n => n !== v), cx);
      // An emptied list would mean any profile: that takes picking "Авто" itself.
      state.notice = `Нужен хотя бы один профиль. Чтобы снять ограничение, выбери "Авто"`;
    }, { disabled: busy, right });
}

function effortControl(view, t, state, chain, key, slot, target, level, name, busy, right) {
  const efforts = state.efforts(target, level);
  if (target.effort && !efforts.includes(target.effort)) efforts.push(target.effort);
  return select(view, t, `team-detail-${slot}-effort`, name, target.effort || "", [["", "Из настроек"], ...efforts.map(e => [e, e])],
    (v, cx) => {
      const next = { ...target };
      if (v) next.effort = v; else delete next.effort;
      state.setSlot(cx, chain, key, slot, next);
    }, { disabled: busy || !target.model, right });
}

function details(view, t, state, chain) {
  const box = section(t, "team-detail").gap(10);
  if (!editable(state.role)) return box.child(line(t, "Выбери ячейку, чтобы уточнить назначение"));
  const key = state.key;
  const [level, type = ""] = key.split(".");
  const c = state.cell(key);
  const rule = c?.rule;
  box.child(div().font_semibold().child(`${kinds[type]} · ${roles[level]} · ${rule ? label(rule.primary) : "..."}`));
  if (!c || c.known === false) {
    return box.child(line(t, c ? `Наследует: ${fromText(c)}. Назначение уточняется после проверки` : "Назначение уточняется после проверки"));
  }
  box.child(small(t, c.own ? "Свое назначение" : `Наследует: ${fromText(c)}. Правка создаст свое назначение`));
  const busy = state.writing;
  const narrow = (view.teamWidth ?? 700) < NARROW;
  const right = i => narrow ? i % 2 === 1 : i >= 2;
  const primary = rule.primary;
  const spareOf = rule.fallback ?? null;
  const profiles = (slot, target, title, align) => profileControl(view, t, state, slot, target, level, title, busy, align,
    (next, cx, notes) => state.setSlot(cx, chain, key, slot, next, notes));
  const tools = state.tools().filter(x => state.fitting(x.provider, x.model, level).length && !sameModel(x, primary));
  const value = spareOf ? toolId(spareOf) : "";
  const choices = tools.map(x => [x.id, shortName(x.provider, x.model), x.model, x.provider]);
  if (spareOf && !choices.some(([v]) => v === value)) choices.push([value, label(spareOf), spareOf.model, spareOf.provider]);
  const options = [["", "Спросить"], ...modelOptions(choices)];
  const spareSelect = select(view, t, "team-detail-fallback", "Если недоступен", value, options, (v, cx) => {
    if (!v) return state.setSlot(cx, chain, key, "fallback", null);
    const tool = tools.find(x => x.id === v);
    if (!tool) return;
    const notes = [];
    const next = state.retarget(spareOf, tool, level, notes);
    if (next) state.setSlot(cx, chain, key, "fallback", next, notes);
    else state.notice = notes.join(". ");
  }, { disabled: busy || !primary, right: true });
  if (primary) {
    box.child(fields(view, [profiles("primary", primary, "Профиль", right(0)),
      effortControl(view, t, state, chain, key, "primary", primary, level, "Усилие", busy, right(1)), spareSelect]));
  } else box.child(line(t, "Основной выбор по доступности: выбери модель в палитре"));
  if (spareOf) {
    box.child(fields(view, [profiles("fallback", spareOf, "Профиль запасного", false),
      effortControl(view, t, state, chain, key, "fallback", spareOf, level, "Усилие запасного", busy, true)]));
  }
  if (c.own) {
    const back = state.inherits(key);
    box.child(h_flex().gap(10).items_center().flex_wrap()
      .child(view.button(t, "team-detail-reset", type ? "Убрать исключение для типа" : "Вернуть наследование",
        cx => state.edit(cx, chain, { [key]: null }), { disabled: busy }))
      .when(Boolean(back), el => el.child(line(t, `Будет: ${describe(back.rule.primary) || "По доступности"} · ${fromText(back)}`).min_w(0))));
  }
  return box;
}

function poolSection(view, t, state, chain) {
  if (!state.modern) return null;
  const providers = PROVIDERS.filter(p => state.poolOf(p));
  if (!providers.length) return null;
  const open = Boolean(state.poolOpen);
  const busy = state.writing;
  const edited = providers.some(p => Object.hasOwn(state.changes, POOL + p));
  const note = providers.map(p => `${providerName(p)}: ${(strategies[state.poolOf(p).strategy] || "").toLowerCase()}`).join(" · ");
  const box = section(t, "team-pools").child(foldHead(t, "team-pools-head", open, "Порядок профилей",
    edited ? `${note} · с правками` : note, cx => { state.poolOpen = !open; view.teamMenu = null; cx.notify(); }));
  if (!open) return box;
  box.child(small(t, "Как брать профиль внутри провайдера при автоматическом выборе. Ручной выбор и закрепленный профиль порядок не меняют"));
  for (const p of providers) {
    const pool = state.poolOf(p);
    const from = pool.own ? "Свой" : originText(state, pool);
    const reset = pool.own || Object.hasOwn(state.changes, POOL + p);
    const parent = pool.parent;
    box.child(h_flex().gap(8).items_center().pt(6).flex_wrap()
      .child(dot(t, p))
      .child(div().font_semibold().child(providerName(p)))
      .child(small(t, from))
      .child(div().flex_1())
      .child(h_flex().w(170).child(select(view, t, `team-pool-${p}-strategy`, null, pool.strategy, Object.entries(strategies),
        (v, cx) => state.setPool(cx, chain, p, { strategy: v }), { disabled: busy, right: true })))
      .when(reset && pool.own, el => el.child(view.button(t, `team-pool-${p}-reset`, "Наследовать",
        cx => state.edit(cx, chain, { [POOL + p]: null }),
        { disabled: busy, tip: parent ? `Будет: ${(strategies[parent.strategy] || "").toLowerCase()} · ${originText(state, parent)}` : null }))));
    if (!pool.order.length) box.child(small(t, "Профилей этого провайдера проект не видит"));
    pool.order.forEach((name, i) => box.child(h_flex().id(`team-pool-${p}-${i}`).gap(8).items_center().pl(15)
      .child(div().flex_1().min_w(0).truncate().child(`${i + 1}. ${profileName(name)}`))
      .child(view.button(t, `team-pool-${p}-${i}-up`, "Выше", cx => state.movePool(cx, chain, p, i, -1), { disabled: busy || i === 0 }))
      .child(view.button(t, `team-pool-${p}-${i}-down`, "Ниже", cx => state.movePool(cx, chain, p, i, 1), { disabled: busy || i === pool.order.length - 1 }))));
  }
  return box;
}

function gridSection(view, t, state, chain, off) {
  const box = v_flex().id("team-matrix").gap(8)
    .child(line(t, "Выбери модель и нажми на нужные ячейки"))
    .child(palette(view, t, state))
    .child(div().id("team-hint").min_h(18).text_size(12).text_color(state.notice ? t.working : t.muted).child(hint(state)));
  if (off?.length) {
    box.child(small(t, `Выключены в проекте: ${off.map(profileName).join(", ")}. Включить можно в разделе "Доступ проекта" ниже`));
  }
  return box.child(grid(view, t, state, chain))
    .child(small(t, "Приглушенные ячейки наследуют выбор. Точка в углу отмечает правку"));
}

// The bottom of the editor: what changed, why it is not saved yet and the buttons; main.js keeps it in view under the scroll.
export function teamFooter(view, t, state, chain) {
  if (!state?.editing || !state.data || state.pending) return null;
  const button = (id, name, click, disabled, strong) => view.button(t, "team-" + id, name, click, { disabled, strong: strong && !disabled });
  const foot = v_flex().id("team-foot").gap(6).pt(10);
  if (state.scope === "common" || state.scope === "set") {
    const list = (state.inheritors || []).map(projectName).join(", ") || tr("no such projects");
    const who = state.dirty
      ? tr("Found projects that will receive at least one of the changed rows: {list}", { list })
      : state.ruleOf(state.exception)
        ? tr("Found projects for the exceptions list: {list}", { list })
        : tr("Found projects for the selected row: {list}", { list });
    foot.child(line(t, state.scope === "set" ? `${state.scopeName()}: общий для папок набора` : "Общие правила пользователя"))
      .child(line(t, who));
    if (state.areas?.supportsInheritance) foot.child(line(t, tr("Saving writes only this area. Projects with their own row or their own list of rules stay out of the list. Reset brings the parent's rule back.")));
  } else foot.child(line(t, `${projectName(state.project)} · ${shortPath(state.project)}`));
  foot.child(line(t, state.dirty ? "Изменено: " + changedNames(state) : "Нет изменений"));
  foot.children(saveStatus(t, state));
  const actions = h_flex().flex_wrap().gap(8).pt(4);
  if (state.conflict || state.outside) actions.child(button("refresh", "Обновить, сохранив черновик", cx => state.refresh(cx, chain), state.writing || state.loading, true));
  else if (state.error) actions.child(button("recheck", "Повторить проверку", cx => state.recheck(cx, chain), state.writing || state.loading, true));
  actions.child(button("undo", "Шаг назад", cx => state.undo(cx, chain), state.writing || !state.history.length));
  if (state.dirty || !state.data.restore) {
    const name = state.scope === "common" ? "Сохранить общие" : state.scope === "set" ? "Сохранить набор" : `Сохранить для ${projectName(state.project)}`;
    actions.child(button("cancel", "Отменить все", cx => state.discard(cx, chain), state.writing || !state.dirty))
      .child(button("save", state.writing ? "Сохраняю..." : state.queued ? "Сохраню после проверки" : state.failure ? "Повторить сохранение" : name,
        cx => state.save(cx, chain, "save"), !state.dirty || state.writing || Boolean(state.queued || state.conflict || state.error || state.drift()), true));
  } else {
    actions.child(button("restore", state.restoreAsked ? "Подтвердить восстановление" : "Восстановить предыдущие настройки",
      cx => { if (state.restoreAsked) state.save(cx, chain, "restore"); state.restoreAsked = !state.restoreAsked; cx.notify(); },
      state.writing || state.loading || Boolean(state.conflict || state.error || state.drift())));
  }
  return foot.child(actions).pb(4);
}

// options: footer - draw the bottom here (main.js draws it itself), access - the project's marks, off - profiles switched off in it.
export function teamSummary(view, t, state, chain, { footer = true, access = null, off = [] } = {}) {
  const box = v_flex().id("team").gap(12).on_size_change((size, cx) => {
    const w = size.width / zoom();
    if (Math.abs((view.teamWidth ?? 0) - w) > 1) { view.teamWidth = w; cx.notify(); }
  });
  const button = (id, name, click, disabled, strong) => view.button(t, "team-" + id, name, click, { disabled, strong: strong && !disabled });
  const go = (cx, fn) => { if (state.dirty) state.pending = fn; else fn(cx); cx.notify(); };
  const leave = cx => {
    view.scroll?.scroll_to_item(0);
    state.editing = false;
    state.leaveScope();
    state.scope = "project";
    state.setId = null;
    state.category = "";
    state.data = null;
    state.tool = null;
    state.notice = "";
    view.teamMenu = null;
    state.load(cx, chain, true);
  };
  box.child(h_flex().items_start().gap(8)
    .child(v_flex().flex_1().min_w(0).gap(3)
      .child(div().font_semibold().text_size(17).child(state.editing ? "Настройка команды" : "Команда"))
      .child(div().truncate().font_family("Menlo").text_size(12).text_color(t.muted).child(shortPath(state.project))))
    .child(state.editing
      ? button("open", "К сводке", cx => go(cx, leave), state.writing)
      : button("open", "Настроить", cx => { state.editing = true; state.folded = false; view.scroll?.scroll_to_item(0); cx.notify(); }, !state.data || state.writing)));
  if (state.error && !(state.editing && state.data)) box.child(div().text_color(t.blocked).child(hiding() ? "Ошибка чтения или записи настроек" : state.error));
  // At the top: the reread after a save shrinks the panel for a moment and it scrolls up.
  if (state.saved) box.child(div().text_color(t.done).child(savedText(state.saved)));
  if (!state.data) return box.child(line(t, state.loading ? "Проверяю назначения..." : "Назначения недоступны"));
  if (state.pending) {
    return box.child(v_flex().id("team-pending").gap(8).p(12).rounded(6).border_1().border_color(t.border).bg(t.surface)
      .child(div().child(`Есть изменения для ${projectName(state.project)}. ${state.scopeName()}`))
      .child(line(t, "Изменено: " + changedNames(state)))
      .children(saveStatus(t, state))
      .child(h_flex().flex_wrap().gap(6)
        .child(button("keep", "Остаться", cx => { state.pending = null; state.staying = true; cx.notify(); }, state.writing))
        .child(button("discard", "Отбросить и перейти", cx => { const next = state.pending; state.pending = null; state.drop(); next(cx); }, state.writing))
        .child(button("save-go", state.writing ? "Сохраняю..." : "Сохранить и перейти", cx => state.save(cx, chain, "save", state.pending), state.writing || state.loading || Boolean(state.conflict || state.error)))));
  }
  if (!state.editing) return summaryRows(box, view, t, state, chain);
  // The set tab only while the project is in a set, or while a set's draft is open.
  const tabs = Object.keys(scopes).filter(v => v !== "set" || state.set || state.scope === "set");
  box.child(h_flex().flex_wrap().gap(4).border_b_1().border_color(t.border).children(tabs.map(v => {
    const on = state.scope === v;
    const name = state.scopeName(v);
    return div().id(`team-scope-${v}`).px(10).py(7).border_b_2().border_color(on ? t.accent : t.background)
      .text_color(on ? t.accent : t.muted).when(on, el => el.font_semibold())
      .when(!on && !state.writing, el => el.cursor_pointer().hover(s => s.text_color(t.foreground)))
      .on_click((_e, cx) => {
        if (on || state.writing) return;
        go(cx, cx => {
          state.leaveScope();
          if (v === "set") state.enterSet(); else { state.scope = v; state.setId = null; }
          state.data = null; state.tool = null; state.notice = ""; view.teamMenu = null; state.load(cx, chain, true);
        });
      })
      .child(name);
  })));
  if (state.scope === "project") box.child(projectMode(view, t, state, chain));
  if (state.scope === "common") box.child(small(t, tr("These rules apply across projects. To change just this project, choose This project.")));
  if (state.data.models_version) box.child(modelSection(view, t, state, chain));
  if (state.inheriting) summaryRows(box, view, t, state, chain);
  else ruleEditor(box, view, t, state, chain, off);
  if (access) {
    box.child(section(t, "team-access").child(div().font_semibold().child("Доступ проекта"))
      .child(small(t, "Отметки пишутся сразу, отдельно от черновика команды"))
      .child(access()));
  }
  const foot = footer ? teamFooter(view, t, state, chain) : null;
  return foot ? box.child(foot.pb(12)) : box.pb(12);
}

function summaryRows(box, view, t, state, chain) {
  const table = v_flex();
  if ((view.teamWidth ?? 700) >= NARROW) table.child(tableHead(t));
  for (const key of Object.keys(roles)) {
    const current = key === state.role;
    // With a work type open the row shows that type's own result, as the forecast does.
    const typed = current && state.category && editable(key) ? state.row(state.key) : null;
    const row = typed || state.row(key);
    if (!row) continue;
    table.child(tableRow(view, t, key, row, {
      type: typed ? categories[state.category] : "",
      current,
      disabled: state.writing,
      onClick: cx => {
        view.teamMenu = null;
        state.exception = null;
        state.role = key;
        state.category = "";
        state.load(cx, chain);
        cx.notify();
      },
    }));
  }
  if (state.queues) box.child(small(t, `Стратегия: ${strategyName(state.strategy())} · Особых правил: ${state.rules().length}`));
  return box.child(table).child(state.queues ? queueForecast(view, t, state, chain) : forecast(view, t, state, chain));
}

function ruleEditor(box, view, t, state, chain, off) {
  if (state.queues) box.child(queueSection(view, t, state, chain, off)).child(rulesSection(view, t, state, chain));
  else box.child(gridSection(view, t, state, chain, off)).child(details(view, t, state, chain));
  // With queues the reviewer is one of them; the coordinator keeps one model and a spare.
  const table = v_flex().child(div().font_semibold().pb(4).child(state.queues ? "Координатор" : "Координатор и ревью"));
  if ((view.teamWidth ?? 700) >= NARROW) table.child(tableHead(t));
  for (const key of state.queues ? ["coordinator"] : ["coordinator", "reviewer"]) {
    const row = state.row(key);
    if (!row) continue;
    const open = key === state.role && !state.folded;
    table.child(tableRow(view, t, key, row, {
      type: "", current: open, chevron: open, disabled: state.writing,
      onClick: cx => {
        view.teamMenu = null;
        if (key === state.role) state.folded = !state.folded;
        else { state.role = key; state.category = ""; state.folded = false; state.load(cx, chain); }
        cx.notify();
      },
    }));
    if (open) table.child(rowCard(view, t, state, chain, key));
  }
  box.child(table).child(state.queues ? queueForecast(view, t, state, chain) : forecast(view, t, state, chain));
  const pools = poolSection(view, t, state, chain);
  if (pools) box.child(pools);
  const compact = compactSection(view, t, state, chain);
  if (compact) box.child(compact);
}

function projectMode(view, t, state, chain) {
  const box = v_flex().gap(6).min_w(0);
  const on = state.inheriting;
  const problem = state.resetProblem;
  const choice = (id, label, active, select, blocked) => view.button(t, id, label, cx => {
    view.teamMenu = null;
    select(cx);
  }, { strong: active, disabled: active || state.modeBusy || blocked });
  box.child(h_flex().gap(6).flex_wrap()
    .child(choice("team-inherit-all", tr("Inherit all"), on, cx => state.useInherited(cx, chain),
      problem || state.conflict || state.outside || state.error))
    .child(choice("team-custom", tr("Custom settings"), !on, cx => state.useCustom(cx, chain))));
  const area = state.data.version?.area;
  const bindings = area?.bindings ?? (state.areas?.root ? [state.areas] : []);
  const path = [projectName(state.project)];
  const sets = new Set();
  for (const binding of bindings) {
    if (binding.set && sets.has(binding.set)) continue;
    if (binding.set) sets.add(binding.set);
    const root = binding.path ?? binding.root;
    if (root && root !== state.project) path.unshift(projectName(root));
  }
  if (state.areas?.active) path.unshift(tr("Common rules"));
  const names = [...sets].reverse().map(id => state.setName(id));
  const trail = path.join(" / ");
  box.child(small(t, trail).truncate().tooltip([trail, ...names].join("\n")));
  const note = on
    ? state.dirty ? tr("Save to remove all project rules. Cancel all keeps your saved rules.")
      : tr("No project rules. Changes to inherited rules apply here automatically.")
    : state.localKeys.length ? tr("Only the rules you change here override inherited rules.")
      : tr("Choose a rule to override. Until then, all rules are inherited.");
  box.child(small(t, note));
  if (problem) box.child(small(t, problem).text_color(t.working));
  return box;
}
