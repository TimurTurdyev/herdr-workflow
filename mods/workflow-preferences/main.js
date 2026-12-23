// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Workflow's own settings: language and file opening here, the way to the agent panels and to Herdr's settings.
// Settings that live elsewhere are linked, not repeated.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, openOverlay, props, readTextFile, run, settings, theme, updates, window } from "herdr";
import { chosen, language, setLanguage, settle, tr } from "./i18n.js";
import { Opening } from "./opening.js";

const SECTIONS = {
  general: { title: () => tr("General"), icon: "mods/workflow-preferences/sliders.svg" },
  opening: { title: () => tr("File opening"), nav: () => tr("Files"), icon: "mods/workspace-chrome/file-text.svg" },
  agents: { title: () => tr("Agents"), icon: "mods/workspace-chrome/terminal.svg" },
  herdr: { title: () => "Herdr", image: "frame/welcome/herdr.png" },
};

const PANELS = [
  { mod: "workflow-agents", icon: "mods/workspace-chrome/layers.svg", title: () => tr("Accounts and team"),
    detail: () => tr("Which agent accounts a project may use, their limits, who takes which role.") },
  { mod: "workflow-agents", key: "areas", icon: "mods/workspace-chrome/folder.svg", title: () => tr("Team areas"),
    detail: () => tr("Which folders share a set of team rules, and where the common rules apply.") },
  { mod: "workflow-telegram", icon: "mods/workflow-preferences/telegram.svg", title: () => "Telegram",
    detail: () => language() === "ru" ? "Сохраненная переписка проекта и загрузка новых сообщений." : "The project's saved messages, and getting new ones." },
  { mod: "workflow-telegram-menu", icon: "mods/workspace-chrome/archive.svg",
    title: () => language() === "ru" ? "Управление Telegram" : "Manage Telegram",
    detail: () => tr("Connect chats and update this project's local archives.") },
  { mod: "workflow-usage", icon: "mods/workspace-chrome/clock.svg", title: () => tr("Usage"),
    detail: () => tr("Tokens, cost and pace by agent and project.") },
];

// Herdr's own sections (app.settings), as its Settings lists them.
const HERDR = [
  { id: "look", icon: "palette", title: () => tr("Look") },
  { id: "keyboard", icon: "keyboard", title: () => tr("Keyboard"), mac: true },
  { id: "machines", icon: "server", title: () => tr("Machines") },
  { id: "alerts", icon: "bell", title: () => tr("Alerts") },
  { id: "updates", icon: "refresh", title: () => tr("Updates") },
  { id: "privacy", icon: "shield", title: () => tr("Privacy") },
];

// The same test as the dot on Herdr's Updates section.
function updateWaiting() {
  const u = updates();
  return Boolean(u?.app?.ready || (u?.app?.available && !(u.mode === "auto" && u.app.downloading)) || (u?.core?.ready && !u.core.managed));
}

// The nav and the tabs may use a shorter name than the section's title.
const label = id => (SECTIONS[id].nav ?? SECTIONS[id].title)();
const glyph = (path, size) => svg(path).size(size).flex_none();
const message = e => String(e?.message ?? e ?? "").trim() || "?";

export default class WorkflowSettings extends View {
  init(_p, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay ?? null;
    this.section = Object.hasOwn(SECTIONS, p.section) ? p.section : "general";
    this.handle = cx.focus_handle();
    this.handle.focus();
    // mod -> true / false once looked at, or the error that stopped the look.
    this.installed = {};
    if (checking()) return;
    settle(cx);
    cx.spawn(async cx => {
      await Promise.all([...new Set(PANELS.map(p => p.mod))].map(async mod => {
        try { this.installed[mod] = (await readTextFile(`${appHome()}/mods/${mod}/mod.json`)) != null; }
        catch (e) { this.installed[mod] = { error: message(e) }; }
      }));
      cx.notify();
    });
  }

  async close(cx) {
    await this.opening?.close?.(cx);
  }

  dismiss() {
    if (this.overlay) closeOverlay(this.overlay);
  }

  go(command, args) {
    this.dismiss();
    run(command, args);
  }

  // The accounts panel opens on the team setup of the current project, or on the team areas, as its mod.json sizes it.
  openPanel(mod, key) {
    if (mod !== "workflow-agents") return this.go("mod.open", { name: mod });
    this.dismiss();
    openOverlay({ mod, kind: "dialog", width: 700, height: 0.85, props: key === "areas" ? { areas: true } : { team: true } });
  }

  choose(id, cx) {
    this.section = id;
    this.handle.focus();
    cx.notify();
  }

