/**
 * The PR catalog: one tracked row per pull request, who is reviewing it, and
 * what Dispatch's own reviewer has done on it.
 */
import * as z from "zod";
import { CheckRunSchema, ReviewDecisionSchema, ReviewThreadSchema } from "./pull-requests.js";

/**
 * What ONE reviewer is actually doing right now.
 *
 * The terminal three (`approved` / `changes_requested` / `commented`) were the
 * only states this app could see, because they're the only ones REST exposes —
 * and they cannot answer the question that matters while you wait: has the
 * reviewer STARTED? `in_progress` is that answer. GitHub represents a review
 * that has been begun but not submitted as a `PENDING` PullRequestReview, and
 * the GraphQL API returns another author's PENDING review where
 * `GET /pulls/{n}/reviews` omits it entirely. That PENDING row is precisely the
 * "Copilot is reviewing…" spinner on the PR page.
 *
 * `requested` is the weaker claim: on the hook, nothing begun that we can see.
 */
export const PrReviewerStateSchema = z.enum([
  "requested",
  "in_progress",
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
]);
export type PrReviewerState = z.infer<typeof PrReviewerStateSchema>;

/** What KIND of account a reviewer is — bots are reviewers here, not an edge case. */
export const PrReviewerKindSchema = z.enum(["user", "bot", "team", "mannequin"]);
export type PrReviewerKind = z.infer<typeof PrReviewerKindSchema>;

/** One reviewer on a PR, and where they've got to. */
export const PrReviewerSchema = z.object({
  login: z.string(),
  kind: PrReviewerKindSchema.default("user"),
  state: PrReviewerStateSchema,
  /** ISO timestamp of their latest SUBMITTED review, when they have one. */
  submittedAt: z.string().optional(),
  /**
   * They reviewed a commit that is no longer this PR's head — so their verdict
   * is about code you have since replaced. Distinct from having no review at
   * all, and the difference decides whether re-requesting them is warranted.
   */
  stale: z.boolean().optional(),
});
export type PrReviewer = z.infer<typeof PrReviewerSchema>;

/**
 * A tracked pull request — the third catalog, beside worktrees and terminals.
 *
 * Keyed `owner/repo#number` rather than by number alone: PR numbers restart at 1
 * per repository, and a store keyed on the bare number let one project's PR #7
 * overwrite another's (the exact hazard `ProjectPRsView` documents as its reason
 * for refusing to fold `pr-update` in at all).
 *
 * This holds LIVE STATE, continuously tracked, which is what separates it from
 * everything that came before: `Chat.prs` records only that a chat owns a PR,
 * and the old project overlay re-fetched from `gh` on every open and kept
 * nothing. `Chat.prs` remains the ownership pointer — `chatId` here is copied
 * FROM it — so the settled-PR green dot keeps reading the record it always has.
 */
export const PrSnapshotSchema = z.object({
  /** `owner/repo#number` — the primary key. */
  key: z.string(),
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  title: z.string().default(""),
  branch: z.string().default(""),
  baseBranch: z.string().default(""),
  state: z.enum(["open", "closed", "merged"]).default("open"),
  isDraft: z.boolean().default(false),
  author: z.string().optional(),
  labels: z.array(z.string()).default([]),
  /** Parked by a hold label (see `isHeldByLabel`) — precomputed for the roster. */
  hold: z.boolean().default(false),
  /**
   * false = MERGE CONFLICTS. null = GitHub hasn't computed it yet, which it
   * reports as `UNKNOWN` on a PR it has only just been asked about — treating
   * that as "conflicted" would flag half the PRs opened in the last minute.
   */
  mergeable: z.boolean().nullable().default(null),
  mergeStateStatus: z.string().optional(),
  reviewDecision: ReviewDecisionSchema.nullable().default(null),
  reviewers: z.array(PrReviewerSchema).default([]),
  threads: z.array(ReviewThreadSchema).default([]),
  checks: z.array(CheckRunSchema).default([]),
  /** Issue-comment count (review threads are counted separately, in `threads`). */
  commentCount: z.number().int().optional(),
  /** Head sha, so a reviewer's verdict can be dated against the current code. */
  headRefOid: z.string().optional(),
  /** Diff size. What "how big is this change" means without opening GitHub. */
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  changedFiles: z.number().int().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  mergedAt: z.string().optional(),
  closedAt: z.string().optional(),

});
export type PrSnapshot = z.infer<typeof PrSnapshotSchema>;

/**
 * What Dispatch's own reviewer has been asked for on a PR, and what it has done.
 *
 * This is the "review requested" fact, held HERE rather than read live off
 * GitHub, because it has two sources that must look identical downstream: a
 * configured machine account appearing in GitHub's own reviewer queue, and a
 * local request recorded when no such account exists (see
 * `WorkflowReviewAgentConfigSchema`). The trigger reads one field either way.
 *
 * `reviewedSha` is the dedup, and it is a SHA rather than a flag on purpose: a
 * review is only spent on the code it read, so a push re-arms it while a
 * re-request on unchanged code does not. `rounds` is the backstop for the case
 * that defeats — an author who keeps pushing and re-requesting forever.
 */
