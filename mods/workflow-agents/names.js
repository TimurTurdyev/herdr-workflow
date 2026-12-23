// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Agents as the sidebar shows them (workflow-sidebar/agents.js): the same name, status mark and icon,
// so a row here is found there at a glance. A mod imports only from its own folder, so the naming
// rules are copied: keep them in step with labelsFor() there.
import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, spaces, shared } from "herdr";
import * as alias from "./alias.js";

export const hiding = () => shared("names.hidden") === true;

const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[\u270B\u23F3]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap((s) => s.tabs).map((tab) => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

// terminal -> where Herdr shows it: { terminal, text, space, tab, pane, program, status }; no entry - Herdr shows it nowhere.
// The sidebar's rows(): labels over its top-level agents only, helpers named as its tree names them.
export function places() {
  const live = agents();
  const all = terminals();
  const hidden = hiding();
  const tabs = new Map(spaces().flatMap((s) => s.tabs.map((tab) => [tab.id, { ...tab, space: s.name }])));
  const paneOf = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const listed = new Map(live.map((a) => [a.address, a.status]));
  const families = new Map();
  for (const k of all) {
    if (!k.parent || k.state !== "live") continue;
    if (!families.has(k.parent)) families.set(k.parent, []);
    families.get(k.parent).push(k);
  }
  const tree = (parent) => (families.get(parent) ?? []).flatMap((k) => [k, ...tree(k.address)]);
  const nested = new Map(live.flatMap((a) => tree(a.address).map((k) => [k.address, a])));
  const top = live.filter((a) => a.pinned || !nested.has(a.address));
  const labels = labelsFor(top);
  const out = new Map();
  const put = (address, text, program, status, own = {}) => {
    const pane = paneOf.get(address);
    const tab = tabs.get(pane?.tab ?? own.tab);
    const space = tab?.space ?? own.space_name;
    out.set(address, { terminal: address, text, space: hidden ? alias.project(space) : space, tab: tab?.index ?? null,
      pane: pane?.pane ?? own.pane ?? null, program, status: status ?? null });
  };
  for (const a of top) {
    const plain = a.program?.name, drawn = (x) => hidden && x ? alias.label(x, plain) : x;
    const { label, detail } = labels.get(a.address);
    put(a.address, drawn(detail) ?? (/^\d+$/.test(label) ? plain || drawn(label) : drawn(label)), a.program, a.status, a);
  }
  for (const k of all) {
    if (out.has(k.address) || !nested.has(k.address)) continue;
    const plain = k.program?.name;
    const text = hidden ? (k.name ? alias.label(k.name, plain) : k.template || plain || "terminal") : k.name || k.template || plain || k.address;
    const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
    put(k.address, text, k.program, status, { space_name: nested.get(k.address).space_name });
  }
  // Panes the sidebar does not list (a shell, a program with no status): found by their tab, so named after it.
  const byAddress = new Map(all.map((k) => [k.address, k]));
  for (const p of paneOf.values()) {
    const tab = tabs.get(p.tab);
    if (out.has(p.terminal) || !tab) continue;
    const k = byAddress.get(p.terminal);
    const plain = p.program?.name ?? k?.program?.name;
    const own = k?.name || (tab.named ? tab.name : null);
    put(p.terminal, own ? (hidden ? alias.label(own, plain) : own) : plain || "terminal", p.program ?? k?.program, p.status ?? k?.status);
  }
  return out;
}

export function appIcon(t, program, size) {
  if (!program?.icon) return null;
  return program.tint ? svg(program.icon).size(size).flex_none().text_color(t.foreground) : image(program.icon).size(size).flex_none();
}

export const STATUS = { working: "работает", blocked: "ждет ответа", done: "закончил", idle: "ждет задачу", error: "ошибка" };

export function statusMark(t, status) {
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "blocked") return slot.child(div().text_size(12).font_semibold().text_color(t.blocked).child("!"));
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "done") return slot.child(dot.bg(t.done));
  if (status === "error") return slot.child(dot.bg(t.blocked));
  return slot.child(dot.border(1.5).border_color(status === "idle" ? t.idle ?? t.dim : t.dim));
}
