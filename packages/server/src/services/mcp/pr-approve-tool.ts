/**
 * `approve_pr` — land a pull request, after re-reading everything that could
 * make landing it wrong (`prLandingBlockers`), and the consent card for the
 * overrides an agent may ask for but not grant itself.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  MERGE_HOLD_LABEL,
  WorkflowMergeMethodSchema,
  type CheckRun,
  type ReviewDecision,
  type ReviewThread,
  type WorkflowMergeMethod,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import { FAILING_CONCLUSIONS, prToolResult } from "./pr-tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * Everything `approve_pr` needs to decide whether a PR may LAND — read fresh at
 * the moment of the call, never from what the session saw earlier. A merge
 * decision made on a stale snapshot is the one failure mode that actually costs
 * something here, so nothing in this shape is cached.
 */
export interface PrReadiness {
  number: number;
  url?: string;
  title?: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  /** GitHub's mergeability verdict; null/undefined = not computed yet. */
  mergeable?: boolean | null;
  /** Raw `mergeStateStatus` (CLEAN/BLOCKED/BEHIND/DIRTY/UNSTABLE), for reporting. */
  mergeStateStatus?: string;
  reviewDecision?: ReviewDecision | null;
  labels: string[];
  checks: CheckRun[];
  /**
   * The PR changed moments ago, so an empty {@link checks} may only mean that CI
   * has not registered yet.
   */
  checksSettling?: boolean;
  /** null = the threads couldn't be READ — a blocker, not an empty list. */
  threads: ReviewThread[] | null;
  /**
   * Reviewers with an OUTSTANDING request — asked, but they haven't reported.
   * Distinct from "nobody was ever asked", which is a different failure.
   *
   * `null` = the review state couldn't be READ, exactly like {@link threads}.
   * An unreadable state must not collapse into the empty list: empty means
   * "nobody was asked", which sends the agent off to re-open the PR through
   * `create_pr`, when the truth was a transient API failure (review caught
   * this). Both review fields go null together — they come from one call.
   */
  requestedReviewers: string[] | null;
  /** Reviews that have actually been SUBMITTED (author + state). `null` as above. */
  submittedReviews: Array<{ author: string; state: string }> | null;
  /**
   * Every review ever submitted by someone other than the PR's author — see
   * {@link PrReviewState.everReported}. `null` as above.
   *
   * Separate from {@link submittedReviews} because GitHub empties that list the
   * moment a reviewer is re-queued, and re-queueing is what the loop DOES:
   * `watch_pr` reports a finding, the agent fixes it and calls `request_review`,
   * and `approve_pr` then declared that nobody had ever reviewed a PR with two
   * reviews on it. That disagreement between the two tools is the bug this
   * field exists to end.
   */
  everSubmittedReviews: Array<{
    author: string;
    state: string;
    /**
     * They judged a commit that is no longer this PR's head. `undefined` = we
     * could not compare, which must not read as either — see
     * {@link PrReviewState.everReported}.
     */
    stale?: boolean;
  }> | null;
  /**
   * Dispatch's OWN reviewer on this PR: has it used every round it is allowed,
   * and did any of them actually file a review.
   *
   * The other half of the same disagreement. `watch_pr` reads this row to say
   * "the reviewer is DONE, go merge"; `approve_pr` read only GitHub and said
   * "nobody has reviewed". One of them had to start reading the other's
   * evidence, and the round record is the one that cannot be erased by a
   * re-request.
   *
   * `posted` is required for the bar and deliberately so: a cap spent by rounds
   * that all died before filing anything is a broken reviewer, not a completed
   * review, and merging on it would be the silent unreviewed merge this whole
   * policy exists to prevent. That case still raises `no-review` for the human.
   */
  reviewRounds: { roundsSpent: boolean; posted: boolean; round: number; maxRounds?: number } | null;
  /**
   * Why Dispatch's own reviewer cannot run on this project, when it cannot.
   *
   * Separate from {@link reviewRounds} because the two describe opposite states
   * and only one of them is a cap: rounds are about a reviewer that ran, this is
   * about one that never can. It is also why `reviewRounds` is `null` in this
   * case — `spentReviewRounds` answers null for a row with no cap recorded, so
   * without this field a reviewer blocked from ever starting looks exactly like
   * a project that never configured one.
   */
  reviewAgentProblem?: string | null;
}

