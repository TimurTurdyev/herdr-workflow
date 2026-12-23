import { checking, home, panes, spaces } from "herdr";
import * as cli from "./chain-cli.js";

export const NO_DATA = "нет данных";

function currentFolder() {
  const space = spaces().find((s) => s.active);
  if (!space || space.machine) return null;
  const order = new Map(space.tabs.map((t, i) => [t.id, i]));
  const first = panes().filter((p) => p.cwd && order.has(p.tab)).sort((a, b) => order.get(a.tab) - order.get(b.tab))[0];
  return first?.cwd ?? (space.folder || home());
}

async function programsAt(folder) {
  const r = await cli.run(["accounts", folder], { timeout: 30_000 });
  if (r.code !== 0) throw new Error("не удалось проверить аккаунты проекта");
  const data = JSON.parse(r.stdout);
  const programs = data.basic?.here ? data.basic.programs.filter((p) => p.enabled && p.program) : [];
  return { programs, project: data.project ?? folder };
}

export class BasicPrograms {
  async refreshQuota(quota) {
    const folder = currentFolder();
    if (!folder || (folder === this.folder && this.project && !this.programs.some((p) => p.program === "grok"))) return;
    try {
      const { programs, project } = await programsAt(folder);
      if (folder === currentFolder() && programs.some((p) => p.program === "grok")) await quota.refresh(project);
    } catch (e) {
      // Without chain there are no basic agents to measure: nothing failed.
      if (folder === currentFolder() && !e.chain?.missing) await quota.failed("не удалось проверить аккаунты проекта");
    }
  }

  rows(cx) {
    if (checking()) return [];
    const folder = currentFolder();
    if (folder !== this.folder) {
      this.folder = folder;
      this.programs = [];
      this.project = null;
      this.request = null;
      this.nextRead = 0;
    }
    const now = Date.now();
    if (folder && now >= this.nextRead) {
      this.nextRead = now + 60_000;
      const request = this.request = {};
      cx.spawn(async (cx) => {
        await cx.sleep(0);
        if (request !== this.request || folder !== this.folder) return;
        let result;
        try { result = await programsAt(folder); } catch { return; }
        if (request !== this.request || folder !== this.folder) return;
        this.programs = result.programs;
        this.project = result.project;
        cx.notify();
      });
    }
    return this.programs ?? [];
  }
}
