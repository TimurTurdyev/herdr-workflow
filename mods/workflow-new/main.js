// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, terminals, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared, exec, hc, home, appHome } from "herdr";
import { coordinatorsIn, startingIn, accountChoices, shortReason, projectFolder } from "./coord.js";
import * as cli from "./chain-cli.js";

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";
const COORD_TAB = "coordinator";
const ROW = 28;
const newId = () => "tb" + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
const tabExists = (id) => spaces().some(s => s.tabs.some(t => t.id === id));
const oneLine = (text) => String(text ?? "").trim().split("\n").pop();
// Herdr's python3 may be the system 3.9: chain reads Codex's trust with tomllib, so without it no folder is trusted.
const PYTHONS = () => [`${home()}/.pyenv/shims/python3`, "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "python3"];
let python = null;
async function findPython() {
  for (const p of python ? [] : PYTHONS()) {
    if (await exec(p, ["-c", "import tomllib"], { timeout: 10_000 }).then(r => r.code === 0, () => false)) {
      python = p;
      break;
    }
  }
  return python;
}

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  row(id, icon, name, action, hint = "", enabled = true, closes = true) {
    const t = theme();
    return h_flex().id(id).role("button").h(ROW).px(9).gap(8).rounded(5).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.selected)))
      .on_click((_e, cx) => { if (enabled) { if (closes) closeOverlay(props().overlay); action(cx); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  folderOf(space) {
    return projectFolder(space, panes(), home());
  }
  openCoord(space, cx) {
    Object.assign(this, { view: "coord", coordFor: space.id, accounts: null, accountsError: null, chainMissing: false, startError: null });
    const folder = this.coordFolder = this.folderOf(space);
    const request = this.coordRequest = {};
    cx.spawn(async cx => {
      try {
        const bad = await cli.check();
        if (this.coordFor !== space.id || this.coordRequest !== request) return;
        if (bad) {
          if (bad.chain.missing) this.chainMissing = bad.chain;
          else this.accountsError = bad.message;
          cx.notify();
          return;
        }
        const r = await this.prepare(["list", folder]);
        if (this.coordFor !== space.id || this.coordRequest !== request) return;
        if (r.data) this.accounts = r.data;
        else if (/не отмечен ни один/.test(r.error)) this.accounts = { candidates: [] };
        else this.accountsError = r.error;
      }
      catch (e) { if (this.coordFor === space.id && this.coordRequest === request) this.accountsError = oneLine(e?.message ?? e); }
      cx.notify();
    });
  }
  // chain's own choice for the role, the same checks as its handoff: prepare.py imports chain and only reads.
  async prepare(args, timeout = 30_000) {
    const py = await findPython();
    if (!py) return { error: "no python3 with tomllib (3.11+), which chain needs to read Codex's trusted folders" };
    const r = await exec(py, [`${appHome()}/mods/workflow-new/prepare.py`, args[0], cli.where().path, ...args.slice(1)], { timeout });
    let data = null;
    try { data = JSON.parse(r.stdout); } catch { /* text or nothing */ }
    if (r.code === 0 && data && !data.error) return { data };
    return { error: oneLine(data?.error ?? (r.stderr || r.stdout || `exit code ${r.code}`)) };
  }
  // Starts the agent with its labels in a tab of its own, so they belong to that terminal from the first moment.
  async startCoord(spaceId, folder, program, cx) {
    if (this.starting) return;
    this.starting = program;
    this.startError = null;
    cx.notify();
    // After a switch to another space the menu shows that one: neither its error nor closing it is ours.
    const shown = () => this.view === "coord" && this.coordFor === spaceId;
    const fail = text => { this.starting = null; if (shown()) this.startError = oneLine(text); cx.notify(); };
    try {
      const confirmed = this.accounts?.candidates?.find(c => c.program === program)?.target;
      const expected = confirmed ? [JSON.stringify(confirmed)] : [];
      const { data: plan, error } = await this.prepare(["start", folder, program, ...expected]);
      if (!plan?.argv) return fail(error ?? "no command");
      // The check took seconds: whoever left the space meanwhile did not start it there; someone else may have.
      const space = spaces().find(s => s.id === spaceId);
      if (!space) return fail("the space was closed");
      if (this.folderOf(space) !== folder || !space.active || !shown()) return fail("cancelled: the menu moved to another space");
      const terms = terminals(), paneList = panes();
      const there = [...coordinatorsIn(space, terms, paneList).map(c => c.terminal), ...startingIn(spaceId, terms, paneList)];
      if (there.length) return fail(`this space already has a coordinator: ${there.join(" ")}`);
      const tab = newId();
      const labels = { "herdr.space": spaceId, "herdr.tab": tab, ...plan.labels };
      const h = await hc(["run", "--bg", "--json", "--no-parent", "--name", plan.name, "--cwd", plan.cwd,
        ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]), "--", ...plan.argv]);
      if (h.code !== 0) return fail(h.stderr || h.stdout || `exit code ${h.code}`);
      let address = null;
      try { address = JSON.parse(h.stdout).address ?? null; } catch { /* no JSON */ }
      if (!address) return fail("hc started a terminal but gave no address");
      for (let waited = 0; waited < 15_000 && !tabExists(tab); waited += 50) await cx.sleep(50);
      if (!tabExists(tab)) return fail(`started ${address}, but its tab has not shown up`);
      run("tab.rename", { id: tab, name: COORD_TAB });
      if (spaces().find(s => s.active)?.id === spaceId) run("tab.select", { id: tab });
      // A tab is not a start yet: the agent may stop on a trust, login or MCP screen before the first message.
      const { data: w, error: werror } = await this.prepare(["wait", address, program], 60_000);
      if (!w?.ok) return fail(`${address} did not start: ${w?.reason || werror}`);
      if (w.status === "blocked") return fail(`${address} ${w.reason}: answer it in its tab`);
      this.starting = null;
      if (shown()) closeOverlay(props().overlay);
      else cx.notify();
    }
    catch (e) { fail(e?.message ?? e); }
  }
  icon(key, kind) {
    const t = theme();
    const a = this.agents.find(a => a.key === key) ?? this.agents.find(a => a.key === kind);
    if (!a?.icon) return svg("icons/agent.svg").size(14).text_color(t.foreground);
    return a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14);
  }
  renderCoord(space, cx) {
    const t = theme();
    const folder = this.folderOf(space);
    if (folder !== this.coordFolder && !this.starting) this.openCoord(space, cx);
    const leads = coordinatorsIn(space, terminals(), panes());
    // With a coordinator in the space the way is to go to it: another one starts only after it is gone or handed off.
    const open = !leads.length || Boolean(this.starting);
    const choices = this.accounts && open ? accountChoices(this.accounts) : [];
    const usable = choices.filter(c => !c.why);
    const project = (this.accounts?.project || folder).replace(/\/+$/, "").split("/").pop();
    // Handlers get a cx of their own: the one of this render is gone by the time they run.
    const back = cx => { this.view = null; this.startError = null; cx.notify(); };
    const start = (c, cx) => cx.spawn(async cx => this.startCoord(space.id, folder, c.program, cx));
    const note = text => div().px(9).py(6).text_color(t.dim).child(text);
    // A broken project setting falls back to the default pool: chain says so in its warnings, so does the menu.
    const warnings = open ? [...(this.accounts?.team?.reasons ?? []), ...(this.accounts?.warnings ?? [])] : [];
    const lines = choices.length + leads.length + (this.accounts || !open ? 0 : 1) + (this.startError ? 1 : 0) + (warnings.length ? 1 : 0);
    return v_flex().min_h(0).w_full().h(Math.min(491, 106 + Math.max(1, lines) * ROW)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        if (["escape", "backspace", "left"].includes(e.key)) { cx.stop_propagation(); return back(cx); }
        const c = /^[1-9]$/.test(e.key) ? usable[Number(e.key) - 1] : null;
        if (c && !this.starting) start(c, cx);
      })
      .child(h_flex().id("coord-back").role("button").h(ROW).px(9).gap(8).rounded(5).items_center().flex_none().hover(s => s.bg(t.selected))
        .on_click((_e, cx) => back(cx))
        .child(svg("mods/workspace-chrome/chevron-left.svg").size(14).text_color(t.foreground))
        .child(div().flex_1().child("Coordinator"))
        .child(div().max_w(110).truncate().text_size(11).text_color(t.dim).child(project)))
      .when(!open, el => el
        .children(leads.map(c => this.row(`lead-${c.terminal}`, svg("mods/workflow-new/crown.svg").size(14).text_color(t.accent),
          leads.length > 1 ? `Go to ${c.tabName}` : "Go to coordinator", () => run("agent.focus", { terminal: c.terminal }), c.terminal)))
        .child(note(leads.length > 1 ? "This space already has coordinators" : "This space already has one").id("coord-taken").text_size(11)
          .tooltip("To start another, hand it off in Accounts or close it")))
      .when(open, el => el.child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start on account")))
      .when(open, el => el.child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((c, i) => {
          const n = usable.indexOf(c);
          const busy = this.starting === c.program;
          const target = this.accounts?.candidates?.find(row => row.program === c.program)?.target;
          const model = [target?.model, target?.effort].filter(Boolean).join(" ");
          const hint = busy ? "starting…" : c.why ? shortReason(c.why) : `${c.left === null ? "" : `${c.left}% left   `}${n < 9 ? n + 1 : ""}`;
          const row = this.row(`acc-${c.program}`, this.icon(c.program, c.kind), this.agents.find(a => a.key === c.program)?.name ?? c.program, cx => start(c, cx), [model, hint].filter(Boolean).join(" · "),
            !c.why && !this.starting, false);
          return c.why ? row.tooltip(c.why) : c.prefer ? row.tooltip("chain's pick for coordinators") : row;
        }))
        .when(!this.accounts && !this.accountsError && !this.chainMissing, el => el.child(note("Checking accounts…")))
        .when(Boolean(this.chainMissing), el => el.child(note(this.chainMissing.named ? "chain is not where chain.command says" : "A coordinator needs chain, which is not set up here")
          .id("coord-no-chain").tooltip(`${cli.shown(this.chainMissing.path)}\nOpen Accounts to connect it`)))
        .when(Boolean(this.accountsError), el => el.child(note("Could not check accounts").id("coord-check-error").tooltip(cli.scrub(this.accountsError, "Details are not shown while names are hidden"))))
        .when(Boolean(this.accounts) && !choices.length, el => el.child(note("No accounts allowed in this project")))
        .when(warnings.length > 0, el => el.child(note(`chain: ${warnings[0]}`).id("coord-warnings").text_size(11).truncate()
          .tooltip(warnings.join("\n"))))))
      .when(Boolean(this.startError), el => el.child(div().id("coord-start-error").px(9).py(6).text_color(t.blocked).truncate().child(cli.scrub(`Could not start: ${this.startError}`, "Could not start the coordinator")).tooltip(cli.scrub(this.startError, "Details are not shown while names are hidden"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("accounts", svg("mods/workspace-chrome/settings.svg").size(14), "Accounts…", () => run("mod.open", { name: "workflow-agents" })));
  }
  render(cx) {
    const t = theme();
    const space = spaces().find(s => s.active);
    if (this.view === "coord" && space && !space.machine) {
      if (this.coordFor !== space.id) this.openCoord(space, cx);
      return this.renderCoord(space, cx);
    }
    const leads = coordinatorsIn(space, terminals(), panes());
    const startAgent = agent => run("tab.new", { space: space?.id, argv: agent.run });
    const installed = this.agents.filter(a => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(491, 167 + ROW + Math.max(1, choices.length + (this.failed ? 1 : 0)) * ROW)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        startAgent(agent);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => run("tab.new", { space: space?.id }), shortcut("tab.new")))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => startAgent(a), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(this.row("coordinator", svg("mods/workflow-new/crown.svg").size(14).text_color(leads.length ? t.accent : t.foreground),
        "Coordinator…", cx => { this.openCoord(space, cx); cx.notify(); }, space?.machine ? "this computer only" : leads.map(c => c.terminal).join(" "),
        Boolean(space) && !space.machine, false))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space)));
  }
}
