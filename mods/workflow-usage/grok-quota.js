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

const WEEK_MS = 7 * 86_400_000;
const validSample = (s, now) => Number.isInteger(s?.pct) && s.pct >= 0 && s.pct <= 100 && s.at <= now && s.reset > s.at;

// The current week's readings as a limit for weekView(): its last reading is the measurement, and
// the chart ends there. Null without a reading of a week that hasn't reset.
export function grokLimit(report, now) {
  const s = report?.sample;
  if (!validSample(s, now) || s.reset <= now) return null;
  const listed = Array.isArray(report.samples) ? report.samples : [];
  const samples = listed.filter((x) => Array.isArray(x) && Number.isInteger(x[0]) && Number.isInteger(x[1]) && x[1] >= 0 && x[1] <= 100 && x[0] > s.reset - WEEK_MS && x[0] < s.at);
  samples.sort((a, b) => a[0] - b[0]).push([s.at, s.pct]);
  return { at: s.at, week: { pct: s.pct, resets: s.reset, samples } };
}

// What the report's chart was drawn from: when it changes, the chart is worked out again.
export function grokSignature(report, now) {
  const l = grokLimit(report, now);
  return l ? `${l.week.resets}|${l.week.samples.map((x) => x.join(":")).join(",")}` : null;
}

export const sharedReport = () => shared(KEY) ?? null;

// The report on disk, published first when it is newer than the one shared.
export async function grokReport() {
  const disk = await fromDisk();
  publish(disk);
  const report = shared(KEY);
  // A failed refresh by an older copy of this file shares the sample without the week's readings.
  if (report?.sample && !Array.isArray(report.samples) && Array.isArray(disk?.samples) && disk.sample?.at === report.sample.at) {
    setShared(KEY, { ...report, samples: disk.samples });
  }
  return shared(KEY) ?? null;
}

// Pace is taken at the measurement. The same percent on a later day is not a new, slower rate.
export function paceAt(measured, now) {
  return measured != null && measured <= now ? measured : now;
}

const pad = (v) => String(v).padStart(2, "0");
export const stamp = (ms) => {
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
    const valid = validSample(s, now);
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
      pct: current ? s.pct : null, reset: current ? s.reset : null, ended: valid && !current ? s.reset : null, measured: valid ? s.at : null,
    };
  }

  async failed(error) {
    const checked = Date.now(), disk = await fromDisk();
    // The week's readings go with the newest sample: a failed measurement keeps them.
    const last = [shared(KEY), disk].filter((r) => r?.sample && r.sample.at <= checked).sort((a, b) => b.sample.at - a.sample.at)[0];
    publish({ checked, sample: last?.sample, ...(Array.isArray(last?.samples) ? { samples: last.samples } : {}), error }, true);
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
