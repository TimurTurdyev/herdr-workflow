// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// The keybind list, ours first: Herdr's help mod with our keys grouped and labelled (list.js).
// Reads keys.json through keys(); edit keys.json to change any of them.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { keys, props, closeOverlay, theme, window } from "herdr";
import { build } from "./list.js";

export default class KeyHelp extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({ placeholder: "Type to filter" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  group(t, { name, rows }, ours) {
    return v_flex()
      .gap(2)
      .child(div().text_size(11.5).font_medium().text_color(ours ? t.foreground : t.dim).child(name))
      .children(rows.map((r) =>
        h_flex()
          .h(28).flex_none()
          .px(8)
          .gap(10)
          .rounded(5)
          .items_center()
          .child(div().w(ours ? 130 : 190).flex_none().child(div().rounded(4).px(5).py(2).bg(t.raised).text_color(t.accent).child(r.shortcut)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.label))
          .when(Boolean(r.note), (row) => row.child(div().flex_none().text_color(t.dim).child(r.note))),
      ));
  }

  render(cx) {
    const t = theme();
    const { ours, rest } = build(keys(), window()?.platform === "macos", this.filter);
    return v_flex()
      .id("workflow-keys")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") return closeOverlay(props().overlay);
      })
      .size_full()
      .min_h(0)
      .p(14)
      .gap(10)
      .bg(t.popover)
      .text_size(12)
      .child(
        h_flex()
          .h(22)
          .items_center()
          .justify_between()
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child("Keybinds"))
          .child(div().id("workflow-keys-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => closeOverlay(props().overlay)).child("Esc")),
      )
      .child(Input.new(this.input).h(30).flex_none().px(9).rounded(6).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .py(2)
          .gap(10)
          .children(ours.map((g) => this.group(t, g, true)))
          .when(ours.length > 0 && rest.length > 0, (list) => list.child(div().h(1).flex_none().bg(t.border)))
          .when(!ours.length && !rest.length, list => list.child(div().p(10).text_color(t.muted).child("No matching shortcuts")))
          .children(rest.map((g) => this.group(t, g, false))),
      );
  }
}
