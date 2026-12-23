// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { div, svg } from "gpui-kit";

// History rows: 7px per graph column (two per lane), one commit a row.
export const CELL = 7, ROW = 24;

// git's own --graph layout, drawn as lines: "|" lane, "*" commit, "/" and "\" joins. The join lines git puts between
// two commits fill the lower half of the commit row above them.
export function drawGraph(rows, i, t) {
  const row = rows[i], joins = row.joins ?? [], before = rows[i - 1], prev = before ? before.joins?.at(-1) ?? before.graph : [];
  const mid = CELL / 2, parts = [], dots = [], step = ROW / 2 / (joins.length || 1);
  const paint = (index) => index == null ? t.accent : t[`ansi${index}`] ?? t.accent;
  const draw = (cells, top, height, center) => cells.forEach((cell, c) => {
    const x = c * CELL, color = paint(cell.color);
    const line = (from, h) => div().absolute().left(x + mid - 1).top(from).w(2).h(h).bg(color);
    const join = (name) => svg(`mods/workflow-git/graph-${name}${height < ROW ? "-half" : ""}.svg`).absolute().left(x - mid).top(top).w(2 * CELL).h(height).text_color(color);
    if (cell.ch === "|") parts.push(line(top, height));
    else if (cell.ch === "/") parts.push(join("up"));
    else if (cell.ch === "\\") parts.push(join("down"));
    else if (cell.ch === "_") parts.push(div().absolute().left(x).top(top + height - 2).w(CELL).h(2).bg(color));
    else if (cell.ch === "-" || cell.ch === ".") parts.push(div().absolute().left(x).top(center - 1).w(CELL).h(2).bg(color));
    else if (cell.ch === "*") {
      const above = "|*".includes(prev[c]?.ch ?? " ") || prev[c - 1]?.ch === "\\" || prev[c + 1]?.ch === "/";
      if (above) parts.push(line(0, ROW / 2));
      if (row.parents.length && !joins.length) parts.push(line(ROW / 2, ROW / 2));
      const d = row.refs.some((r) => r.head || r.kind === "head") ? 10 : 8;
      const dot = div().absolute().left(x + mid - d / 2).top(ROW / 2 - d / 2).size(d).rounded(d / 2);
      dots.push(row.parents.length > 1 ? dot.bg(t.background).border_2().border_color(color) : dot.bg(color));
    }
  });
  draw(row.graph, 0, joins.length ? ROW / 2 : ROW, ROW / 2);
  joins.forEach((cells, j) => draw(cells, ROW / 2 + j * step, step, ROW / 2 + (j + 0.5) * step));
  const wide = Math.max(row.graph.length, ...joins.map((cells) => cells.length));
  return div().relative().flex_none().w(wide * CELL + mid).h(ROW).children([...parts, ...dots]);
}
