/**
 * What the PR tools share: the GitHub and PR-catalog surfaces they are bound to,
 * and the result shape the transcript draws a card from. The tools themselves are
 * pr-watch-tool.ts, pr-review-tools.ts, pr-create-tool.ts and pr-approve-tool.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  encodePrToolPayload,
  type CheckRun,
  type PrReviewAgentState,
  type PrSnapshot,
  type PrToolKind,
  type PrToolOutcome,
  type ReviewThread,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";

/**
 * Check conclusions that count as a FAILING check for `watch_pr` and for the
 * background watcher (`pr-review-watcher.ts`) — the ones an
 * agent must react to (a red build, a required check it must satisfy). `neutral`,
 * `skipped`, and `success` are not actionable.
 */
export const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "action_required",
  "cancelled",
  "stale",
]);

/** Merge/close-state view of a PR the `watch_pr` tool polls on. */
export interface PrPollResult {
  number: number;
  state: "open" | "closed" | "merged";
  merged: boolean;
  mergedAt?: string;
}

/**
 * ONE poll of a PR: its merge/close state plus every signal the watch reacts to,
 * read together.
 *
 * They travel together because they are now READ together — one GraphQL query
 * rather than the five `gh` subprocess spawns this tool used to make per poll
 * (see `GitHubService.pollPrState`). The same body feeds the background sweep
 * and the PR catalog, so the app and the agent can no longer hold different
 * beliefs about the same pull request.
 *
 * The three signal fields stay INDEPENDENTLY nullable even though the real
 * binding always fills them in. `null` means "this poll carried no read of that
 * signal", which is a different claim from an empty array — an empty check list
 * is what makes `no-checks` honest, and an empty reviewer queue is what makes
 * `review-stalled` fire. Collapsing the two would turn a failed read into a
 * confident false alarm, which is the exact bug the review-queue code exists to
 * prevent.
 */
export interface PrWatchSnapshot extends PrPollResult {
  /* Structurally a subset of `GitHubService`'s PrPollSnapshot; kept separate so
     this module stays decoupled from that service, as the rest of it is. */
  checks: CheckRun[] | null;
  threads: ReviewThread[] | null;
  review: {
    requested: string[];
    reported: Array<{ author: string; state: string }>;
    /**
     * Every review ever submitted by somebody other than the author. Optional
     * because older bindings and test doubles predate it; a consumer asking
     * "has anybody reviewed" must prefer it and fall back to `reported`, which
     * is `latestReviews` and goes empty under supersede-on-re-request.
     */
    everReported?: Array<{ author: string; state: string }>;
  } | null;
}

/**
 * What a submitted review actually became.
 *
 * `event` is reported back because it may not be the one that was asked for:
 * GitHub refuses `REQUEST_CHANGES` on your own pull request, and Dispatch posts
 * under the human's own token unless a machine account is configured — so a
 * downgrade to `COMMENT` is the ordinary case, not an error. It is surfaced
 * rather than swallowed because the agent asked to block a merge and did not.
 */
export interface SubmitReviewOutcome {
  posted: boolean;
  url?: string;
  event?: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
  /** Findings GitHub would not attach to a line, folded into the summary instead. */
  droppedComments?: number;
  error?: string;
}

/**
 * A Copilot premium-request budget, as the empty-queue explainer reads it.
 *
 * Structural rather than imported from `github.js`, like every other GitHub
 * shape in this file — see {@link ManagerMcpGitHub}. `exhausted` is the only
 * required field because it is the only one the explanation cannot omit; the
 * numbers are there to make the sentence concrete when they are available.
 */
export interface CopilotQuotaFacts {
  entitlement?: number;
  used?: number;
  resetDate?: string;
  exhausted: boolean;
}

/**
 * The narrow GitHub surface the manager MCP needs to watch a PR — already bound
 * to this session's default repo (its worktree cwd, else the project root) by
 * the broker. `repo` is an optional `owner/name` override.
 *
 * `pollPrState` null = no snapshot could be produced (unknown PR, unresolvable
 * repo, gh/GraphQL failure) and ENDS the watch as an error — the same contract
 * the merge-state read has always had, now covering the whole poll because the
 * whole poll is one call. Omitted from the ctx → the `watch_pr` tool isn't
 * offered.
 */
