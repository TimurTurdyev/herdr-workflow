// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { layout, run, setShared } from "herdr";

export function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const result = find(child, id);
    if (result) return result;
  }
  return null;
}

export const REQUEST = "workflow-usage.selection";

export function usagePanel() {
  const panel = find(layout(), "panel");
  const body = find(panel, "panel-body");
  if (find(body, "usage")?.content?.mod !== "workflow-usage") return null;
  return { visible: !panel.hidden && body.active === "usage" };
}

export function showUsage(key = null) {
  if (key) setShared(REQUEST, { key, at: Date.now() });
  run("layout.select", { stack: "panel-body", child: "usage" });
  run("layout.show", { id: "panel" });
}
