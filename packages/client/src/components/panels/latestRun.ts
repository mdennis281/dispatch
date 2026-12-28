import type { WorkflowRun, WorkflowWithLastRun } from "@dispatch/shared";

/**
 * A workflow's latest run, going by the list this section read and by the run
 * store, which `workflow-update` keeps current. The list alone said "in progress"
 * until somebody pressed Refresh.
 */
export function latestRun({ workflow, lastRun }: WorkflowWithLastRun, runs: readonly WorkflowRun[]): WorkflowRun | null {
  let latest = lastRun;
  for (const run of runs) {
    if (run.workflowId !== workflow.id) continue;
    // Run ids only go up, and a re-run keeps its id. Either side can be the older
    // reading of one run, and GitHub's times are ISO, so they compare as text.
    const newer = !latest || run.id > latest.id
      || (run.id === latest.id && (run.updatedAt ?? "") >= (latest.updatedAt ?? ""));
    if (newer) latest = run;
  }
  return latest;
}
