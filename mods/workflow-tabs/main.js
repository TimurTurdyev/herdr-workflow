// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, terminals, focused, checking, run, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { followTabs, gitTab, gitClick, editorClick } from "./follow.js";
import { editorPlace } from "./editor-tab.js";
import { readSync } from "./sync.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
import { language, settle } from "./i18n.js";
import * as alias from "./alias.js";
import { chainRoles, shortAddress, namesRole } from "./roles.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead, task) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  if (task) return tab.named ? tab.name : lead.name || task;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Hidden names (workflow-privacy): a terminal tab's name is made up, a mod's tab (Editor, Diff, Git, a viewer) keeps its own.
function shownLabel(tab, lead, hidden, titles) {
  const task = titles.get(lead?.terminal);
  const name = label(tab, lead, task);
  if (hidden && task && lead?.program?.agent) return alias.title(name);
  return hidden && !lead?.mod ? alias.label(name, lead?.program?.name) : name;
}

function agents() {
  const terms = terminals();
  const titles = new Map(terms.filter(t => t?.labels?.["chain.title"] && !t.labels["chain.taken"])
    .map(t => [t.address, t.labels["chain.title"]]));
  return { roles: chainRoles(terms), titles };
}

const shortRole = { coordinator: "coord", executor: "exec", reviewer: "review" };

function agentPanes(tabId) {
  return panes().filter((p) => p.tab === tabId && p.program?.agent);
}

function agentName(p) {
  const raw = p.program?.name || "agent";
  return shared("names.hidden") === true ? alias.label(raw, p.program?.name) : raw;
}

function agentListName(list) {
  const names = list.map(agentName);
  const clash = names.some((n, i) => names.indexOf(n) !== i);
  if (!clash) return names.join(", ");
  return list.map((p) => {
    const id = String(p.terminal || "").split("/").pop();
    const name = agentName(p);
    return id ? `${name} ${id}` : name;
  }).join(", ");
}

// No agent: close at once, and Herdr still asks when the tab is the space's last one.
// An agent: one dialog, which then closes with confirmed so that question does not open too.
function askCloseTab(id) {
  const list = agentPanes(id);
  if (!list.length) {
    run("tab.close", { id });
    return;
  }
  const space = spaces().find((s) => s.tabs?.some((t) => t.id === id));
  const last = (space?.tabs?.length ?? 0) === 1;
  openOverlay({
    mod: "workflow-close", kind: "dialog", width: 380, height: last ? 188 : 160,
    props: { what: "tab", id, name: agentListName(list), last },
  });
}

function askClosePane(id) {
  const p = panes().find((item) => item.pane === id);
  if (!p?.program?.agent) {
    run("pane.close", { pane: id });
    return;
  }
  openOverlay({
    mod: "workflow-close", kind: "dialog", width: 380, height: 160,
    props: { what: "pane", id, name: agentName(p) },
  });
}

function identity(id, lead, name, roles, hidden, t, squeeze = false) {
  const at = lead?.program?.agent && lead.terminal;
  if (!at) return {};
  const machine = at.slice(0, Math.max(0, at.lastIndexOf("/")));
  const host = hidden && machine ? alias.machine(machine) : machine;
  const address = host ? host + "/" + shortAddress(at) : at;
  const badge = div().id(id).flex_none().px(4).rounded(4).text_size(12).font_semibold()
    .bg(t.solid).text_color(t.solid_foreground).tooltip(address)
    .child(squeeze && host ? shortAddress(at) : address);
  const r = roles.get(at);
  if (!r || squeeze || (!r.handedTo && namesRole(name, r.role))) return { badge };
  const tail = div().flex_none().text_size(11.5).font_normal()
    .child(r.handedTo ? '-> ' + shortAddress(r.handedTo) : shortRole[r.role])
    .when(Boolean(r.handedTo), el => el.tooltip('Handed off: ' + shortAddress(r.handedTo)));
  return { badge, tail };
}

