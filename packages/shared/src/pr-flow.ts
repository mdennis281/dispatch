/**
 * PR flow — how long a pull request takes from the start of its work to its
 * merge, and which stage of the way the time went to.
 *
 * The span ledger can say agents spent nine hours in shells this week; it cannot
 * say whether CHANGES are landing more slowly, or where. That is a question
 * about one PR at a time, so this measures each merged PR as a row of
 * milestones and reads the stages off the gaps between them.
 *
 * All of it is WALL CLOCK, including nights and time spent waiting on a person.
 * A stage that is slow because nobody was looking is still a slow stage.
 */
import * as z from "zod";
import { MetricBucketSchema } from "./metrics.js";

/** The stages in the order a PR goes through them. */
export const PR_STAGES = ["explore", "edit", "submit", "review", "rework", "land"] as const;
export const PrStageSchema = z.enum(PR_STAGES);
export type PrStage = z.infer<typeof PrStageSchema>;

export const PR_STAGE_LABELS: Record<PrStage, string> = {
  explore: "Explore",
  edit: "Edit",
  submit: "Commit to PR",
  review: "Wait for review",
  rework: "Fixes and CI",
  land: "Wait to merge",
};

/** What each stage runs from and to — the page says it beside the number. */
export const PR_STAGE_HINTS: Record<PrStage, string> = {
  explore: "Work starts → first edit",
  edit: "First edit → first commit",
  submit: "First commit → PR opened",
  review: "PR opened → first review",
  rework: "First review → last push and its checks done",
  land: "Ready → merged",
};

/** Epoch-ms instants for one PR. Null = nothing recorded it, never "zero". */
export interface PrMilestones {
  startedAt: number | null;
  editedAt: number | null;
  committedAt: number | null;
  openedAt: number;
  reviewedAt: number | null;
  /** The last push and its checks are both done. */
  readyAt: number | null;
  mergedAt: number;
}

export type PrStageDurations = Record<PrStage, number | null>;

/**
 * Milestones → stage lengths that ADD UP to started → merged.
 *
 * Two rules make that hold:
 *   - A milestone never precedes the one before it. A first review that landed
 *     after the last push leaves nothing to rework, not a negative stage.
 *   - A stage whose END was never recorded is null, and its time belongs to the
 *     next stage that has one. Null rather than 0, so an unreviewed PR does not
 *     drag the average review wait down.
 */
export function stageDurations(m: PrMilestones): PrStageDurations {
  const ends: Record<PrStage, number | null> = {
    explore: m.editedAt,
    edit: m.committedAt,
    submit: m.openedAt,
    review: m.reviewedAt,
    rework: m.readyAt,
    land: m.mergedAt,
  };
  const out = {} as PrStageDurations;
  let at = m.startedAt;
  for (const stage of PR_STAGES) {
    const end = ends[stage];
    if (end === null) {
      out[stage] = null;
      continue;
    }
    // Without a start there is nothing to measure FROM, but the milestone still
    // starts the next stage.
    out[stage] = at === null ? null : Math.max(0, Math.min(end, m.mergedAt) - at);
    at = at === null ? end : Math.max(at, Math.min(end, m.mergedAt));
  }
  return out;
}

/* ------------------------------------------------------------------ query */

/** How a set of PRs becomes one number. */
export const PrFlowStatSchema = z.enum(["average", "median", "p90"]);
export type PrFlowStat = z.infer<typeof PrFlowStatSchema>;

export const PR_FLOW_STAT_LABELS: Record<PrFlowStat, string> = {
  average: "Average",
  median: "Median",
  p90: "90th percentile",
};

export const PrFlowQuerySchema = z.object({
  from: z.number().int().optional(),
  to: z.number().int().optional(),
  /** Empty or absent = every project. */
  projectIds: z.array(z.string()).optional(),
  bucket: MetricBucketSchema.default("auto"),
  stat: PrFlowStatSchema.default("median"),
});
export type PrFlowQuery = z.infer<typeof PrFlowQuerySchema>;
export type PrFlowQueryInput = z.input<typeof PrFlowQuerySchema>;

/** One duration summarised over a set of PRs. Null when none of them had it. */
export interface PrFlowSummary {
  /** PRs that recorded it. */
  n: number;
  average: number | null;
  median: number | null;
  p90: number | null;
}

/** One merged PR. */
export interface PrFlowRow {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  projectId: string | null;
  chatId: string | null;
  mergedAt: number;
  /** Start → merged. Null when no transcript said when the work began. */
  totalMs: number | null;
  stages: PrStageDurations;
}

export interface PrFlowReport {
  bucket: "hour" | "day" | "week" | "month";
  /** The time actually covered: the window asked for, but never starting before
   *  the first measured PR. Rates divide by this, or time nobody was measuring
   *  would count as time nothing merged. */
  from: number;
  to: number;
  /** Bucket starts over the whole of `from`..`to`, ascending, quiet ones
   *  included. A PR counts where it MERGED. */
  buckets: number[];
  /** The chosen stat per stage per bucket. Null = no PR to measure. */
  stages: { stage: PrStage; values: (number | null)[] }[];
  /** The chosen stat of start → merged, per bucket. */
  totals: (number | null)[];
  /** PRs merged per bucket. */
  merged: number[];
  /** The whole window, against the equally long window before it. */
  summary: {
    total: PrFlowSummary;
    previousTotal: PrFlowSummary;
    toOpen: PrFlowSummary;
    previousToOpen: PrFlowSummary;
    stages: Record<PrStage, { current: PrFlowSummary; previous: PrFlowSummary }>;
    merged: number;
    previousMerged: number;
  };
  /** The longest start → merged in the window, slowest first. */
  slowest: PrFlowRow[];
  /** Projects with a merged PR in the window (ignoring the project filter). */
  projects: { value: string; count: number }[];
  /** Merged PRs measured so far, and how many are still to come. */
  measured: number;
  pending: number;
  /** PRs GitHub gave no answer for. Not in `pending`: they are retried later,
   *  and may never be readable (a deleted repo). */
  unanswered: number;
  oldest: number | null;
}
