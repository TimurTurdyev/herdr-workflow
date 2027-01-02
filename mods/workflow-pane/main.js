// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Modified from Herdr Power Tools 2905dda (packages/hide-names).
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "workflow-pane" }, "program_background": true } } }
// Shows the program's icon (the app's program table), the agent's name or the terminal's title,
// the folder and its branch, the zoomed chip and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.
//
// Modified from Herdr's `sheet-pane` mod (version 0.1.19, Apache-2.0): see NOTICE at the repository
// root. Changes, each marked "names:": while shared `names.hidden` is on, the folder and the branch
// are made-up ones, and a terminal's name is its program's (or a made-up one for a pane someone
// named), never the terminal's own title. A mod pane's name stays: it is the file shown, which is
// content. The icons are this mod's own copies of Herdr's `pane` ones. With the prop
// `terminalHistory: true` (the Power Tools layout), plain mouse Back/Forward over a terminal runs
// the Back and Forward commands.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, layout, shared, spaces, settings, checking, openOverlay } from "herdr";
// names: a made-up folder, branch and name while shared `names.hidden` is on.
import * as alias from "./alias.js";
import { PaneReading, paneTarget, visible } from "./context.js";
import { contextLabel, quotaText, reading } from "./reading.js";

// names: where the layout puts the header, for the side-button target below. Match the first
// visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function askPane(id) {
  const p = panes().find((item) => item.pane === id);
  if (!p?.program?.agent) {
    run("pane.close", { pane: id });
    return;
  }
  const raw = p.program?.name || "agent";
  const name = shared("names.hidden") === true ? alias.label(raw, p.program?.name) : raw;
  openOverlay({
    mod: "workflow-close", kind: "dialog", width: 380, height: 160,
    props: { what: "pane", id, name },
  });
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

// names: the Power Tools layout opts its terminal frames into workspace history.
function terminalHistoryTarget(bottom) {
  function press(e, cx) {
    const m = e.modifiers;
    if (m.alt || m.control || m.shift || m.platform || m.function) return;
    cx.stop_propagation();
    run(`workflow-navigation.${e.button}`);
  }

  // The header spans its pane's width. Herdr clips this transparent hitbox to
  // the frame, even after a split or resize. It only listens for side presses.
  const target = div().absolute().left_0().right_0().h(65536);
  return (bottom ? target.bottom_0() : target.top_0())
    .on_mouse_down("back", press)
    .on_mouse_down("forward", press);
}

export default class Pane extends View {
  init(_props, cx) {
    this.hovered = false;
    this.width = 0;
    this.reader = new PaneReading();
    if (!checking()) cx.timer.every(3000, cx => {
      if (!this.reader.target) return;
      const all = panes();
      const p = all.find(p => p.pane === props()?.pane);
      const header = paneFrame(layout())?.header;
      if (!p || !visible(p) || header?.content?.mod !== "workflow-pane") return;
      if (header.reveal === "hover" && !this.hovered) return;
      const agents = all.filter(other => other.tab === p.tab && (other.program?.agent || other === p));
      // Spread polling across ticks in tabs with many splits.
      const groups = Math.ceil(agents.length / 4);
      if (Math.floor(agents.indexOf(p) / 4) === Math.floor(Date.now() / 3000) % groups)
        this.reader.poll(cx, this.wide(p));
    });
  }

  available(p) {
    return this.width - (this.hovered ? 100 : 0) - (p.zoomed ? 85 : 0) - (p.status === "blocked" ? 65 : 0);
  }

