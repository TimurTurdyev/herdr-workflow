// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
// What the list shows, from keys(): our keys first, by group and with labels, then the rest as Herdr's own list has them.
import { formatShortcut } from "./shortcut.js";

// Our layout: while it shows, its keys win over the global ones.
const LAYOUT = "layout:herdr-workflow";
const MODS = new Set(["workflow-usage", "workflow-navigation", "workflow-git", "workflow-close", "workflow-editor", "workflow-files", "workflow-diff", "workflow-goto",
  "workflow-privacy", "workflow-keys", "workflow-pane", "workflow-search", "workflow-tabs", "workflow-sidebar", "workflow-toast"]);

// A group takes the actions it labels, then any other action of ours its pattern matches; the order of labels is the order shown.
const OURS = [
  ["Git", /^(workflow-git|workflow-diff)\./, {
    "workflow-tabs.toggle-git": "Git tab: show or hide",
    "workflow-git.changes": "Git panel: Changes",
    "workflow-git.history": "Git panel: History",
    "workflow-diff.wrap": "Diff: line wrap on or off",
  }],
  ["Files", /^(workflow-files|workflow-goto)\./, {
    "mod.open:workflow-goto": "Go to file",
    "workflow-goto.up": "Previous file in the list",
    "workflow-goto.down": "Next file in the list",
    "workflow-files.copy": "Copy the file",
    "workflow-files.copy-path": "Copy the path",
  }],
  ["Editor", /^workflow-editor\./, {
    "workflow-tabs.toggle-editor": "Editor tab: show or hide",
    "workflow-editor.save": "Save",
    "workflow-editor.close": "Close the file",
    "workflow-editor.close-others": "Close other files",
    "workflow-editor.close-right": "Close files to the right",
    "workflow-editor.close-all": "Close all files",
    "workflow-editor.toggle-pin": "Pin or unpin the tab",
    "workflow-editor.find": "Find",
    "workflow-editor.replace": "Find and replace",
    "workflow-editor.find-next": "Next match",
    "workflow-editor.find-prev": "Previous match",
    "workflow-editor.escape": "Close the find bar, cancel",
    "workflow-editor.usages": "Usages of the name at the cursor",
    "workflow-editor.back": "Back to where you were",
    "workflow-editor.forward": "Forward again",
    "workflow-editor.next-change": "Next change since the last commit",
    "workflow-editor.prev-change": "Previous change since the last commit",
    "workflow-editor.history": "File history",
    "workflow-editor.comment": "Comment or uncomment",
    "workflow-editor.line-up": "Move the line up",
    "workflow-editor.line-down": "Move the line down",
    "workflow-editor.duplicate": "Duplicate the line",
    "workflow-editor.next-same": "Select the next occurrence",
    "workflow-editor.preview": "Preview: show or hide",
    "workflow-editor.preview-aside": "Preview to the side",
    "workflow-editor.refresh-preview": "Refresh the preview",
    "workflow-editor.wrap": "Line wrap on or off",
    "workflow-editor.split-right": "Split right",
    "workflow-editor.split-down": "Split down",
    "workflow-editor.rotate": "Turn the split",
    "workflow-editor.other-side": "Other side of the split",
    "workflow-editor.open-link": "Open the link at the cursor",
    "workflow-editor.open-browser": "Open HTML in the browser",
    "workflow-editor.reveal": "Show the file in Files",
    "workflow-editor.bold": "Bold",
    "workflow-editor.italic": "Italic",
    "workflow-editor.code": "Code",
    "workflow-editor.strike": "Strikethrough",
    "workflow-editor.link": "Link",
    "workflow-editor.bullets": "Bulleted list",
    "workflow-editor.numbers": "Numbered list",
    "workflow-editor.tasks": "Task list",
  }],
  ["Search", /^workflow-search\./, {
    "workflow-search.toggle": "Search in the project: show or hide",
    "workflow-search.open": "Search in the project",
    "workflow-editor.search-project": "Search the selection in the project",
    "workflow-search.next": "Next result",
    "workflow-search.prev": "Previous result",
    "workflow-search.older": "Earlier query",
    "workflow-search.newer": "Later query",
    "workflow-search.list": "To the results",
    "workflow-search.tab": "Next field",
    "workflow-search.back-tab": "Previous field",
    "workflow-search.undo": "Undo the replace",
  }],
  ["General", /./, {
    "workflow-navigation.back": "Go back",
    "workflow-navigation.forward": "Go forward",
    "workflow-privacy.toggle": "Hide or show names",
    "workflow-tabs.close-tab": "Close the tab",
    "workflow-tabs.close-pane": "Close the pane",
    "workflow-close.tab": "Confirm closing the tab",
    "workflow-close.pane": "Confirm closing the pane",
    "mod.open:workflow-usage": "Agent usage",
    "mod.open:workflow-keys": "Keybinds (this list)",
  }],
];

