// Herdr Workflow build: names of mods, keys and state folders were changed from the source.
import { appHome, exec, readTextFile, shared, setShared } from "herdr";

const KEY = "workflow-usage.grokQuota";
const START = KEY + ".started";
const running = (now) => {
  const age = now - (shared(START) || 0);
  return age >= 0 && age < 35_000;
};

function publish(report, measured = false) {
  if (!report?.checked || report.checked > Date.now()) return;
  const previous = shared(KEY);
  if (!previous || previous.checked > Date.now() || report.checked > previous.checked || (measured && report.checked === previous.checked)) setShared(KEY, report);
}

async function fromDisk() {
  try { return JSON.parse(await readTextFile(`${appHome()}/grok-quota.json`)); }
  catch { return null; }
}

// Pace is taken at the measurement. The same percent on a later day is not a new, slower rate.
export function paceAt(measured, now) {
  return measured != null && measured <= now ? measured : now;
}

const pad = (v) => String(v).padStart(2, "0");
const stamp = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export class GrokQuota {
  read(cx) {
    const now = Date.now();
    if (!(this.nextRead > now && this.nextRead <= now + 30_000)) {
      this.nextRead = now + 30_000;
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        publish(await fromDisk());
      });
    }
    const report = shared(KEY), s = report?.sample;
    const valid = Number.isInteger(s?.pct) && s.pct >= 0 && s.pct <= 100 && s.at <= now && s.reset > s.at;
    const current = valid && s.reset > now;
    const amount = current ? `${s.pct}%` : "н/д";
    const title = current ? `неделя: использовано ${amount}` : valid ? "неделя: после сброса нет замера" : "неделя: нет замера";
    let timing = "";
    if (valid) {
      const minutes = Math.floor((now - s.at) / 60_000);
      const age = minutes < 1 ? "только что" : minutes < 60 ? `${minutes} мин назад` : `${Math.floor(minutes / 60)} ч назад`;
      timing = `сброс ${stamp(s.reset)} · замер ${stamp(s.at)} (${age})`;
    }
    const error = !running(now) && report?.error;
    const status = error ? `Обновление ${stamp(report.checked)}: ${error}` : running(now) ? "Обновляется..." : "";
    return {
      amount, title, timing, status, error, detail: [title, timing, status].filter(Boolean).join(" · "),
      pct: current ? s.pct : null, reset: current ? s.reset : null, measured: valid ? s.at : null,
    };
  }

  async failed(error) {
    const checked = Date.now(), disk = await fromDisk();
    const samples = [shared(KEY)?.sample, disk?.sample].filter((s) => s && s.at <= checked);
    const sample = samples.sort((a, b) => b.at - a.at)[0];
    publish({ checked, sample, error }, true);
  }

  async refresh(folder) {
    if (!folder || running(Date.now())) return;
    const start = Date.now();
    setShared(START, start);
    try {
      const dir = appHome();
      const r = await exec("python3", [`${dir}/mods/workflow-usage/grok-quota.py`, dir], { cwd: folder, timeout: 30_000 });
      const report = r.code === 0 && JSON.parse(r.stdout);
      if (report?.busy) return;
      if (!report?.checked) throw new Error(report?.error || "не удалось прочитать экран Grok");
      publish(report, true);
    } catch (e) {
      await this.failed(String(e.message ?? e));
    } finally {
      if (shared(START) === start) setShared(START, null);
    }
  }
}
