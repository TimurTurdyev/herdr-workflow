// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// Asked before a tab or a pane with an agent is closed: Enter or the same key closes, Esc keeps it.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme, nextCommand, checking } from "herdr";
import { language, settle } from "./i18n.js";

const say = (en, ru) => language() === "ru" ? ru : en;

export default class CloseConfirm extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.done = false;
    if (checking()) return;
    settle(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        const what = props()?.what === "pane" ? "pane" : "tab";
        if (command === what) this.yes();
        cx.notify();
      }
    });
  }

  yes() {
    if (this.done) return;
    this.done = true;
    const p = props() ?? {};
    if (p.overlay) closeOverlay(p.overlay);
    if (p.what === "pane") run("pane.close", { pane: p.id });
    // Herdr asks on its own before closing a space's last tab; this dialog already asked.
    else if (p.id) run("tab.close", { id: p.id, confirmed: true });
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const pane = p.what === "pane";
    const name = p.name || say("agent", "агент");
    const title = pane
      ? say(`Close the pane with ${name}?`, `Закрыть панель с ${name}?`)
      : say(`Close the tab with ${name}?`, `Закрыть вкладку с ${name}?`);
    const hint = pane
      ? say("Press Cmd+Shift+W again or Enter to close, Esc to keep it.", "Еще раз Cmd+Shift+W или Enter закрывает, Esc оставляет.")
      : say("Press Cmd+W again or Enter to close, Esc to keep it.", "Еще раз Cmd+W или Enter закрывает, Esc оставляет.");
    const extra = !pane && p.last
      ? say(" This is the last tab, so the space closes too.", " Это последняя вкладка, пространство закроется тоже.")
      : "";
    const dismiss = () => {
      if (this.done) return;
      this.done = true;
      closeOverlay(props().overlay);
    };
    const button = (id, label, bg, fg, action) => h_flex().id(id).h(30).px(14).items_center().rounded(8).bg(bg).text_color(fg)
      .cursor_pointer().hover((s) => s.opacity(0.88)).on_click(action).child(label);
    return v_flex().id("workflow-close").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.yes();
        else if (e.key === "escape") dismiss();
        else return;
        cx.stop_propagation();
      })
      .size_full().p(18).gap(10).rounded(8).bg(t.popover).text_size(13)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
      .child(div().flex_1().text_color(t.muted).child(hint + extra))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(button("keep", say("Keep", "Оставить"), t.raised, t.foreground, dismiss))
        .child(button("close", say("Close", "Закрыть"), t.solid, t.solid_foreground, () => this.yes())));
  }
}