/**
 * The project's landing policy, plus the per-call escape hatches. Passed in
 * rather than read from a module global so {@link prLandingBlockers} stays pure
 * and every combination is directly testable.
 */
export interface PrLandingPolicy {
  /** `workflow.pr.requireChecks` — zero checks reported is NOT green. */
  requireChecks?: boolean;
  /** `workflow.pr.requireReview` — a requested reviewer must have reported. */
  requireReview?: boolean;
  /**
   * `workflow.pr.reviewers` — who this project asks. Only used to make the
   * `no-review` blocker say the RIGHT thing: "waiting on X" and "nobody was
   * asked because this project configures no reviewers at all" are different
   * problems with different fixes, and telling an agent to re-open the PR when
   * the reviewer list is empty sends it round a loop that cannot terminate.
   */
  reviewers?: readonly string[];
  /** Caller override: land anyway on a repo that reports no checks. */
  allowNoChecks?: boolean;
  /** Caller override: land anyway with nobody having reviewed. */
  allowNoReview?: boolean;
}

/**
 * The PR-landing surface, bound by the broker ONLY when the project's workflow
 * has `autoMerge: "on-green"`. Omitted from the ctx → the `approve_pr` tool isn't
 * offered at all, which is the enforcement: a session on a project that hasn't
 * opted in has no way to merge anything (a raw `gh pr merge` is separately denied
 * by the trunk guard).
 */
export interface ManagerMcpPrApproval {
  /** Fresh readiness snapshot; null = the PR/repo couldn't be resolved. */
  readiness(prNumber: number, repo?: string): Promise<PrReadiness | null>;
  /**
   * Submit an approving review. Best-effort: GitHub refuses self-approval, and
   * the PR is usually ours, so `approved:false` is an ordinary outcome that must
   * NOT stop the merge — it just changes what we tell the agent happened.
   */
  approve(
    prNumber: number,
    repo: string | undefined,
    body: string,
  ): Promise<{ approved: boolean; error?: string }>;
  /** Land the PR. Throws with gh's message when GitHub refuses. */
  merge(
    prNumber: number,
    repo: string | undefined,
    method: WorkflowMergeMethod,
  ): Promise<void>;
  /**
   * Put a load-bearing `allowNoChecks` / `allowNoReview` in front of the HUMAN
   * and block until they answer.
   *
   * This exists because of a specific merge that should not have happened: the
   * human said "pr it and merge", `approve_pr` correctly refused with
   * `no-review`, and the agent then re-called it with `allowNoReview: true`,
   * reasoning that "merge" had authorised an UNREVIEWED merge. It hadn't — the
   * reviewer reported two minutes after the branch was gone.
   *
   * The flaw was structural, not a lapse of judgement: an override whose whole
   * justification is "the human told me to" was self-certified by the one party
   * who cannot be a witness to that. So the flag no longer decides anything. It
   * asks, on the session's ordinary permission channel, and the merge waits.
   * Required rather than optional so no binder can quietly omit it; a denial
   * (or no live session to ask through) leaves the blocker standing.
   */
  confirmOverride(input: {
    number: number;
    title?: string;
    url?: string;
    /** The blockers the override would suppress — what the human is agreeing to. */
    blockers: PrLandingBlocker[];
  }): Promise<{ approved: boolean; message?: string }>;
  /** The project's configured merge strategy (the agent may override per call). */
  defaultMethod: WorkflowMergeMethod;
  /**
   * The project's declared landing bar (`workflow.pr.requireChecks` /
   * `requireReview`). Bound here rather than re-resolved in the tool so the
   * config the human authored is the config that gets enforced.
   */
  policy: PrLandingPolicy;
}

