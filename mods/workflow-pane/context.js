// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { appHome, checking, exec, focused, hc, shared, spaces, terminals, window } from "herdr";

export function paneTarget(p, properties) {
  const focus = focused();
  const address = (focus?.pane === p.pane && focus.shown) || properties.terminal || p.terminal;
  const term = terminals().find(t => t.address === address);
  const kind = /^(codex|grok|claude)(?:-|$)/.exec(term?.report?.app || term?.program?.key || "")?.[1];
  if (!kind || !term.program?.agent || term.state !== "live") return null;
  const pid = term.foreground?.pid;
  return { term, kind, address, pid, key: JSON.stringify([address, kind, pid, term.created_ms]) };
}

export function visible(p) {
  const tab = spaces().find(s => s.active)?.tabs.find(t => t.active);
  return window()?.visible && p.tab === tab?.id && (!tab.zoomed || p.zoomed);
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

export class PaneReading {
  select(target) {
    if (this.target?.key === target?.key) return false;
    this.target = target;
    this.sample = null;
    this.request = null;
    return true;
  }

  poll(cx, wide) {
    const target = this.target;
    if (checking() || this.request || !target || !/^t[0-9a-z]+$/.test(target.address)) return;
    const request = this.request = {};
    cx.spawn(async cx => {
      let sample;
      try {
        let fg = target.term.foreground;
        if (!fg?.pid) {
          const info = await hc(["get", target.address, "--json"]);
          const detail = info.code === 0 && JSON.parse(info.stdout);
          if (detail?.address === target.address && detail.state === "live" && detail.status?.app?.split("-")[0] === target.kind)
            fg = detail.foreground;
        }
        if (!Number.isSafeInteger(fg?.pid) || fg.pid < 2) throw Error();
        const options = launchOptions(fg.argv || [], target.kind);
        if (wide && target.kind !== "codex" && this.sample?.sid && !shared("names.hidden")) {
          options.visibleSid = this.sample.sid;
          options.expires = Date.now() + 12000;
        }
        const args = ["-B", appHome() + "/mods/workflow-context/sample.py", target.kind, target.address,
          String(fg.pid), JSON.stringify(this.sample ?? {}), JSON.stringify(options)];
        const r = await exec("python3", args, { timeout: 3500 });
        if (r.code === 0) sample = JSON.parse(r.stdout);
      } catch {}
      if (request !== this.request) return;
      this.request = null;
      this.sample = sample ?? {};
      cx.notify();
    });
  }
}
