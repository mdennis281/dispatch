import type { StateDb } from "../store/db.js";

/**
 * A project's newest ledger row whatever its age, 0 when it has none.
 *
 * For callers whose window may not reach back that far. One seek on the
 * `metric_project` index. It reads only what is on disk, so flush the metrics
 * buffer first (`MetricsService.projectRollup` does).
 */
export function lastEventAt(db: StateDb, projectId: string): number {
  const row = db
    .prepare("SELECT MAX(ts) AS last FROM metric WHERE project_id = ?")
    .get(projectId) as { last: number | null } | undefined;
  return row?.last ?? 0;
}