export interface ManagerMcpGitHub {
  pollPrState(prNumber: number, repo?: string): Promise<PrWatchSnapshot | null>;
  /** Put reviewers back on the hook. Omitted → the `request_review` tool isn't offered. */
  requestReviewers?(
    prNumber: number,
    reviewers: readonly string[],
    repo?: string,
  ): Promise<{ requested: string[]; failed: Array<{ reviewer: string; error: string }> }>;
  /** Reply in a review thread. Paired with `resolveThread` by `resolve_thread`. */
  replyToThread?(threadId: string, body: string): Promise<void>;
  /** Mark a review thread resolved. Omitted → the `resolve_thread` tool isn't offered. */
  resolveThread?(threadId: string): Promise<{
    dismissedReviews: number;
    dismissalError?: string;
  }>;
  /**
   * Submit a review — verdict, summary, inline comments. Omitted → the
   * `post_review` tool isn't offered, which is how it stays absent on every
   * project that has not configured a Dispatch reviewer.
   */
  submitReview?(
    prNumber: number,
    input: {
      event: "COMMENT" | "REQUEST_CHANGES";
      body: string;
      comments?: ReadonlyArray<{
        path: string;
        line: number;
        startLine?: number;
        side?: "LEFT" | "RIGHT";
        body: string;
      }>;
      commitId?: string;
    },
    repo?: string,
  ): Promise<SubmitReviewOutcome>;
  /**
   * Ask Dispatch's OWN reviewer to look at a PR.
   *
   * Bound only where the project configures a review agent with no GitHub login
   * — the mode where there is no account to put in GitHub's reviewer queue, so
   * the request is recorded on the PR's registry row instead and the background
   * sweep spawns off it. `request_review` calls this ALONGSIDE the GitHub
   * request rather than instead of it, because a project can genuinely want
   * both: a bot on GitHub and a reviewer here.
   */
  requestReviewAgent?(prNumber: number, repo?: string): Promise<{ ok: boolean; detail: string }>;
  /**
   * The reviewers this project asks for (`workflow.pr.reviewers`), so
   * `request_review` has a default and the stalled-queue report can name them.
   */
  defaultReviewers?: readonly string[];
  /**
   * The GitHub login Dispatch's OWN reviewer posts as, when the project uses a
   * dedicated account. Absent in self-review mode, where the reviewer has no
   * account and is asked through {@link requestReviewAgent} instead.
   *
   * `request_review` needs it to tell its own spent reviewer apart from every
   * other name on the list. Without it the spent-cap refusal aborted the whole
   * tool, so `request_review({ reviewers: ["alice"] })` on a project whose
   * Dispatch reviewer was done reported success and never queued alice.
   */
  reviewAgentLogin?: string;
  /**
   * The account's Copilot premium-request budget — asked ONLY when a Copilot
   * reviewer has already been seen vanishing from the queue, to say whether the
   * budget is why. Best-effort and undocumented upstream; null means "couldn't
   * tell", never "fine". See `GitHubService.copilotQuota`.
   */
  copilotQuota?(): Promise<CopilotQuotaFacts | null>;
  /**
   * Report that the watched PR has MERGED. Most merges here are performed by the
   * repo's auto-merge job rather than by us, so `watch_pr` observing the terminal
   * state is the only moment the manager learns about them — and it's what lets
   * the primary checkout follow the trunk afterwards.
   */
  notePrMerged?(): void;
}

/**
 * The PR catalog, as the manager tools need it.
 *
 * Deliberately narrow and deliberately best-effort: a tool's job is to open,
 * watch or land a pull request, and it must not fail because the catalog could
 * not be read. No method rejects (`recordingCatalog` logs a fault and answers
 * null), and every caller treats null as "no card, just prose".
 */
