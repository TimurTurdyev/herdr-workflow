// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// A small menu drawn over the view at a point. The same file is in workflow-git and workflow-files: mods can't import each other.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";

const ROW = 28, SEP = 9;
const stop = (_e, cx) => cx.stop_propagation();

// items: { id, label, why (disables it and is its tip), danger, run(cx) } or { sep: true }; at and size are in view px.
export function popupMenu(t, { id, at, size, title = null, items, width = 240, close, wrap = (fn) => fn }) {
  const bound = size ?? { width: Infinity, height: Infinity };
  const w = Math.min(width, Math.max(140, bound.width - 8));
  const h = 8 + (title ? ROW : 0) + items.reduce((n, it) => n + (it.sep ? SEP : ROW), 0);
  const x = Math.max(4, Math.min(at.x, bound.width - w - 4)), y = Math.max(4, Math.min(at.y, bound.height - h - 4));
  return v_flex().id(id).absolute().left(x).top(y).w(w).p(4).rounded(8).border_1().border_color(t.border).bg(t.raised).shadow_lg()
    // Presses end here, so the rows under the menu don't get them as well.
    .on_mouse_down("left", stop).on_mouse_down("right", stop)
    .on_mouse_down_out((_e, cx) => { close(); cx.notify(); })
    .when(Boolean(title), (e) => e.child(div().px(8).py(4).text_size(11.5).text_color(t.dim).truncate().child(title)))
    .children(items.map((it, i) => it.sep ? div().h(SEP).flex().items_center().child(div().h(1).w_full().bg(t.border))
      : h_flex().id(`${id}-${it.id ?? i}`).h(ROW).px(8).items_center().rounded(5).text_size(12.5)
        .text_color(it.why ? t.dim : it.danger ? t.ansi1 : t.foreground)
        .when(Boolean(it.why), (e) => e.tooltip(it.why))
        .when(!it.why, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click(wrap((_e, cx) => { cx.stop_propagation(); close(); it.run(cx); cx.notify(); })))
        .child(div().min_w(0).truncate().child(it.label))));
}