// Hidden names: the remote's name stays, its branch is made up.
function shownUpstream(up) {
  const i = up.indexOf("/");
  return i > 0 ? up.slice(0, i + 1) + alias.branch(up.slice(i + 1)) : alias.branch(up);
}

// Where the Git panel of workflow-git looks: its location(), copied (a mod can't import another). The Git tab opens
// on it, and the branch distance is shown only for it: a panel that is hidden or not started yet leaves an old one in shared.
function gitPlace() {
  const space = spaces().find((s) => s.active), f = focused();
  const place = f?.tab ? editorPlace(f.tab) ?? (shared("workflowGit.tabs") ?? {})[f.tab]?.place : null;
  if (place) return { cwd: place.cwd, on: place.on ?? null };
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const gitWhere = () => JSON.stringify(gitPlace());

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class Tabs extends View {
  init(_props, cx) {
    // Opened as the popup listing tabs scrolled out of view.
    if (props()?.hidden) {
      this.menu = { ids: props().hidden, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    // A tab of workflow-git that closed hands its space back to the tab it was opened from.
    cx.timer.every(150, () => followTabs());
    cx.timer.every(1000, (cx) => this.readSync(cx));
    // keys.json: toggle-editor, toggle-git, close-tab and close-pane. This copy is always shown,
    // so the key can look for an agent and close at once when there is none.
    if (!checking()) cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand(), space = spaces().find((s) => s.active);
        if (command === "toggle-editor" && space) editorClick(space.id, gitPlace());
        if (command === "toggle-git" && space) gitClick(space.id, gitPlace());
        if (command === "close-tab") {
          const tab = focused()?.tab;
          if (tab) askCloseTab(tab);
          else run("tab.close");
        }
        if (command === "close-pane") {
          const { pane, tab } = focused() ?? {};
          if (pane) askClosePane(pane);
          // Without a pane, Herdr targets the pane under the window.
          else if (tab && !agentPanes(tab).length) run("pane.close");
        }
      }
    });
    if (!checking()) settle(cx);
    this.pressed = null;
    this.offset = 0;
    this.view = 0;
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };
  }

  // The scroll position only settles after layout: look once things have moved.
  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, cx => {
      this.measuring = null;
      // Size observers schedule a fresh measurement when the strip gets space.
      const next = this.hidden(), key = e => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) { this.edges = next; cx.notify(); }
    });
  }

  // Tabs at least partly out of view on each side, nearest first.
  hidden() {
    const off = this.offset || 0, view = this.view || 0;
    const left = [], right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  // The Git button's numbers until the Git panel runs: on a move to another place at once, else every 10 s as the
  // panel polls, not while the window is in the background. Once the panel has shown, its copy runs for as long as
  // this one (both belong to the layout) and publishes them.
  readSync(cx) {
    if (this.panelSeen || this.syncing || window()?.active === false) return;
    const place = gitPlace(), where = JSON.stringify(place), own = this.ownSync;
    if (own?.where === where && Date.now() - own.at < 10000) return;
    const published = shared("workflowGit.sync"), pick = published?.where === where ? published.root : null;
    this.syncing = true;
    cx.spawn(async (cx) => {
      let sync = null;
      try { sync = await readSync(place, pick); } catch {}
      const was = this.ownSync;
      this.syncing = false;
      this.ownSync = { where, at: Date.now(), sync };
      if (was?.where !== where || JSON.stringify(was?.sync ?? null) !== JSON.stringify(sync)) cx.notify();
    });
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // The strip is clipped, not a scroll area, so a wheel or a trackpad swipe cannot move it.
  // The offset changes only to bring the selected tab on screen, by the smallest step.
  // A tab wider than the strip stays on the nearer edge: the other cannot fit, and chasing it jumps every render.
  place(active) {
    const shown = this.shown;
    if (!shown.length || active < 0) { this.offset = 0; return; }
    const view = this.view || 0;
    if (view <= 0) return;
    let x = 0, start = 0, end = 0;
    for (let i = 0; i < shown.length; i++) {
      const w = this.widths.get(shown[i].id);
      if (w === undefined) return;
      if (i === active) { start = x; end = x + w; }
      x += w;
    }
    let off = this.offset || 0;
    const endOff = Math.max(0, end - view);
    if (end - start > view + 1) off = Math.abs(off - start) <= Math.abs(off - endOff) ? start : endOff;
    else if (start < off - 1) off = start;
    else if (end > off + view + 1) off = endOff;
    const max = Math.max(0, x - view);
    this.offset = Math.max(0, Math.min(off, max));
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find(s => s.active)?.tabs ?? []).filter(tab => this.menu.ids.includes(tab.id));
    const hidden = shared("names.hidden") === true;
    const pick = tab => { close(); run("tab.select", { id: tab.id }); };
    const { roles, titles } = agents();
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        }
        else if (e.key === "enter") { if (tabs[this.menu.at]) pick(tabs[this.menu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
        const program = lead?.program;
        const name = shownLabel(tab, lead, hidden, titles);
        const { badge, tail } = identity(`hidden-who-${tab.id}`, lead, name, roles, hidden, t);
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))))
          .when(Boolean(badge), el => el.child(badge))
          .child(div().flex_1().min_w(0).truncate().when(Boolean(roles.get(lead?.terminal)?.handedTo), el => el.text_color(t.muted)).child(name))
          .when(Boolean(tail), el => el.child(tail))
          .when(tab.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(tab.status === "blocked" || tab.status === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes(), hidden = shared("names.hidden") === true;
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    const enabled = shared("workspace.panels") ?? ["files", "changes", "search"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28 - (hidden ? 32 : 0);
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    if (shownPanel(panel, body) === "changes") this.panelSeen = true;
    // The focused repo's branch distance for the Git button: the Git panel publishes it once it runs, until then it is read here.
    const where = gitWhere(), published = shared("workflowGit.sync");
    const sync = this.panelSeen ? (published?.where === where ? published : null) : (this.ownSync?.where === where ? this.ownSync.sync : null);
    if (!this.panelSeen && this.ownSync?.where !== where) this.readSync(cx);
    const syncText = sync ? [sync.behind > 0 ? `\u2193${sync.behind}` : "", sync.ahead > 0 ? `\u2191${sync.ahead}` : ""].filter(Boolean).join(" ") : "";
    // Keep room for the active tab before giving any of it to the buttons: the labels go first, then Files and Changes, the Git button last.
    // Search only where the layout has its block: the list of panels is shared by all layouts.
    const panels = ["files", "changes", "search"].filter(p => enabled.includes(p) && (p !== "search" || findNode(body, p)));
    const usage = findNode(body, "usage")?.content?.mod === "workflow-usage";
    if (usage) panels.push("usage");
    const ru = language() === "ru";
    const labelWidths = (usage ? 84 : 0) + (ru ? 42 : 0) + (panels.includes("files") ? 64 : 0) + (panels.includes("changes") ? 86 : 0) + (panels.includes("search") ? 74 : 0) + 58 + (syncText ? 6 + syncText.length * 7 : 0);
    const panelLabels = tabRoom >= 110 + labelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + (panels.length + 1) * 32;
    const gitIcon = panelIcons || tabRoom >= 110 + 32;
    const tabWidth = tabRoom - (panelLabels ? labelWidths : panelIcons ? (panels.length + 1) * 32 : gitIcon ? 32 : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const { roles, titles } = agents();
    const foot = side => svg(`mods/workflow-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = shownLabel(c, lead, hidden, titles);
      const programSheet = c.active && sheetColor;
      const handed = Boolean(roles.get(lead?.terminal)?.handedTo);
      const ink = c.active && !handed ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && (narrowTab || (program?.agent && tabWidth < 220));
      const { badge, tail } = identity(`tab-who-${c.id}`, lead, name, roles, hidden, t, squeeze);
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .when(Boolean(badge), el => el.child(badge))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(Boolean(tail), el => el.child(tail))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); askCloseTab(c.id); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          const before = this.offset;
          this.place(active);
          if (this.offset !== before) cx.notify();
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map(tab => tab.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
      this.offset = 0;
    } else this.place(active);
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter(id => ids.has(id)), hiddenRight = this.edges.right.filter(id => ids.has(id));
    // How many tabs are off that side; a click lists them.
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", el => el.mr(4)).when(side === "right", el => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "workflow-tabs", kind: "popup", width: 220,
          height: Math.min(310, hidden.length * 31 + 10), props: { hidden } }))
        .child(side === "left" ? `\u2039 ${hidden.length}` : `${hidden.length} \u203a`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = side => div().absolute().top(0).h_full().w(36).when(side === "left", el => el.left(0)).when(side === "right", el => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    this.syncPanel(space, panel, body, panels, cx);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(label).when(!panelLabels, el => el.tooltip(label))
        .text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(icon).size(14)).when(panelLabels, el => el.child(label));
    };
    // The Git tab of this space, lit while it is the shown tab; a click there goes back to the tab shown before it.
    const gitId = space ? gitTab(space.id) : null, gitOn = Boolean(gitId) && gitId === selected;
    const gitButton = h_flex().id("git-tab-button").h(28).px(9).gap(6).flex_none().items_center().rounded(7)
      .accessibility_label("Git").tooltip(gitOn ? "Back to the tab before the Git tab"
        : `The Git tab: commit, push, branches, log${sync ? `\n${hidden ? alias.branch(sync.branch) : sync.branch}${sync.upstream ? ` -> ${hidden ? shownUpstream(sync.upstream) : sync.upstream}` : ", no upstream"}` : ""}`)
      .text_size(12.5).when(gitOn, el => el.bg(t.selected)).text_color(gitOn ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
      .on_click(() => { if (space) gitClick(space.id, gitPlace()); })
      .child(svg("mods/workspace-chrome/git-branch.svg").size(14)).when(panelLabels, el => el.child("Git"))
      .when(panelLabels && Boolean(syncText), b => b.child(div().text_size(11).text_color(t.accent).child(syncText)));
    const namesMark = h_flex().id("names-hidden").h(28).px(9).flex_none().items_center().rounded(7).text_color(t.accent)
      .accessibility_label("Names are hidden").tooltip("Names are hidden for a screen share. Click to show them (Cmd+Shift+H)")
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("workflow-privacy.toggle"))
      .child(svg("mods/workflow-tabs/eye-off.svg").size(14));
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      // A wheel or a swipe over the bar neither switches a tab nor drags the strip.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(hiddenLeft.length > 0, el => el.child(more("left", hiddenLeft)))
      .child(div().id("tab-clip").relative().flex_initial().min_w(0).h_full().overflow_x_hidden()
        .on_size_change(({ width }, cx) => {
          const view = width / settings().zoom;
          if (view !== this.view) {
            this.view = view;
            const before = this.offset;
            this.place(active);
            if (this.offset !== before) cx.notify();
          }
          this.measure(cx);
        })
        .child(h_flex().id("tab-scroll").relative().left(-(this.offset || 0)).h_full().items_end()
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, el => el.child(fade("left")))
        .when(hiddenRight.length > 0, el => el.child(fade("right"))))
      .when(hiddenRight.length > 0, el => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "workflow-new", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(hidden, el => el.child(namesMark))
        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", ru ? "Файлы" : "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", ru ? "Изменения" : "Changes", "mods/changes/changes.svg")))
        .when(panelIcons && panels.includes("search"), el => el.child(panelButton("search", ru ? "Поиск" : "Search", "mods/workspace-chrome/search.svg")))
        .when(panelIcons && usage, el => el.child(panelButton("usage", ru ? "Расход" : "Usage", "mods/workflow-usage/meter.svg")))
        .when(gitIcon, el => el.child(gitButton))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