export interface ManagerMcpPrRegistry {
  /** The PR as the catalog currently has it. */
  snapshot(prNumber: number, repo?: string): Promise<PrSnapshot | null>;
  /** Poll GitHub NOW, record it, and return the fresh snapshot. */
  refresh(prNumber: number, repo?: string): Promise<PrSnapshot | null>;
  /**
   * Report that an agent is blocked on this PR, which puts the background sweep
   * on its fast cadence. Called on every `watch_pr` poll — the window lapses on
   * its own, so a watch that dies with its session costs nothing.
   */
  noteWatched(prNumber: number, repo?: string): Promise<void>;
  /**
   * Poll and record the PR that owns this review THREAD.
   *
   * `resolve_thread` knows a thread id and nothing else — nobody asks the agent
   * which PR it belongs to. The catalog already holds every tracked PR's
   * threads, so it can answer, and that is what turns a resolve from an opaque
   * node id into a card about a pull request.
   */
  refreshByThread(threadId: string): Promise<PrSnapshot | null>;
  /**
   * The same lookup WITHOUT polling GitHub — for the paths that failed, or that
   * deliberately changed nothing. A card is still worth showing there; a GitHub
   * call to draw it is not.
   */
  snapshotByThread(threadId: string): Promise<PrSnapshot | null>;
  /**
   * Dispatch's own reviewer on this PR — the block `PrSnapshot` deliberately
   * omits, because it is bookkeeping rather than a picture of the PR.
   *
   * `watch_pr` needs it because the reviewer's round cap is a stop that GitHub
   * cannot see: the queue can hold a request that nothing will ever serve, so
   * every GitHub-side signal says "a review is coming" while the sweep has
   * permanently stopped spawning. Costs no GitHub call — the row already knows.
   */
  reviewAgent(prNumber: number, repo?: string): Promise<PrReviewAgentState | null>;
  /**
   * Raise THIS PR's review-round cap by `extra`, for the agent that has a real
   * reason to want another look after the project's allowance is spent.
   *
   * Per-PR rather than a config edit, and additive rather than absolute: the
   * project's `maxRounds` is standing policy, and one stubborn pull request is
   * not a reason to rewrite it for every future one. Optional so older fakes
   * stay valid — absent just means the override isn't offered.
   */
  raiseReviewRoundCap?(prNumber: number, repo: string | undefined, extra: number): Promise<void>;
  /**
   * Report that this session just posted a review on a PR, so the catalog can
   * tell a reviewer that FINISHED from one still reading the diff. The lease
   * that spawned the reviewer is taken minutes earlier, before the chat exists,
   * so it cannot answer that — see `PrReviewAgentStateSchema.postedAt`.
   */
  /**
   * Report what GitHub said about each reviewer it would NOT queue, so a refusal
   * outlives the tool result that mentioned it once. Passing an empty list is
   * the CLEAR — a request that refused nobody is what makes a recorded refusal
   * stale. The binding decides which of these is Dispatch's own reviewer.
   */
  noteReviewRequestError(
    prNumber: number,
    repo: string | undefined,
    failed: ReadonlyArray<{ reviewer: string; error: string }>,
  ): Promise<void>;
  notePostedReview(
    prNumber: number,
    repo: string | undefined,
    by: {
      findings?: number;
      event?: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
    },
  ): Promise<void>;
}

/**
 * A PR tool's result: prose for the model, plus one machine-readable line the
 * transcript renders as a card (see `@dispatch/shared/pr-tools`).
 *
 * The snapshot is taken HERE, at the moment the tool answers, and travels with
 * the result — it is not looked up again when the card renders. That is what
 * keeps a transcript a record of what happened rather than a live dashboard
 * that quietly restates last week's `create_pr` as today's CI.
 *
 * `outcome.ok` and `isError` are DIFFERENT questions and must not be conflated.
 * `ok` describes what happened to the pull request; `isError` describes the
 * tool CALL. "Not landing this yet, here is why" is a successful call reporting
 * a negative outcome, and flagging it as a tool error would tell the agent its
 * own request failed. The default is the common case; every refusal that is a
 * normal answer passes `isError: false` and says so.
 */
export function prToolResult(
  tool: PrToolKind,
  outcome: PrToolOutcome,
  pr: PrSnapshot | null,
  opts: { isError?: boolean; text?: string } = {},
): CallToolResult {
  const prose = opts.text ?? [outcome.summary, ...outcome.details].filter(Boolean).join("\n");
  const payload = encodePrToolPayload({ v: 1, tool, outcome, pr: pr ?? undefined });
  return textResult(`${prose}\n${payload}`, opts.isError ?? !outcome.ok);
}