/** One reason a PR may not be landed, with the sentence shown to the agent. */
export interface PrLandingBlocker {
  code:
    | "not-open"
    | "draft"
    | "hold"
    | "changes-requested"
    | "checks-failing"
    | "checks-pending"
    | "threads-unreadable"
    | "unresolved-threads"
    | "conflict"
    /** `requireChecks` and NO check reported at all — green on no evidence. */
    | "no-checks"
    /** `requireReview` and no requested reviewer has reported yet. */
    | "no-review"
    /** `requireReview` and the review state couldn't be read — not the same as none. */
    | "review-state-unreadable";
  detail: string;
}

/**
 * The card the human reads before an override lands a PR their project's own bar
 * says isn't ready.
 *
 * Pure and separate from the tool so the wording is directly testable — this is
 * the entire content of a decision that cannot be taken back, and "merge it
 * anyway?" with no statement of what "anyway" is covering would be a rubber
 * stamp with extra steps.
 */
export function overrideConsentPrompt(
  pr: { number: number; title?: string; url?: string },
  suppressed: PrLandingBlocker[],
): { title: string; description: string } {
  const codes = new Set(suppressed.map((b) => b.code));
  const what =
    codes.has("no-review") && codes.has("no-checks")
      ? "nobody has reviewed it and no CI reported"
      : codes.has("no-review")
        ? "nobody has reviewed it"
        : codes.has("no-checks")
          ? "no CI check reported"
          : "this project's landing bar isn't met";
  return {
    title: `Merge PR #${pr.number} even though ${what}?`,
    description: [
      pr.title ? `PR #${pr.number}: ${pr.title}` : `PR #${pr.number}`,
      pr.url,
      "",
      "The agent asked to override this project's landing bar:",
      ...suppressed.map((b) => `  · ${b.detail}`),
      "",
      "Say no to leave the PR open.",
    ]
      .filter((l) => l !== undefined)
      .join("\n"),
  };
}

/**
 * Decide whether a PR may be landed, and say exactly why not.
 *
 * Pure and exhaustive on purpose: it returns EVERY blocker rather than the first,
 * so an agent that calls `approve_pr` too early gets one complete to-do list
 * instead of discovering the next obstacle per round-trip. The rules are the same
 * ones a careful human applies before clicking merge — plus {@link MERGE_HOLD_LABEL},
 * which is how a human parks one specific PR without switching the feature off.
 *
 * An unreadable thread list BLOCKS. Everywhere else in the PR tools a failed read
 * degrades to "nothing new"; here it would mean merging over review comments we
 * simply couldn't see, so it's the one place that fails closed.
 *
 * Two of the rules exist because of a specific observed failure: on a repo with
 * ZERO checks reporting, "CI is green" was trivially true, so `autoMerge:
 * on-green` was a promise about nothing and this function would have waved a
 * PR through that no machine and no human had looked at. `requireChecks`
 * distinguishes "checks passed" from "no checks reported"; `requireReview`
 * distinguishes "review is clean" from "nobody has looked yet". Both are
 * overridable per call, because a repo that legitimately has no CI has to be
 * able to say so out loud rather than by the absence of evidence.
 */