  wide(p) {
    return this.available(p) >= 460;
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (command === "pane.close") askPane(args.pane);
        else run(command, args);
      })
      .child(svg(`mods/workflow-pane/${icon}.svg`).size(14));
  }

  render(cx) {
    const pane = props()?.pane;
    // names: the opt-in for the side-button target.
    const terminalHistory = props()?.terminalHistory === true;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    const target = p && paneTarget(p, props());
    if (this.reader.select(target) && target && visible(p)) this.reader.poll(cx, false);
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const real = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    // names: never the terminal's own title while hidden; a mod pane's name stays.
    const hidden = shared("names.hidden") === true;
    const name = !hidden || !p.terminal ? real : p.name ? alias.label(p.name, p.program?.name) : p.program?.name || "terminal";
    const where = hidden ? alias.path(p.cwd, home(), spaces().find((s) => s.tabs?.some((c) => c.id === p.tab))?.name) : folder(p.cwd);
    const rawBranch = target && target.address !== p.terminal ? target.term.branch : p.branch;
    const branch = hidden ? alias.branch(rawBranch) : rawBranch;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    const program = target?.term.program ?? p.program;
    const pic = icon(program, 14, p.focused ? t.foreground : t.dim);
    const st = target?.term.status ?? p.status;
    const sample = this.reader.sample ?? {};
    const data = target && reading(target.kind, sample, Date.now());
    const available = this.available(p);
    const wide = this.wide(p);
    const room = available >= 310;
    const tiny = available < 175;
    const account = sample.profile;
    const safeAccount = typeof account === "string" && target &&
      new RegExp("^" + target.kind + "(?:-[a-zA-Z0-9_-]{1,32})?$").test(account) ? account : null;
    const profile = hidden ? target?.kind : safeAccount || target?.kind + " ?";
    const model = hidden || /[\/\\~]/.test(sample.model || "") ? null : sample.model;
    const termFolder = target && target.address !== p.terminal ? target.term.cwd : p.cwd;
    const project = (termFolder || "").replace(/\/+$/, "").split("/").pop() || "";
    const projectName = hidden ? alias.project(project) : project;
    const location = [projectName, branch].filter(Boolean).join(" · ");
    const parts = target?.address.split("/") || [];
    const remote = parts.length > 1 ? parts[0] : "";
    const short = parts.at(-1);
    const address = remote && !tiny ? (hidden ? alias.machine(remote) : remote) + "/" + short : short;
    const tip = data && [address, profile, model, !hidden && sample.sid, p.name && name, location, ...data.details].filter(Boolean).join("\n");
    const ink = pct => pct >= 100 ? base.ansi1 : pct >= 90 ? base.ansi3 : t.foreground;
    const palette = { claude: "#15803d", codex: base.ansi4, grok: base.ansi6 };
    const chip = hidden || !safeAccount ? base.solid : palette[safeAccount] || program.tile || base.solid;
    const txt = (value, color) => div().flex_none().text_color(color).child(value);
    const info = [p.name && name, model, location].filter(Boolean).join(" · ");
    const zoomLabel = p.zoomed && (!target || room) ? `Zoomed · ${all.filter(o => o.tab === p.tab).length} panes` : "";
    const context = data && contextLabel(data, { width: this.width, available, tiny, room, wide, icon: Boolean(pic),
      profile, address, zoomed: p.zoomed ? zoomLabel : null, status: st, hovered: this.hovered });
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(target ? 6 : 14)
      .gap(target ? (tiny ? 3 : 6) : 8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_size_change(({ width }, cx) => {
        const measured = Math.round(width / (settings()?.zoom || 1));
        if (measured !== this.width) { this.width = measured; cx.notify(); }
      })
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      // names: mod panes keep their own side-button handlers.
      .when(Boolean(p.terminal) && terminalHistory, el => el.relative().child(terminalHistoryTarget(bottom)))
      .when(Boolean(pic) && (!target || !tiny), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .when(!target, el => el.child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name)))
      .when(target && room, el => el.child(div().flex_none().truncate().max_w(110).px(5).rounded(4).bg(chip)
        .text_color(programInk(base, chip).foreground).text_size(11).font_semibold().child(profile)))
      .when(target, el => el.child(txt(address, t.foreground).font_semibold().tooltip(tip)))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/workflow-pane/unzoom.svg").size(12))
        .when(Boolean(zoomLabel), row => row.child(zoomLabel))))
      // names: `where` and `branch` are made up while hidden.
      .child(div().flex_1().min_w(0).truncate().text_color(target ? t.muted : t.dim)
        .child(target ? (room ? info : "") : branch ? `${where} · ${branch}` : where))
      .when(target, el => el.child(txt(context, ink(data.pressure))
        .font_medium().tooltip(tip)))
      .when(target && wide, el => {
        for (const q of data.quotas) el.child(txt(quotaText(q, available >= 800),
          q.pct >= 90 ? ink(q.pct) : t.muted).text_size(11).tooltip(tip));
        return el;
      })
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