  closeButton(t) {
    return h_flex().id("ws-close").size(28).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tr("Close")).on_click(() => this.dismiss()).child(glyph("mods/workspace-chrome/x.svg", 14));
  }

  sectionIcon(t, id, on) {
    const s = SECTIONS[id];
    return s.image ? image(s.image).size(15).rounded(3).flex_none()
      : glyph(s.icon, 15).text_color(on ? t.accent : t.dim);
  }

  dot(t) {
    return div().size(6).rounded_full().flex_none().bg(t.accent);
  }

  nav(t, width) {
    const list = v_flex().min_h_full().p(10).gap(2)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child(tr("Workflow Settings")));
    for (const id of Object.keys(SECTIONS)) {
      const on = id === this.section;
      list.child(h_flex().id(`ws-section-${id}`).gap(10).px(10).py(7).items_center().rounded(7).cursor_pointer()
        .bg(on ? t.raised : "#00000000").hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.choose(id, cx))
        .child(this.sectionIcon(t, id, on))
        .child(div().flex_1().min_w(0).truncate().text_size(13.5).text_color(on ? t.foreground : t.muted).child(label(id)))
        .when(id === "herdr" && updateWaiting(), el => el.child(this.dot(t))));
    }
    return div().id("ws-nav").flex_none().w(width).h_full().min_h(0).border_r(1).border_color(t.border)
      .overflow_y_scrollbar().child(list);
  }

  // Narrow: the sections as a row of tabs under the title, wrapping when they don't fit.
  tabs(t) {
    return h_flex().flex_none().flex_wrap().gap(4).px(10).pb(8).border_b(1).border_color(t.border)
      .children(Object.keys(SECTIONS).map(id => {
        const on = id === this.section;
        return h_flex().id(`ws-section-${id}`).h(28).px(9).gap(7).items_center().rounded(7).cursor_pointer()
          .bg(on ? t.raised : "#00000000").hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(id, cx))
          .child(this.sectionIcon(t, id, on))
          .child(div().text_size(12.5).text_color(on ? t.foreground : t.muted).child(label(id)))
          .when(id === "herdr" && updateWaiting(), el => el.child(this.dot(t)));
      }));
  }

  card(t, rows) {
    return v_flex().w_full().rounded(11).border_1().border_color(t.border).bg(t.surface)
      .children(rows.map((r, i) => i ? r.border_t(1).border_color(t.border) : r));
  }

  caption(t, text, color = t.muted) {
    return div().px(2).text_size(12).line_height("17px").text_color(color).child(text);
  }

  // A setting: what it is on the left, its control on the right, wrapping when narrow.
  row(t, title, detail, control) {
    return h_flex().w_full().min_h(44).px(12).py(8).gap(12).items_center().flex_wrap()
      .child(v_flex().flex_grow(1).flex_basis(150).min_w(0).gap(3).child(div().text_size(13).text_color(t.foreground).child(title))
        .when(Boolean(detail), el => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(detail))))
      .child(div().flex_none().max_w_full().child(control));
  }

  // A way to somewhere else: the whole row opens it.
  link(t, id, icon, title, detail, end, action) {
    return h_flex().id(id).w_full().min_h(detail ? 56 : 44).px(16).py(10).gap(12).items_center()
      .when(Boolean(action), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => action()))
      .child(icon)
      .child(v_flex().flex_1().min_w(0).gap(3).child(div().text_size(13).text_color(action ? t.foreground : t.muted).child(title))
        .when(Boolean(detail), el => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(detail))))
      .child(end);
  }

  general(t) {
    const lang = language();
    const choice = h_flex().flex_none().h(28).p(2).gap(2).rounded(8).bg(t.background).border_1().border_color(t.border)
      .children([["en", "English"], ["ru", "Русский"]].map(([value, label]) => {
        const on = value === lang;
        return h_flex().id(`ws-language-${value}`).h_full().px(10).items_center().rounded(6).text_size(12.5)
          .bg(on && chosen() ? t.raised : "#00000000").text_color(on ? t.foreground : t.muted)
          .when(on && !chosen(), el => el.border_1().border_color(t.border))
          .when(!on || !chosen(), el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
            .on_click((_e, cx) => { setLanguage(value); cx.notify(); }))
          .child(label);
      }));
    return v_flex().gap(8)
      .child(this.card(t, [this.row(t, tr("Language"), tr("Language of the sidebar and Workflow settings."), choice)]))
      .when(!chosen(), el => el.child(this.caption(t, tr("The language was picked automatically. One you choose by hand is kept."))));
  }

  openingSection(t, cx, width) {
    try {
      this.opening ??= new Opening();
      return this.opening.render({ cx, t, lang: language(), width, focus: () => this.handle.focus() });
    } catch (e) {
      return this.card(t, [this.row(t, tr("Couldn't show this section: {error}", { error: message(e) }), null, div())]);
    }
  }

  agents(t) {
    const rows = PANELS.map(({ mod, key, icon, title, detail }) => {
      const state = this.installed[mod];
      const ready = state === true;
      const end = ready ? glyph("mods/workspace-chrome/chevron-right.svg", 14).text_color(t.dim)
        : div().flex_none().max_w(160).truncate().text_size(12).text_color(state?.error ? t.blocked : t.dim)
          .child(state === undefined ? tr("Checking...") : state?.error ? tr("Couldn't open: {error}", { error: state.error }) : tr("Not installed"));
      return this.link(t, `ws-open-${key ?? mod}`, glyph(icon, 16).text_color(t.dim), title(), detail(), end,
        ready ? () => this.openPanel(mod, key) : null);
    });
    return v_flex().gap(8).child(this.card(t, rows))
      .child(this.caption(t, tr("Without chain these panels still open and say what is missing.")));
  }

  herdr(t) {
    const mac = window()?.platform === "macos";
    const rows = HERDR.filter(s => mac || !s.mac).map(s => {
      const waiting = s.id === "updates" && updateWaiting();
      const end = h_flex().flex_none().gap(8).items_center()
        .when(waiting, el => el.child(h_flex().gap(6).items_center().text_size(12).text_color(t.accent).child(this.dot(t)).child(tr("Update ready"))))
        .child(glyph("mods/workspace-chrome/chevron-right.svg", 14).text_color(t.dim));
      return this.link(t, `ws-herdr-${s.id}`, glyph(`frame/settings/${s.icon}.svg`, 16).text_color(t.dim), s.title(), null, end,
        () => this.go("app.settings", { section: s.id }));
    });
    return v_flex().gap(8).child(this.caption(t, tr("Herdr's own settings, in its window."))).child(this.card(t, rows));
  }

  render(cx) {
    const t = theme();
    const zoom = settings()?.zoom || 1;
    const viewport = globalThis.window?.viewport_size?.() ?? { width: 760 / 0.85, height: 620 / 0.85 };
    // As Herdr's Settings: up to 620 px tall, 85% of a shorter window.
    const height = Math.max(1, Math.min(620, viewport.height * 0.85 / zoom - 2));
    const width = this.width ?? Math.min(760, viewport.width / zoom);
    const narrow = width < 560;
    const navWidth = width < 700 ? 148 : 190;
    const pad = width < 700 ? 14 : 28;
    // What the section has inside the padding; before the first layout, a guess from the dialog's width.
    const inner = Math.max(0, (this.bodyWidth ?? width - (narrow ? 0 : navWidth + 1)) - 2 * pad);
    const id = this.section;
    const body = v_flex().px(pad).py(narrow ? 14 : 22).gap(18)
      .when(!narrow, el => el.child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().child(SECTIONS[id].title()))
        .child(this.closeButton(t))))
      .child(id === "opening" ? this.openingSection(t, cx, inner) : id === "agents" ? this.agents(t) : id === "herdr" ? this.herdr(t) : this.general(t));
    const scroller = div().id(`ws-body-${id}`).flex_1().min_w(0).min_h(0).when(!narrow, el => el.h_full()).overflow_y_scrollbar()
      .on_size_change((size, cx) => {
        const next = size.width / zoom;
        if (next !== this.bodyWidth) { this.bodyWidth = next; cx.notify(); }
      })
      .child(body);
    const root = (narrow ? v_flex() : h_flex()).id("ws-root").w_full().h(height).min_h(0)
      .bg(t.popover).text_color(t.foreground).track_focus(this.handle)
      .on_size_change((size, cx) => {
        const next = size.width / zoom;
        if (next !== this.width) { this.width = next; cx.notify(); }
      })
      .on_key_down((e, cx) => {
        if (id === "opening" && this.opening?.key?.(e, cx)) { cx.stop_propagation(); return; }
        if (e.key === "escape") { cx.stop_propagation(); this.dismiss(); }
      });
    if (!narrow) return root.child(this.nav(t, navWidth)).child(scroller);
    return root
      .child(h_flex().flex_none().px(14).pt(12).pb(8).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().child(tr("Workflow Settings")))
        .child(this.closeButton(t)))
      .child(this.tabs(t))
      .child(scroller);
  }
}