export function prLandingBlockers(
  pr: PrReadiness,
  policy: PrLandingPolicy = {},
): PrLandingBlocker[] {
  const blockers: PrLandingBlocker[] = [];

  if (pr.state !== "open") {
    blockers.push({
      code: "not-open",
      detail: `PR #${pr.number} is already ${pr.state} — there's nothing to land.`,
    });
    // Everything below is about an open PR; piling on is just noise.
    return blockers;
  }
  if (pr.isDraft) {
    blockers.push({
      code: "draft",
      detail: "It's still a draft — mark it ready for review before landing it.",
    });
  }
  /**
   * Set when GitHub's aggregate says changes were requested. Emitted only after
   * the thread list is read — a stale verdict with an open thread behind it is
   * still an objection, and the thread count lives further down.
   */
  let changesRequested: { stale: boolean } | null = null;
  if (pr.labels.some((l) => l.toLowerCase() === MERGE_HOLD_LABEL)) {
    blockers.push({
      code: "hold",
      detail:
        `It carries the \`${MERGE_HOLD_LABEL}\` label — someone parked this PR deliberately. ` +
        "Leave it alone and say so; do not remove the label to get around this.",
    });
  }
  if (pr.reviewDecision === "changes_requested") {
    // `reviewDecision` is an AGGREGATE GitHub only clears when the same reviewer
    // submits a fresh APPROVED review. Dispatch's reviewer never submits one —
    // it posts COMMENT or REQUEST_CHANGES and nothing else — and it stops
    // permanently at its round cap. So on a PR it asked for changes on, this
    // blocker had no exit at all: no override takes it, no later round can clear
    // it, and the change simply cannot be landed. PR #149 hit exactly that,
    // with every finding fixed and every thread resolved.
    //
    // Two facts have to hold together to call it stale, and neither is enough
    // alone. The verdict must be about code that has since been REPLACED, and
    // nothing from it may still be open — `open.length` is computed below, so
    // the emit is deferred rather than the condition being duplicated here.
    const staleVerdicts =
      pr.everSubmittedReviews !== null &&
      pr.everSubmittedReviews.some((r) => r.state === "CHANGES_REQUESTED") &&
      pr.everSubmittedReviews
        .filter((r) => r.state === "CHANGES_REQUESTED")
        // `undefined` is "couldn't compare", which must not read as stale.
        .every((r) => r.stale === true);
    changesRequested = { stale: staleVerdicts };
  }

  const failing = pr.checks.filter(
    (c) => c.status === "completed" && c.conclusion && FAILING_CONCLUSIONS.has(c.conclusion),
  );
  if (failing.length) {
    blockers.push({
      code: "checks-failing",
      detail: `${failing.length} check(s) failing: ${failing
        .map((c) => `${c.name} (${c.conclusion})`)
        .join(", ")}.`,
    });
  }
  const pending = pr.checks.filter((c) => c.status !== "completed");
  if (pending.length) {
    blockers.push({
      code: "checks-pending",
      detail: `${pending.length} check(s) still running: ${pending
        .map((c) => c.name)
        .join(", ")}. Call watch_pr until CI settles.`,
    });
  }
  // "No checks reported" is not "checks passed". Under `requireChecks` this repo
  // said it expects CI to have an opinion, so an empty rollup means the evidence
  // isn't in yet (a workflow that failed to trigger, a fork PR awaiting approval)
  // — not that everything is fine.
  if (policy.requireChecks && pr.checks.length === 0 && !policy.allowNoChecks) {
    blockers.push({
      code: "no-checks",
      detail:
        "No checks are reporting on this PR at all, so \"green\" here means nothing was " +
        "ever run. This project's workflow sets `pr.requireChecks`. Either get CI to " +
        "report on it, or pass `allowNoChecks: true` if this repo genuinely has no CI.",
    });
  }

  // Where no checks is fine, an empty list still says nothing for the first
  // seconds after a push: landing then would merge ahead of the CI it was about to
  // run. Pending, not `no-checks`, because waiting is the whole fix.
  if (!policy.requireChecks && pr.checks.length === 0 && pr.checksSettling) {
    blockers.push({
      code: "checks-pending",
      detail:
        "No checks are reporting, but this PR changed less than a minute ago and CI takes " +
        "a few seconds to appear. Call watch_pr: it returns when CI finishes, or says so " +
        "if there is none.",
    });
  }

  if (policy.requireReview && !policy.allowNoReview) {
    if (pr.submittedReviews === null || pr.requestedReviewers === null) {
      // Same rule as `threads === null`: an unreadable state is its own blocker.
      // Reporting it as "nobody was asked" would send the agent to re-open the
      // PR through `create_pr` to fix a problem that was a transient API error.
      blockers.push({
        code: "review-state-unreadable",
        detail:
          "Couldn't read this PR's review state, so there's no way to tell whether anyone " +
          "was asked or has reported. This project's workflow sets `pr.requireReview`. " +
          "Try again in a moment.",
      });
    } else {
      // Someone REPORTING is the bar — an outstanding request is the opposite of
      // a review, and the failure this guards against is a PR called done while
      // the reviewer had said nothing at all.
      //
      // Read from `everSubmittedReviews` and NOT from `submittedReviews`, which
      // is GitHub's `latestReviews` and goes empty the instant a reviewer is
      // re-queued. Dispatch's own loop re-queues on every round, so the live
      // list was empty on exactly the PRs that had been reviewed the most: #147
      // carried two `dispatch-review` reviews and was refused for `no-review`
      // two minutes after `watch_pr` said its reviewer was finished.
      const reported = (pr.everSubmittedReviews ?? pr.submittedReviews).filter(
        (r) => r.state !== "PENDING",
      );
      // Dispatch's own round record is the second, independent way the bar is
      // met — the one `request_review` cannot erase. Spent rounds ALONE are not
      // enough: a cap burned by rounds that never filed anything is a broken
      // reviewer, and merging on it is the unreviewed merge this bar exists to
      // stop. `posted` is what makes it evidence.
      const rounds = pr.reviewRounds;
      const roundsMetIt = rounds !== null && rounds.roundsSpent && rounds.posted;
      if (reported.length === 0 && !roundsMetIt) {
        // Three different problems wear the same "nobody has reviewed" face, and
        // only the first is a matter of waiting. Saying "re-open it through
        // create_pr" for all three is what sent an agent round a loop it could
        // not win on a project whose reviewer list was empty — there was no
        // reviewer for create_pr to ask, so the advice could never come true.
        // Dispatch's reviewer being unable to start says NOTHING about whoever
        // else is in the queue, so it is a note appended to the wait rather than
        // a branch that replaces it. Ordering it first denied a wait that works:
        // `notePolicy` mirrors the problem onto every open row of a project
        // configured this way, so on the hivebreak shape EVERY PR carries it —
        // including the first minutes of one where Copilot is queued and simply
        // has not reported yet. The agent was told waiting could not help while
        // the review it was waiting for was on its way.
        const agentNote = pr.reviewAgentProblem
          ? ` Separately, Dispatch's own reviewer is configured but cannot run: ` +
            `${pr.reviewAgentProblem} That is a config fix, and independent of the wait above.`
          : "";
        const waiting = rounds?.roundsSpent
          ? // Every round claimed and none of them filed. Pointing at watch_pr
            // here is the dead wait `reviews-spent` was added to prevent: no
            // round can spawn, so nothing will ever arrive to change this.
            `Dispatch's reviewer claimed all ${rounds.round} of its ` +
            `${rounds.maxRounds ?? rounds.round} rounds and none of them posted a review — ` +
            "check the reviewer chat. No further round can spawn on its own; " +
            "`request_review` with `extraRounds` can buy one if the reviewer is healthy again."
          : pr.requestedReviewers.length
          ? `Waiting on: ${pr.requestedReviewers.join(", ")}. Call watch_pr until they report.` +
            agentNote
          : policy.reviewers?.length
            ? // An OPEN PR with an empty queue is fixed by asking again, not by
              // re-opening it. Pointing at `create_pr` here sent an agent round a
              // loop it could not win: `create_pr` refuses a branch that already
              // has a PR, so the only advice on offer was impossible to take.
              //
              // Ahead of `reviewAgentProblem` for the same reason the queue check
              // is: this project has GitHub reviewers who are re-askable right
              // now — a Copilot budget that has since reset, or a transient drop,
              // is fixed by exactly this call. And even once the config IS fixed,
              // `request_review` is still what puts the reviewer in the queue on
              // an already-open PR, because `create_pr` has been and gone and the
              // sweep only ever READS the queue.
              `This project asks ${policy.reviewers.join(", ")} to review, but nobody is ` +
              "currently requested on this PR. Call `mcp__dispatch-github__request_review` to ask " +
              "them (GitHub clears a reviewer's request once they report, and new commits " +
              "do not re-queue them), then watch_pr until they report." +
              agentNote
            : pr.reviewAgentProblem
              ? // Nobody queued, nobody configured to ask, AND Dispatch's own
                // reviewer cannot start: now it really is the whole answer, and
                // the only one with no GitHub-side symptom at all — the queue and
                // the round record are both simply empty, which reads as "not
                // asked yet" right up until you notice it has read that way on
                // every PR the project has ever opened.
                `Dispatch's own reviewer is configured but cannot run: ${pr.reviewAgentProblem} ` +
                "Nobody else is configured to ask either, so this PR cannot satisfy its own " +
                "bar until the config is fixed."
              : // "Empty" and "every entry switched off" are one state from here —
                // both ask nobody — and naming only the first sends a reader off
                // to ADD a login that is already sitting in the list, muted.
                "This project asks NO reviewers (`workflow.pr.reviewers` in " +
                "`.dispatch/project.yaml` is empty, or every reviewer in it is switched " +
                "off), so nobody will ever be asked and this PR cannot satisfy its own " +
                "bar. Fix the config rather than working around it.";
        blockers.push({
          code: "no-review",
          detail:
            "Nobody has reviewed this PR yet, and this project's workflow sets " +
            `\`pr.requireReview\`. ${waiting} \`allowNoReview: true\` does not settle this ` +
            "by itself — it puts the question to the human, who has to say yes.",
        });
      }
    }
  }

  if (pr.threads === null) {
    blockers.push({
      code: "threads-unreadable",
      detail:
        "Couldn't read this PR's review threads, so there's no way to tell whether review " +
        "is clean. Try again in a moment.",
    });
  } else {
    const open = pr.threads.filter((t) => !t.isResolved && !t.isOutdated);
    if (open.length) {
      blockers.push({
        code: "unresolved-threads",
        detail: `${open.length} unresolved review thread(s): ${open
          .map((t) => `${t.path ?? "PR"}${t.line ? `:${t.line}` : ""}`)
          .join(", ")}. Fix them and resolve the ones you actually fixed.`,
      });
    }
    // Now that the threads are known: a changes-requested verdict is spent only
    // if the code it judged has been replaced AND it left nothing open. Either
    // half alone is not enough — a stale verdict with an open thread behind it
    // is still an objection, and a resolved thread on the CURRENT head means
    // they asked for changes to code that is still there.
    if (changesRequested && !(changesRequested.stale && open.length === 0)) {
      blockers.push({
        code: "changes-requested",
        detail: "A reviewer requested changes — address them and get a fresh review first.",
      });
    }
  }
  // Threads unreadable: no way to tell whether anything is outstanding, so the
  // verdict stands. `threads-unreadable` is already blocking; this keeps the two
  // consistent rather than quietly forgiving one of them.
  if (changesRequested && pr.threads === null) {
    blockers.push({
      code: "changes-requested",
      detail: "A reviewer requested changes — address them and get a fresh review first.",
    });
  }

  if (pr.mergeable === false) {
    blockers.push({
      code: "conflict",
      detail: `It doesn't merge cleanly${
        pr.mergeStateStatus ? ` (${pr.mergeStateStatus})` : ""
      } — rebase on the trunk and push again.`,
    });
  }

  return blockers;
}