export const PrReviewAgentStateSchema = z.object({
  /** Head sha a review was requested at and not yet served. */
  requestedSha: z.string().optional(),
  requestedAt: z.number().int().optional(),
  /** Who asked — a chat id, or the login found in GitHub's queue. */
  requestedBy: z.string().optional(),
  /** Head sha the last spawned review actually covered. */
  reviewedSha: z.string().optional(),
  /**
   * When the round was CLAIMED — not when a review landed. The lease is taken
   * before the reviewer chat exists (see `PrRegistry.claimReviewAgent`), so this
   * moves the instant the sweep decides to review and says nothing about whether
   * anything came of it. {@link postedAt} is the completion signal.
   */
  reviewedAt: z.number().int().optional(),
  /** The chat doing (or last to do) the review, so the row can link to it. */
  chatId: z.string().optional(),
  /** Reviews spawned for this PR — capped by `workflow.pr.reviewAgent.maxRounds`. */
  rounds: z.number().int().default(0),
  /**
   * When the reviewer actually POSTED its review, set from `post_review`
   * succeeding and cleared by the next claim.
   *
   * Added because there was no honest way to tell a review that is still running
   * from one that finished: `reviewedAt` is claim time, so a row carrying it is
   * equally a reviewer three minutes into reading the diff and one that filed
   * its findings an hour ago. The gap between `reviewedAt` and this is exactly
   * the in-flight window, and it is the only state in which "nothing has
   * appeared on the PR yet" is expected rather than a failure.
   */
  postedAt: z.number().int().optional(),
  /** Inline findings the last posted review left, so a round can say what it cost. */
  findings: z.number().int().optional(),
  /**
   * The verdict GitHub actually accepted for the last posted review.
   *
   * Worth keeping separately from the PR's own `reviewDecision` because in
   * self-review mode GitHub refuses a verdict on your own pull request and
   * downgrades it to a plain comment — so `reviewDecision` stays null however
   * blocking the findings were, and this is the only record that the reviewer
   * tried to block.
   */
  postedEvent: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]).optional(),
  /**
   * The round cap in force, mirrored onto the row.
   *
   * `workflow.pr.reviewAgent.maxRounds` is per-project config the PR catalog
   * never sees, and a bare `rounds: 3` is indistinguishable from three of three
   * (the reviewer is done, permanently) and three of eight (another is coming).
   * Without this the cap is a silent stop.
   */
  maxRounds: z.number().int().optional(),
  /**
   * Rounds granted on THIS PR beyond the project's cap, by `request_review`'s
   * `extraRounds` override. The effective cap is `maxRounds + extraRounds`.
   *
   * A separate field rather than a bigger {@link maxRounds}, because
   * `maxRounds` is not the row's to keep: `notePolicy` rewrites it from
   * `workflow.pr.reviewAgent.maxRounds` on EVERY sweep pass, and
   * `claimReviewAgent` is handed the same config value by the sweep. A raise
   * written into `maxRounds` was therefore erased within ~90 seconds and could
   * never permit a claim — the override bought nothing and left the row worse
   * than a refusal would have, with a request armed at a head no claim would
   * ever serve. Held apart, the policy and the per-PR grant stop overwriting
   * each other.
   */
  extraRounds: z.number().int().optional(),
  /**
   * Why Dispatch's reviewer will not run for this PR at all.
   *
   * From `resolveReviewer`'s `problem`: a project that asks to review as a
   * dedicated account with no credential configured gets a DISABLED reviewer,
   * not one downgraded to self-review. That used to surface as a single
   * transient bus notice — miss the toast and the reviewer is simply, silently
   * not running. Held on the row it survives a reload and sits on the PRs it is
   * costing, which is where somebody wonders about it.
   */
  problem: z.string().optional(),
  /**
   * GitHub's own refusal, the last time Dispatch tried to put the reviewer into
   * THIS PR's review queue.
   *
   * Separate from {@link problem} because the two have different owners and
   * different lifetimes. `problem` is the project's identity failing to resolve,
   * and the sweep rewrites it from `resolveReviewer` on every pass — so a
   * per-PR fact parked there would be erased within 90 seconds. This is written
   * once, at the moment a request is refused, and cleared when the reviewer is
   * next seen in the queue.
   *
   * The refusal it was built for: a `dedicated` reviewer that is not a
   * collaborator on the repository gets
   * *"422 Reviews may only be requested from collaborators"*. In dedicated mode
   * that queue entry is the ONLY trigger for a review — nothing records a local
   * request, deliberately, so that one account cannot fire two triggers — which
   * makes the refusal permanent and total: no review will ever start on that PR.
   * It was reported once, as a warning line in a `create_pr` result, and then
   * lost the moment the transcript scrolled. Every PR that reviewer never looked
   * at afterwards was indistinguishable from a project with no reviewer at all.
   */
  requestError: z.string().optional(),
  /**
   * What each EARLIER round posted, keyed by its reviewer chat — newest last,
   * capped at {@link PR_REVIEW_PAST_ROUNDS_CAP}.
   *
   * {@link postedAt}/{@link findings}/{@link postedEvent} describe the current
   * round only, and the next claim clears them. Before this, the sidebar row for
   * every reviewer but the newest fell back to its run status — a PR reviewed
   * five times showed "1 comment" on one row and "Idle" on four that had each
   * filed findings. Archived at claim time, so a round that never posted leaves
   * nothing here rather than a fabricated "no comments".
   *
   * Optional: rows written before this field existed parse unchanged, and their
   * earlier rounds simply keep falling back to status — that history was already
   * overwritten and cannot be recovered.
   */
  pastRounds: z
    .array(
      z.object({
        chatId: z.string(),
        postedAt: z.number().int(),
        findings: z.number().int().optional(),
        postedEvent: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]).optional(),
      }),
    )
    .optional(),
});
export type PrReviewAgentState = z.infer<typeof PrReviewAgentStateSchema>;
/** How many archived rounds a PR row keeps — well past any sane `maxRounds`. */
export const PR_REVIEW_PAST_ROUNDS_CAP = 20;

