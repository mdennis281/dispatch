/**
 * Single reads that refresh a row of the right panel, which shows one project at
 * a time. They go to GitHub and can take seconds, so each looks at which project
 * is open before it writes: PRs are matched by number, and numbers repeat across
 * repos, so a late answer replaced a PR of the project the human had moved on to.
 */
import { api } from "../lib/api.js";
import { usePanels } from "./panels.js";
import { useProjects } from "./projects.js";

const onScreen = (projectId: string) => useProjects.getState().activeProjectId === projectId;

/** One PR's live detail: check rollup, review decision, threads, comment count. */
export async function refreshPr(projectId: string, prNumber: number): Promise<void> {
  const detail = await api.github.prDetail(projectId, prNumber);
  if (detail && onScreen(projectId)) usePanels.getState().upsertPr(detail);
}

/** The latest Actions runs, folded into the ones already listed. */
export async function refreshRuns(projectId: string): Promise<void> {
  const runs = await api.github.runs(projectId, { limit: 20 });
  if (!onScreen(projectId)) return;
  for (const run of runs) usePanels.getState().upsertRun(run);
}
