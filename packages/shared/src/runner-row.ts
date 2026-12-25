/**
 * A sub-app run as a client holds it: one row of `GET /api/runners`.
 *
 * Every client reads that list whole on each connect, and a run's record outlives
 * its process, so the list only grows: 2,565 runs came to 1.06 MB. A row leaves
 * out what no screen shows.
 */
import type { RunnerInstance } from "./domain.js";

/** A `runner-update` carries the full record, which is one of these too. */
export type RunnerRow = Omit<
  RunnerInstance,
  "endedAt" | "ports" | "kind" | "composeDir" | "composeFile" | "owner" | "adopted"
>;

export function runnerRow(run: RunnerInstance): RunnerRow {
  const { endedAt, ports, kind, composeDir, composeFile, owner, adopted, exitCode, exitSignal, ...row } = run;
  // How a run ended is only ever shown for one that crashed.
  return run.status === "crashed" ? { ...row, exitCode, exitSignal } : row;
}