/**
 * A tracked PR's registry row: everything {@link PrSnapshotSchema} shows, plus
 * the bookkeeping that keeps it current.
 *
 * The split exists because the snapshot travels somewhere the row does not — a
 * PR tool FREEZES one into its result so the transcript stays a record of what
 * happened, rather than silently re-reading as today's state when you scroll
 * back to it a week later. Cadence counters have no business in that copy.
 */
export const PrRecordSchema = PrSnapshotSchema.extend({
  /* --- registry scope (RegistryScoped) --- */
  projectId: z.string().optional(),
  /**
   * The chat that owns this PR, from its `Chat.prs`. Absent = nobody in Dispatch
   * opened it — a human's PR, a bot's. Shown as "unattributed", exactly like a
   * worktree that appeared from outside: a visible, fixable state rather than an
   * invisible one.
   */
  chatId: z.string().optional(),

  /* --- tracking bookkeeping --- */
  firstSeenAt: z.number().int(),
  /** Last completed poll, epoch ms. 0 = created from a ref, never polled yet. */
  lastPolledAt: z.number().int().default(0),
  /** Last poll at which any tracked field actually CHANGED — the recency stamp. */
  lastChangedAt: z.number().int(),
  /** Earliest epoch ms the sweep should poll this row again (adaptive cadence). */
  nextPollAt: z.number().int().default(0),
  /** Consecutive polls that changed nothing — drives the backoff ladder. */
  quietPolls: z.number().int().default(0),
  /**
   * An agent is ACTIVELY watching this PR until this epoch-ms instant.
   *
   * `watch_pr` bumps it on every poll. While it holds, the sweep drops to its
   * fastest cadence: an agent blocked on a PR is the one moment where a minute
   * of staleness is a minute of a human's chat sitting idle, and it is also the
   * moment the poll is cheapest to justify — somebody is waiting on the answer.
   */
  watchedUntil: z.number().int().default(0),
  /**
   * Why the last poll failed. Kept ON the row rather than dropping it: a stale
   * row that says why it's stale is honest; one that silently keeps showing
   * five-minute-old state as current is not.
   */
  pollError: z.string().optional(),
  /**
   * Dispatch's own reviewer, on this PR: what it was asked for, what it has
   * done, and what is stopping it. Absent = nobody asked and nothing is in the
   * way. On the RECORD rather than the snapshot because it is bookkeeping: a
   * tool result frozen into a transcript should say what the PR looked like,
   * not carry a counter that keeps moving.
   */
  reviewAgent: PrReviewAgentStateSchema.optional(),
});
export type PrRecord = z.infer<typeof PrRecordSchema>;

/** Compose the registry key. The one place the `repo#number` shape is spelled. */
export function prRecordKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/**
 * Read a registry key back apart — the inverse of {@link prRecordKey}, and here
 * so the shape stays spelled in exactly one place.
 *
 * `lastIndexOf` because a repository name can't contain `#` but a future scoped
 * one might; the number is always the tail. Returns null rather than a partial
 * result, so a caller can't half-trust it.
 */
export function parsePrRecordKey(key: string): { repo: string; number: number } | null {
  const at = key.lastIndexOf("#");
  if (at <= 0) return null;
  const number = Number(key.slice(at + 1));
  return Number.isInteger(number) && number > 0 ? { repo: key.slice(0, at), number } : null;
}