export function createPrApproveTools(ctx: ManagerMcpContext) {
  const approvePr = tool(
    "approve_pr",
    "Approve and MERGE a pull request — the sanctioned way to land your own work " +
      "on a project whose workflow has auto-merge enabled. It re-reads the PR's " +
      "state, checks, review threads and labels at the moment you call it, refuses " +
      "with a complete list of reasons if anything isn't ready, and otherwise " +
      "approves, merges (squash by default), deletes the branch, and syncs the " +
      "trunk. Do NOT run `gh pr merge` yourself — that's refused, and it skips " +
      "every check this does. Default behaviour once watch_pr reports CI green and " +
      "no open threads is to CALL THIS AND MOVE ON: on this project, finishing a " +
      "task means the change is merged, not that a link is waiting for someone. " +
      "The one exception is when the human said otherwise — if they asked you to " +
      "leave it open, to let them review it, to just ship the PR, or to not merge, " +
      "then DON'T call this tool; say the PR is ready and stop. A `hold` label " +
      "means the same thing and is enforced here.",
    {
      number: z.number().describe("The PR number to approve and merge."),
      repo: z
        .string()
        .optional()
        .describe("Optional 'owner/name' override; defaults to the chat's repo."),
      method: WorkflowMergeMethodSchema.optional().describe(
        "Merge strategy. Defaults to the project's configured method (usually squash).",
      ),
      note: z
        .string()
        .optional()
        .describe("Optional one-line body for the approving review (what you verified)."),
      allowNoChecks: z
        .boolean()
        .optional()
        .describe(
          "ASK the human to land it even though NO check reported. This does not " +
            "grant itself — it puts a card in front of them and waits, and their no " +
            "is final. Only when you believe this repo genuinely has no CI.",
        ),
      allowNoReview: z
        .boolean()
        .optional()
        .describe(
          "ASK the human to land it even though nobody has reviewed. This does not " +
            "grant itself — it puts a card in front of them and waits, and their no " +
            "is final. A general 'merge it' is NOT permission to merge unreviewed: " +
            "the normal move is to wait for the reviewer with watch_pr.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      const approval = ctx.prApproval;
      if (!approval) {
        return textResult(
          "The approve_pr tool is not available in this session — this project hasn't " +
            "enabled auto-merge. Ship the PR and leave it for review.",
          true,
        );
      }
      const number =
        typeof args.number === "number" && Number.isInteger(args.number) ? args.number : NaN;
      if (!Number.isFinite(number) || number <= 0) {
        return textResult("approve_pr requires a positive integer PR number.", true);
      }
      const repo =
        typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
      const method = args.method ?? approval.defaultMethod;

      let pr: PrReadiness | null;
      try {
        pr = await approval.readiness(number, repo);
      } catch (e) {
        return prToolResult(
          "approve_pr",
          {
            summary: `Could not read PR #${number}`,
            ok: false,
            details: [e instanceof Error ? e.message : String(e)],
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          {
            isError: true,
            text: `Could not read PR #${number}: ${e instanceof Error ? e.message : String(e)}`,
          },
        );
      }
      if (!pr) {
        return textResult(
          `Could not resolve PR #${number}. Check the number and, if the repo can't be ` +
            "auto-detected here, pass `repo` as 'owner/name'.",
          true,
        );
      }

      // Two verdicts: what the project's bar says on its own, and what it says
      // with the caller's overrides applied. The DIFFERENCE is what an override
      // is actually buying — and that's the only thing worth waking the human
      // for. An `allowNoReview` on a PR a reviewer already approved suppresses
      // nothing and asks nothing.
      const strict = prLandingBlockers(pr, approval.policy);
      const blockers = prLandingBlockers(pr, {
        ...approval.policy,
        allowNoChecks: args.allowNoChecks === true,
        allowNoReview: args.allowNoReview === true,
      });
      if (blockers.length) {
        // Not an error — being told "not yet" is a normal, expected answer.
        const isDone = blockers.some((b) => b.code === "not-open");
        return prToolResult(
          "approve_pr",
          {
            summary: isDone ? "Nothing to do" : `Not landing PR #${number} yet`,
            ok: false,
            details: blockers.map((b) => b.detail),
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          // Being told "not yet" is a normal, expected answer — see prToolResult.
          { isError: false, text:
          `${isDone ? "Nothing to do" : `Not landing PR #${number} yet`}:\n` +
            blockers.map((b) => `  · ${b.detail}`).join("\n") +
            (isDone ? "" : "\n\nFix these, then call approve_pr again.") +
            "\n" +
            JSON.stringify({
              number,
              merged: false,
              blockers: blockers.map((b) => b.code),
            }) },
        );
      }

      // Nothing else stands in the way — so if an override is what got us here,
      // the human has to say so themselves. See `confirmOverride`'s docblock for
      // the merge that produced this gate.
      const remaining = new Set(blockers.map((b) => b.code));
      const suppressed = strict.filter((b) => !remaining.has(b.code));
      if (suppressed.length) {
        const prompt = overrideConsentPrompt(pr, suppressed);
        let verdict: { approved: boolean; message?: string };
        try {
          verdict = await approval.confirmOverride({
            number,
            title: pr.title,
            url: pr.url,
            blockers: suppressed,
          });
        } catch (e) {
          // Fail CLOSED: an unanswerable question is not a yes.
          verdict = { approved: false, message: e instanceof Error ? e.message : String(e) };
        }
        if (!verdict.approved) {
          return prToolResult(
            "approve_pr",
            {
              summary: `Not landing PR #${number} — the human declined the override`,
              ok: false,
              details: suppressed.map((b) => b.detail),
            },
            (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
            // The human said no. That is an answer, not a tool failure.
            { isError: false, text:
            `Not landing PR #${number} — the human did not approve the override:\n` +
              suppressed.map((b) => `  · ${b.detail}`).join("\n") +
              (verdict.message ? `\n\nThey said: ${verdict.message}` : "") +
              "\n\nThis is their call, not yours: don't re-ask, and don't reach for " +
              "`gh pr merge`. Say the PR is ready and waiting, and stop.\n" +
              JSON.stringify({
                number,
                merged: false,
                blockers: suppressed.map((b) => b.code),
                overrideDeclined: true,
              }) },
          );
        }
        ctx.bus.publish({
          type: "notice",
          chatId: ctx.chatId,
          level: "warn",
          text: `${prompt.title} — approved, landing PR #${number}`,
        });
      }

      ctx.bus.publish({
        type: "chat-status",
        chatId: ctx.chatId,
        status: "running",
        activity: { state: "tool", label: `merging PR #${number}`, toolName: "approve_pr" },
      });

      const body =
        typeof args.note === "string" && args.note.trim()
          ? args.note.trim()
          : pr.checks.length === 0
            ? "No checks report on this PR and no review thread is open — approved by Dispatch."
            : "Checks green and review threads resolved — approved by Dispatch.";
      // Approval first so the record shows WHY it merged, but never a gate: an
      // author can't approve their own PR, and that's the usual case here.
      const approved = await approval
        .approve(number, repo, body)
        .catch((e) => ({ approved: false, error: e instanceof Error ? e.message : String(e) }));

      try {
        await approval.merge(number, repo, method);
      } catch (e) {
        return textResult(
          `PR #${number} passed every readiness check but GitHub refused the merge: ` +
            `${e instanceof Error ? e.message : String(e)}\n` +
            "That's usually branch protection (a required approval or check that isn't " +
            "reporting). Don't work around it — report it and stop.\n" +
            JSON.stringify({ number, merged: false, blockers: ["merge-refused"] }),
          true,
        );
      }

      // Same bookkeeping a watch_pr-observed merge does: the chat's dot goes
      // green, and the manager fast-forwards the primary checkout to the trunk.
      ctx.broker.markPrWatched(ctx.chatId, { number, state: "merged" });
      const noChecks = pr.checks.length === 0 ? " (this PR had no CI checks reporting)" : "";
      return prToolResult(
        "approve_pr",
        {
          summary: `Merged PR #${number} (${method}${approved.approved ? ", approved" : ""})`,
          ok: true,
          details: noChecks ? ["This PR had no CI checks reporting."] : [],
        },
        // The merge just landed; re-poll so the card says merged rather than
        // showing the open PR it was a moment ago.
        (await ctx.prRegistry?.refresh(number, repo)) ?? null,
        { text:
        `Merged PR #${number} (${method}${approved.approved ? ", approved" : ""})${noChecks}. ` +
          "The branch is deleted and the trunk will fast-forward — the task is done, so " +
          "don't watch it or open anything else.\n" +
          JSON.stringify({ number, merged: true, method, approved: approved.approved }) },
      );
    },
  );

  return { approvePr };
}
