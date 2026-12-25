/**
 * A tracked pull request as a client holds it: one row of `GET /api/prs`.
 *
 * The catalog never drops a PR. On an install with 3,639 of them the list came to
 * 14.5 MB, 6.5 MB of which was review threads no screen draws, because they are
 * resolved or about gone code. So a row leaves out what nothing shows. A screen that
 * needs one of these fields has to have it sent again, and {@link PrRosterRow} not
 * having it is what says so.
 *
 * The checks of a settled PR were half of what was left, and show only in a card
 * somebody opens. That card asks for them: `GET /api/prs/checks?key=`.
 */
import type { CheckRun, PrRecord, PrReviewAgentState, PrReviewer, ReviewThread } from "./domain.js";

const UNSENT = [
  "firstSeenAt", "lastPolledAt", "nextPollAt", "quietPolls", "watchedUntil",
  "createdAt", "updatedAt", "mergedAt", "closedAt", "commentCount", "mergeStateStatus",
] as const satisfies readonly (keyof PrRecord)[];

/** How many rows one `GET /api/prs/rows` may name. */
export const PR_ROWS_MAX = 50;

/** A `pr-record-update` carries the full record, which is one of these too. */
export type PrRosterRow = Omit<PrRecord, (typeof UNSENT)[number] | "checks" | "reviewers" | "reviewAgent"> & {
  /** Absent = not sent, on a merged or closed PR. Empty = it has none. */
  checks?: CheckRun[];
  reviewers: Omit<PrReviewer, "submittedAt">[];
  reviewAgent?: Omit<PrReviewAgentState, "requestedBy">;
};

/** Unresolved = open AND not outdated. An outdated thread is about gone code. */
export function unresolvedThreads(threads: readonly ReviewThread[]): ReviewThread[] {
  return threads.filter((t) => !t.isResolved && !t.isOutdated);
}

/** A copy of what a client is sent; the record keeps everything. */
export function prRosterRow(record: PrRecord): PrRosterRow {
  const row: PrRosterRow & Partial<PrRecord> = {
    ...record,
    threads: unresolvedThreads(record.threads),
    reviewers: record.reviewers.map((reviewer) => ({ ...reviewer, submittedAt: undefined })),
    ...(record.reviewAgent ? { reviewAgent: { ...record.reviewAgent, requestedBy: undefined } } : {}),
  };
  for (const field of UNSENT) delete row[field];
  if (record.state !== "open" && record.checks.length > 0) delete row.checks;
  return row;
}
