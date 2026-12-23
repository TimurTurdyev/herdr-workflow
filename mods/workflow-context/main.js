// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, checking, exec, focused, hc, layout, run, settings, shared, terminals, theme, window } from "herdr";

const names = { codex: "Codex", grok: "Grok", claude: "Claude" };

function target() {
  const focus = focused();
  if (!focus?.pane) return null;
  const address = focus.shown || focus.terminal;
  const term = terminals().find(t => t.address === address);
  const app = term?.report?.app || term?.program?.key || "";
  const kind = /^(codex|grok|claude)(?:-|$)/.exec(app)?.[1];
  if (!kind || !term.program?.agent) return null;
  const pid = term.foreground?.pid;
  return { address: term.address, kind, pid, argv: term.foreground?.argv || [], key: JSON.stringify([term.address, kind, pid, term.created_ms]) };
}

function findBar(node) {
  if (node?.id === "workflow-context") return node;
  for (const child of node?.children ?? []) {
    const found = findBar(child);
    if (found) return found;
  }
}

function tokens(n) {
  if (n == null) return "?";
  if (n < 1000) return String(n);
  return String(Math.round(n / 1000)) + "k";
}

function launchOptions(argv, kind) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") break;
    if (kind === "claude" && (a === "--settings" || a.startsWith("--settings="))) {
      const arg = a === "--settings" ? argv[++i] : a.slice(11);
      try {
        const models = JSON.parse(arg).modelSettings || {};
        options.models = Object.fromEntries(Object.entries(models)
          .filter(([, v]) => Number.isSafeInteger(v?.autoCompactWindow) && v.autoCompactWindow > 0)
          .map(([k, v]) => [k, v.autoCompactWindow]));
      } catch { delete options.models; }
    }
    if (kind !== "codex") continue;
    if (a === "-p" || a === "--profile") options.profile = argv[++i];
    if (a.startsWith("--profile=")) options.profile = a.slice(10);
    const setting = a === "-c" || a === "--config" ? argv[++i] : a.startsWith("--config=") ? a.slice(9) : null;
    if (setting && /^model_auto_compact_token_limit\s*=/.test(setting)) {
      const value = Number(setting.split("=")[1].trim());
      options.limit = Number.isSafeInteger(value) && value > 0 ? value : null;
    }
  }
  return options;
}

export default class ContextBar extends View {
  init(_props, cx) {
    this.width = 0;
    this.serial = 0;
    if (!checking()) cx.timer.every(3000, cx => {
      if (window()?.visible && this.current) this.poll(cx, this.current);
    });
  }

  poll(cx, term) {
    if (!/^t[0-9a-z]+$/.test(term.address) || this.pending === this.serial) return;
    const serial = this.serial;
    this.pending = serial;
    cx.spawn(async cx => {
      let sample;
      try {
        let fg = term.pid ? { pid: term.pid, argv: term.argv } : null;
        if (!fg) {
          const info = await hc(["get", term.address, "--json"]);
          const detail = info.code === 0 && JSON.parse(info.stdout);
          if (detail && detail.address === term.address && detail.state === "live" && detail.status?.app?.split("-")[0] === term.kind)
            fg = detail.foreground;
        }
        if (!Number.isSafeInteger(fg?.pid) || fg.pid < 2) throw Error();
        const args = ["-B", appHome() + "/mods/workflow-context/sample.py", term.kind, term.address,
          String(fg.pid), JSON.stringify(this.sample ?? {}), JSON.stringify(launchOptions(fg.argv || [], term.kind))];
        const r = await exec("python3", args, { timeout: 3500 });
        if (r.code === 0) sample = JSON.parse(r.stdout);
      } catch {}
      if (serial !== this.serial) return;
      this.pending = null;
      this.sample = sample ?? {};
      cx.notify();
    });
  }

  render(cx) {
    const term = target();
    if (this.current?.key !== term?.key) {
      this.serial++;
      this.sample = null;
      this.current = term;
      if (term && !checking()) this.poll(cx, term);
    }
    const height = term ? 26 : 0;
    const bar = findBar(layout());
    if (bar && bar.size?.px !== height) run("layout.resize", { id: "workflow-context", px: height });
    if (!term) return div();

    const t = theme(), s = this.sample ?? {}, hidden = shared("names.hidden") === true;
    const narrow = this.width > 0 && this.width / settings().zoom < 408;
    const tiny = this.width > 0 && this.width / settings().zoom < 190;
    const limit = s.threshold;
    const pct = s.percent ?? (s.used != null && s.window ? Math.round(100 * s.used / s.window) : null);
    const fill = s.used != null && s.window ? 100 * s.used / s.window : pct;
    const proximity = limit && s.used != null ? s.used / limit :
      s.thresholdPercent > 0 && fill != null ? fill / s.thresholdPercent : null;
    const compact = limit ? tokens(limit) : s.thresholdPercent > 0 ? s.thresholdPercent + "%" : "";
    const warning = proximity != null && proximity >= 0.9;
    const color = warning ? (proximity >= 1 ? t.ansi1 : t.ansi3) : t.foreground;
    const context = s.used == null ? (pct == null ? "нет замера" : pct + "%" + (s.window ? " от " + tokens(s.window) : "")) :
      [tokens(s.used) + (s.window ? "/" + tokens(s.window) : ""), pct == null ? "" : pct + "%"].filter(Boolean).join(" ");
    const agent = names[term.kind];
    const model = hidden ? null : s.model;
    const label = model && !model.toLowerCase().startsWith(agent.toLowerCase()) ? agent + " " + model : model || agent;
    const address = hidden ? term.address.split("/").pop() : term.address;
    const tip = [address, label, !hidden && s.sid, s.used != null && `Контекст: ${s.used} токенов`,
      s.window && `Окно: ${s.window}`, pct != null && `Занято: ${pct}%`,
      limit && `Compact: ${limit} токенов`, s.thresholdPercent != null && `Порог: ${s.thresholdPercent}%`].filter(Boolean).join("\n");
    const text = (value, ink) => div().flex_none().text_color(ink).child(value);
    return h_flex().id("context-reading").size_full().min_w(0).overflow_hidden().items_center()
      .px(tiny ? 4 : 10).gap(tiny ? 5 : 10).bg(t.chrome).border_t_1().border_color(t.border).text_size(12)
      .tooltip(tip).on_size_change(({ width }, cx) => {
        if (width !== this.width) { this.width = width; cx.notify(); }
      })
      .child(div().flex_none().px(5).rounded(3).bg(t.solid).text_color(t.solid_foreground).font_semibold().child(address))
      .when(!narrow, el => el.child(div().max_w(190).min_w(0).truncate().text_color(t.muted).child(label)))
      .child(text((tiny ? "" : "контекст ") + context, color))
      .when(!narrow && Boolean(compact), el => el.child(text("compact " + compact, warning ? color : t.muted)));
  }
}