const REST = [
  ["spaces", /^space\./],
  ["tabs", /^tab\./],
  ["panes", /^pane\./],
  ["agents", /^agent\./],
  ["terminal", /^terminal\.|^send:/],
  ["window", /./],
];

const WHERE = { terminal: "in a terminal", "mod:workflow-editor": "in the editor", "mod:workflow-search": "in Search", "mod:workflow-files": "in Files", "mod:workflow-goto": "in Go to File" };

// Herdr's own label: the command's name in words.
function label(action) {
  if (action.startsWith("send:")) return "type " + JSON.stringify(action.slice(5));
  const [name, arg] = action.split(":");
  const words = name.replace(/[._]/g, " ");
  return arg ? `${words} ${arg}` : words;
}

const actionOf = (a) => typeof a === "string" ? a : a?.command ?? String(a);
const modOf = (section) => section.replace(/ > .*$/, "").replace(/^mod:/, "");

function ours(action, section) {
  if (section.startsWith("layout:")) return section === LAYOUT && ownAction(action);
  return ownAction(action) || (section.startsWith("mod:") && MODS.has(modOf(section)));
}
function ownAction(action) {
  const open = /^mod\.open:(.+)$/.exec(action);
  return open ? MODS.has(open[1]) : action.includes(".") && MODS.has(action.split(".")[0]);
}

function where(section) {
  if (section === "global" || section === LAYOUT) return "";
  const base = section.replace(/ > .*$/, "");
  return WHERE[base] ?? (base.startsWith("mod:") ? `in ${modOf(base)}` : section);
}

function place(action) {
  const i = OURS.findIndex(([, , labels]) => Object.hasOwn(labels, action));
  const m = OURS.findIndex(([, re]) => re.test(action)), g = i >= 0 ? i : m >= 0 ? m : OURS.length - 1;
  const known = Object.keys(OURS[g][2]).indexOf(action);
  return { group: g, rank: known >= 0 ? known : Infinity, label: OURS[g][2][action] ?? action };
}

// keys(): [{keys, action, section}]. Gives [{name, rows: [{shortcut, label, note}]}] for ours and for the rest.
export function build(all, mac, filter = "") {
  const f = filter.trim().toLowerCase();
  const fits = (...text) => !f || text.join(" ").toLowerCase().includes(f);
  // A global key our layout binds too never fires while the layout shows.
  const taken = new Set(all.filter((k) => k.section === LAYOUT).map((k) => k.keys));
  const mine = new Map(), rest = [];
  for (const k of all) {
    const action = actionOf(k.action), shortcut = formatShortcut(k.keys, mac);
    if (k.section === "global" && taken.has(k.keys)) continue;
    if (!ours(action, k.section)) { rest.push({ ...k, action, shortcut }); continue; }
    const id = `${action}\n${shortcut}`;
    const row = mine.get(id) ?? mine.set(id, { action, shortcut, keys: k.keys, ...place(action), notes: new Set() }).get(id);
    row.notes.add(where(k.section));
  }
  // Keys of one command in the same places share a row.
  const joined = new Map();
  for (const r of mine.values()) {
    const note = r.notes.has("") ? "" : [...r.notes].join(", "), id = `${r.action}\n${note}`, was = joined.get(id);
    if (was) { was.shortcut += ` or ${r.shortcut}`; was.keys += ` ${r.keys}`; } else joined.set(id, { ...r, note });
  }
  const top = OURS.map(([name], g) => {
    const rows = [...joined.values()].filter((r) => r.group === g).sort((a, b) => a.rank - b.rank)
      .map((r) => ({ shortcut: r.shortcut, label: r.label, note: r.note, keys: r.keys, action: r.action }))
      .filter((r) => fits(name, r.keys, r.shortcut, r.label, r.action, r.note));
    return { name, rows };
  }).filter((g) => g.rows.length);
  const seen = new Set();
  const bottom = REST.map(([name, re]) => {
    const rows = rest.filter((k) => !seen.has(k) && re.test(k.action) && (seen.add(k) || true))
      .filter((k) => fits(k.keys, k.shortcut, label(k.action)))
      .map((k) => ({ shortcut: k.shortcut + (k.section !== "global" ? `  (${k.section})` : ""), label: label(k.action), note: "", keys: k.keys, action: k.action }));
    return { name, rows };
  }).filter((g) => g.rows.length);
  return { ours: top, rest: bottom };
}
