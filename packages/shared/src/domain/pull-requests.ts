/**
 * A pull request as GitHub describes it: the reference a chat keeps, its checks
 * and review threads, and the full view GitHubService produces.
 *
 * The row the PR catalog tracks is built from these, in `pr-registry.ts`.
 */
import * as z from "zod";

/** Lightweight PR reference persisted on a chat. */
export const PRRefSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  branch: z.string(),
  /** "owner/repo" if known. */
  repo: z.string().optional(),
  title: z.string().optional(),
  state: z.enum(["open", "closed", "merged"]).optional(),
  /**
   * When this PR was observed to reach `merged`/`closed`, epoch ms. Persisted so
   * the "PR done" dot survives a server restart or a page reload — it used to
   * live only on the in-memory session and was lost by both.
   */
  settledAt: z.number().int().optional(),
});
export type PRRef = z.infer<typeof PRRefSchema>;

/** A single CI check / status on a PR — one JOB, not one workflow. */
export const CheckRunSchema = z.object({
  name: z.string(),
  /**
   * The workflow this job belongs to, when GitHub reports one. Present so a CI
   * breakdown can GROUP jobs the way the Actions tab does — "3 jobs of `ci.yml`"
   * is a sentence a human can act on; three unrelated-looking names is not.
   */
  workflowName: z.string().optional(),
  /** ISO timestamps, when known — a job's duration is what tells you it hung. */
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  status: z.enum(["queued", "in_progress", "completed"]),
  conclusion: z
    .enum([
      "success",
      "failure",
      "neutral",
      "cancelled",
      "skipped",
      "timed_out",
      "action_required",
      "stale",
    ])
    .nullable()
    .optional(),
  url: z.string().optional(),
});
export type CheckRun = z.infer<typeof CheckRunSchema>;

/** A PR's aggregate review decision (GitHub `reviewDecision`). */
export const ReviewDecisionSchema = z.enum([
  "approved",
  "changes_requested",
  "review_required",
]);
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>;

/** A GitHub review thread (for resolve tracking). */
export const ReviewThreadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean().optional(),
  path: z.string().optional(),
  line: z.number().int().nullable().optional(),
  author: z.string().optional(),
  body: z.string().optional(),
  /** Deep link to the first comment, so a row in the PR catalog is clickable. */
  url: z.string().optional(),
  /** ISO timestamp of the first comment — drives "newest comment" ordering. */
  createdAt: z.string().optional(),
});
export type ReviewThread = z.infer<typeof ReviewThreadSchema>;

/** Rich runtime PR view produced by GitHubService. */
export const PRInfoSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  title: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  branch: z.string(),
  baseBranch: z.string(),
  isDraft: z.boolean(),
  repo: z.string().optional(),
  author: z.string().optional(),
  body: z.string().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeStateStatus: z.string().optional(),
  /** Aggregate review decision (null = none yet). */
  reviewDecision: ReviewDecisionSchema.nullable().optional(),
  labels: z.array(z.string()).optional(),
  checks: z.array(CheckRunSchema).default([]),
  reviewThreads: z.array(ReviewThreadSchema).optional(),
  /** Count of issue-comments on the PR (from a list/detail fetch). */
  commentCount: z.number().int().optional(),
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  updatedAt: z.string().optional(),
  createdAt: z.string().optional(),
});
export type PRInfo = z.infer<typeof PRInfoSchema>;
