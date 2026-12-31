/**
 * The polling loop behind `watch_pr`: what counts as news on a pull request,
 * what a session has already been told, and when a quiet watch must speak up. The
 * tool that words the result is pr-watch-tool.ts.
 */
import { sleep } from "./tool-kit.js";
import {
  FAILING_CONCLUSIONS,
  type PrPollResult,
  type PrWatchSnapshot,
  type ManagerMcpGitHub,
} from "./pr-tool-kit.js";
import type { SpentReviewRounds } from "./pr-review-agent.js";

/**
 * How long a watch tolerates a PR with NO checks at all before saying so once.
 * Checks take a few seconds to register after a push, so an immediate "no CI
 * here" would be wrong far more often than it was right — but a repo that
 * genuinely has no CI must not cost the agent a silent 30-minute window either.
 */
export const NO_CHECKS_GRACE_MS = 60_000;

/**
 * How often `watch_pr` repeats a settled-red build that hasn't changed.
 *
 * Not zero: a red check the agent has deliberately left alone (a flaky,
 * non-required job) would turn every call into an instant return, so the watch
 * could never wait on a review or the merge. Also not the whole quiet window:
 * sitting silent for 30 minutes on a finished red build is the bug this
 * reminder exists to fix (dispatch-plugins #43). A gap also covers the seconds
 * after a push, when the rollup can still show the OLD head's red checks:
 * re-reporting those instantly would read as "your fix failed too".
 */
export const SETTLED_RED_REMIND_MS = 5 * 60_000;

/**
 * How long a watch tolerates an EMPTY reviewer queue before reporting it once.
 *
 * A review request takes a moment to register after `create_pr` asks for it, and
 * a bot reviewer can briefly show as neither requested nor reported while it
 * picks the job up. Firing instantly would call that "nobody is queued" — the
 * exact false alarm that makes a signal ignorable. Same shape and reasoning as
 * {@link NO_CHECKS_GRACE_MS}.
 */
export const REVIEW_QUEUE_GRACE_MS = 60_000;

/** One reportable change `watch_pr` surfaces to the agent. */
export type WatchPrEvent =
  | { type: "ci-failed"; name: string; conclusion?: string; url?: string }
  /**
   * Every check finished and none of them failed. Green is ACTIONABLE — it's the
   * moment the agent can merge — and reporting it is what stops a watch started
   * after CI already finished from blocking for the entire quiet window.
   */
  | { type: "ci-passed"; names: string[] }
  /**
   * Every check has FINISHED and at least one of them failed: CI is over, and it
   * is red. The counterpart of `ci-passed`, and needed for the same reason.
   *
   * `ci-failed` fires the moment a job goes red, usually while its siblings are
   * still running, and is then deduped. An agent that read it and chose to wait
   * for the rest (to re-run a flake once the run is over, say) called watch_pr
   * again, and the run finishing was not news to anything here — so it sat out
   * its whole quiet window with a settled red build in front of it
   * (dispatch-plugins #43). Nothing on CI changes from here until somebody
   * pushes or re-runs, so this is always the agent's move.
   */
  | { type: "ci-settled-red"; failing: string[] }
  /** This PR has no checks at all (see {@link NO_CHECKS_GRACE_MS}). Reported once. */
  | { type: "no-checks" }
  /**
   * NOBODY is queued to review this PR — no outstanding review request. Waiting
   * is futile from here; the agent has to re-request or land it. `reported` names
   * anyone who already reviewed, which is what separates "the round is over,
   * re-request after your fixes" from "this PR was never sent to anyone".
   * Reported once per state (see {@link REVIEW_QUEUE_GRACE_MS}); a fresh request
   * followed by a fresh emptying re-fires.
   */
  | { type: "review-stalled"; reported: Array<{ author: string; state: string }> }
  /**
   * Dispatch's OWN reviewer has spent every round it is allowed on this PR, and
   * the last of them is over.
   *
   * A different fact from {@link WatchPrEvent} `review-stalled`, and the two need
   * opposite actions — which is the whole reason it is a separate event. A
   * stalled queue is fixed by `request_review`; a spent cap is not fixed by
   * anything, because `claimReviewAgent` refuses on the round count and a
   * re-request only puts a request in front of a sweep that will never serve it.
   * They are also independently true: on a dedicated-account project the
   * reviewer sits in GitHub's queue for as long as it never submits, so the
   * queue reads healthy while the cap is long gone. That combination is exactly
   * what left PRs #141 and #143 blocked on a review that could not arrive.
   */
  | {
      type: "reviews-spent";
      round: number;
      maxRounds: number;
      /**
       * A review actually landed. False = every round was claimed and none of
       * them filed anything, which is a real outcome and currently the common
       * one here (the reviewer credential 403s on post).
       */
      posted: boolean;
      /** CI green and no thread open: nothing but the merge is left to do. */
      landable: boolean;
    }
  | {
      type: "review-comment";
      threadId: string;
      path?: string;
      line?: number | null;
      author?: string;
      body?: string;
    };

/**
 * Per-(session, PR) dedup memory so each failing check and each review thread is
 * reported to the agent exactly ONCE. `checks` maps a check name → the last
 * conclusion/status we reported for it (so a red build fires once, and a
 * pass→fail flip re-fires); `threads` holds the ids of review threads already
 * surfaced. Held in the session-scoped factory closure, it survives across the
 * agent's repeated `watch_pr` calls — which is exactly what stops the "fixed the
 * comments, then went silent on the next round" failure mode.
 */
export interface WatchPrState {
  checks: Map<string, string>;
  threads: Set<string>;
  /**
   * Fingerprint of the all-green check set already reported. Green has to dedup
   * like everything else: the tool's contract is "call again until done:true",
   * so a success that re-fires on every call would turn that loop into a spin.
   * Keyed on the checks themselves, so a NEW workflow landing green later still
   * reports.
   */
  greenAt?: string;
  /**
   * Fingerprint of the settled-red check set last reported. Unlike
   * {@link greenAt} it is NOT a once-only gate: an unchanged settled red build
   * is repeated every {@link SETTLED_RED_REMIND_MS}, because a red run that is
   * over cannot change by itself, and a watch that sits silent on it is waiting
   * for nothing.
   */
  redAt?: string;
  /** When {@link redAt} was last reported, for {@link SETTLED_RED_REMIND_MS}. */
  redReportedAt?: number;
  /** The "no checks configured" note has been delivered for this PR. */
  notedNoChecks?: boolean;
  /**
   * The empty-reviewer-queue note has been delivered. CLEARED again the moment a
   * request is outstanding, so the next round's stall reports too — a once-ever
   * flag would tell the agent about the dead queue in round 2 and then let it
   * block silently in rounds 3 and 4.
   */
  notedStalled?: boolean;
  /** First poll at which the reviewer queue was seen empty (drives the grace window). */
  queueEmptySince?: number;
  /**
   * The spent-round-cap note has been delivered for this PR.
   *
   * Once-ever, unlike {@link notedStalled}: the cap only moves in one direction,
   * so there is no later state for it to re-fire on. The LANDABLE case ignores
   * this flag on purpose — see where the event is pushed.
   */
  notedSpent?: boolean;
  /**
   * The spent cap as of the last poll, whether or not it was news this call.
   *
   * Separate from {@link notedSpent} because the ADVICE needs the standing fact
   * and the event only carries the news. Without it, a stalled queue reported
   * one call after the cap was announced would tell the agent to
   * `request_review` — putting a request in front of a sweep that can never
   * claim it, which is the exact dead end this whole signal exists to prevent.
   *
   * Only recorded once the final round is over (`inFlight` false), so "the
   * reviewer is DONE" is never said over a review being written right now.
   */
  spent?: SpentReviewRounds & { landable: boolean };
}

type WatchPrOutcome =
  | { kind: "activity"; state: PrPollResult; events: WatchPrEvent[] }
  | { kind: "terminal"; state: PrPollResult }
  | { kind: "timeout"; state: PrPollResult }
  | { kind: "aborted" }
  | { kind: "error"; error: string };

/**
 * Poll a PR every `intervalMs` and RESOLVE the instant it needs the agent: a new
 * failing check, CI turning green, a new unresolved review thread, or a
 * merge/close. Polls immediately first (so a PR already carrying unaddressed
 * activity returns with zero wait), dedups against `st` so nothing
 * already-handled re-fires, and quits on abort or `timeoutMs`. A null merge-state
 * read ends the watch as an error; a transient null checks/threads read is
 * treated as "nothing new this poll" so one flaky `gh` call never aborts a long
 * watch.
 *
 * Green counts as activity on purpose. Watching only for FAILURE means a watch
 * started after CI has already finished — the common case for a fast run, or for
 * any watch that begins a moment too late — sits blocked until the quiet-window
 * timeout with the answer already sitting in front of it.
 */
export async function watchForPrActivity(
  gh: ManagerMcpGitHub,
  number: number,
  repo: string | undefined,
  st: WatchPrState,
  opts: {
    intervalMs: number;
    timeoutMs: number;
    signals: (AbortSignal | undefined)[];
    now: () => number;
    /**
     * Fired once per poll, before the read. This is how the catalog learns an
     * agent is BLOCKED on this PR — a single note at the start of the watch
     * would lapse long before a 15-minute watch returned, and the whole point
     * of the fast cadence is that it holds for as long as somebody is waiting.
     */
    onPoll?: () => void;
    /**
     * False where nobody reviews PRs (`ResolvedWorkflow.reviewLoop`). An empty
     * reviewer queue is then the normal state, and reporting it would interrupt
     * every wait on CI to tell the agent to request a review.
     */
    expectReview?: boolean;
    /**
     * Dispatch's own reviewer on this PR, reduced to the one question GitHub
     * cannot answer: has the round cap been spent, and is the final round over?
     * Null = it hasn't (or there is no reviewer, or no catalog to ask).
     *
     * Called per POLL rather than once, because the round that spends the cap is
     * normally claimed by the background sweep while this watch is already
     * blocked. It reads a stored row and costs no GitHub call, which is what
     * makes that affordable.
     */
    reviewRounds?: () => Promise<SpentReviewRounds | null>;
  },
): Promise<WatchPrOutcome> {
  const started = opts.now();
  const deadline = started + opts.timeoutMs;
  const aborted = (): boolean => opts.signals.some((s) => s?.aborted);
  // Without a review to wait for, finished CI (or no CI) is the end of the road:
  // only this agent will land the PR. So each call reports it afresh. Told once per
  // session, a second push that settled the same way left the next call silent
  // for its whole window.
  if (opts.expectReview === false) {
    st.greenAt = undefined;
    st.notedNoChecks = false;
  }
  for (;;) {
    if (aborted()) return { kind: "aborted" };
    opts.onPoll?.();

    let merge: PrWatchSnapshot | null;
    try {
      merge = await gh.pollPrState(number, repo);
    } catch (err) {
      return { kind: "error", error: err instanceof Error ? err.message : String(err) };
    }
    if (aborted()) return { kind: "aborted" };
    if (merge === null) {
      return {
        kind: "error",
        error: "PR not found (unknown number or the repo could not be resolved)",
      };
    }
    if (merge.state === "merged" || merge.state === "closed") {
      return { kind: "terminal", state: merge };
    }

    // One read, so these arrive together. A `null` on any of them still means
    // "no read of that signal this poll" — see {@link PrWatchSnapshot} — which
    // every branch below already distinguishes from an empty read.
    const { checks, threads, review } = merge;

    const events: WatchPrEvent[] = [];
    const runs = checks ?? [];
    let anyFailing = false;
    for (const c of runs) {
      const conclusion = c.conclusion ?? undefined;
      const fingerprint = conclusion ?? c.status;
      const failing = conclusion !== undefined && FAILING_CONCLUSIONS.has(conclusion);
      if (failing) anyFailing = true;
      if (failing && st.checks.get(c.name) !== fingerprint) {
        events.push({ type: "ci-failed", name: c.name, conclusion, url: c.url });
      }
      st.checks.set(c.name, fingerprint);
    }

    // CI is green: every check has finished and none of them failed. A check
    // still queued/in_progress means the run isn't over, so keep waiting — the
    // agent must not be told "passing" while a job could still go red.
    const settled = runs.length > 0 && runs.every((c) => c.status === "completed");
    const allGreen = settled && !anyFailing;
    if (settled && anyFailing) {
      const red = runs
        .map((c) => `${c.name}:${c.conclusion ?? "completed"}`)
        .sort()
        .join("|");
      // Reported once per CALL even when an earlier call already delivered the
      // same red set: the agent called watch_pr while the build sits finished
      // and red, and blocking there means waiting out the whole window for a
      // change only the agent can cause. A call that started while jobs were
      // still running fires once, the moment they finish.
      const now = opts.now();
      if (
        st.redAt !== red ||
        st.redReportedAt === undefined ||
        now - st.redReportedAt >= SETTLED_RED_REMIND_MS
      ) {
        st.redAt = red;
        st.redReportedAt = now;
        events.push({
          type: "ci-settled-red",
          failing: runs
            .filter((c) => c.conclusion != null && FAILING_CONCLUSIONS.has(c.conclusion))
            .map((c) => c.name),
        });
      }
    } else if (checks !== null) {
      // A blind poll proves nothing either way. Anything else but settled-red (a re-run started, a new push) is a different
      // build: the next time it settles red is news again.
      st.redAt = undefined;
      st.redReportedAt = undefined;
    }
    if (allGreen) {
      const green = runs
        .map((c) => `${c.name}:${c.conclusion ?? "completed"}`)
        .sort()
        .join("|");
      if (st.greenAt !== green) {
        st.greenAt = green;
        events.push({ type: "ci-passed", names: runs.map((c) => c.name) });
      }
    }

    // `checks === null` is a failed read, NOT an empty check list — only a real
    // read of zero checks means the PR has no CI to wait for.
    if (
      checks !== null &&
      runs.length === 0 &&
      !st.notedNoChecks &&
      opts.now() - started >= NO_CHECKS_GRACE_MS
    ) {
      st.notedNoChecks = true;
      events.push({ type: "no-checks" });
    }
    // The reviewer queue. GitHub drops a reviewer's request the instant they
    // submit, and new commits do NOT re-queue them — so an open PR with an empty
    // queue is not "waiting for review", it is stopped. Report that rather than
    // burning the quiet window on a review that is never coming, which is the
    // whole reason this poll exists.
    if (!review) {
      // Couldn't read the queue this poll. Drop the timer: the grace window is a
      // claim about CONTINUOUS observation ("empty for a full minute"), and a
      // gap means we can't make it — the reviewer may well have been re-requested
      // while we were blind. Carrying the old timestamp lets the next readable
      // poll fire instantly off evidence we never actually had.
      st.queueEmptySince = undefined;
      // `notedStalled` deliberately survives. It is dedup memory for news already
      // delivered, and a read hiccup is not a reason to say the same thing twice.
    } else if (opts.expectReview === false || review.requested.length > 0) {
      // Someone IS on the hook (or nobody is meant to be): waiting is the right move, and the next time the
      // queue empties is news again.
      st.notedStalled = false;
      st.queueEmptySince = undefined;
    } else {
      st.queueEmptySince ??= opts.now();
      if (!st.notedStalled && opts.now() - st.queueEmptySince >= REVIEW_QUEUE_GRACE_MS) {
        st.notedStalled = true;
        events.push({ type: "review-stalled", reported: review.reported });
      }
    }

    // Dispatch's own reviewer stops on a per-PR ROUND CAP, and that stop is
    // permanent: once every round is claimed, `claimReviewAgent` refuses the
    // next one forever. Nothing above can see it. The reviewer queue can be full
    // of a request nothing will ever serve, so every GitHub-side signal reads
    // "a review is coming" while the sweep has quietly stopped spawning — and
    // the author blocks here for the whole window waiting on it.
    //
    // `undefined` = the row could not be read this poll. That is not the same
    // claim as "the cap is not spent", so the standing fact below is left
    // exactly as it was — same rule the reviewer queue follows for a blind poll.
    const spent = opts.reviewRounds ? await opts.reviewRounds().catch(() => undefined) : null;
    if (spent !== undefined) {
      // `null` threads is a failed read, not an empty list — claiming a PR is
      // landable off a thread list we never got would be a guess about the one
      // thing that blocks a merge.
      const openThreads = threads === null ? null : threads.filter((t) => !t.isResolved).length;
      const landable = allGreen && openThreads === 0;
      // The standing fact, refreshed every poll — the advice reads this even on
      // a call where the event below is deduped away.
      st.spent = spent && !spent.inFlight ? { ...spent, landable } : undefined;
      // Cleared together with it: a cap that is no longer spent (the human
      // raised it in project config) is news again the next time it fills.
      if (!st.spent) st.notedSpent = false;
      // Deduped differently in the two cases, on purpose.
      //
      // "The cap is spent and CI is still moving" is news exactly once: there is
      // still something real to wait for, so the watch says it and goes back to
      // waiting.
      //
      // "Spent AND landable" is not news, it is a STANDING state in which
      // nothing can arrive — no round can spawn, no check can change, no thread
      // can appear. Blocking on it would be a lie about what watching means, so
      // it re-reports on every call instead of going quiet for half an hour.
      if (st.spent && (landable || !st.notedSpent)) {
        st.notedSpent = true;
        const { round, maxRounds, posted } = st.spent;
        events.push({ type: "reviews-spent", round, maxRounds, posted, landable });
      }
    }

    for (const t of threads ?? []) {
      if (!t.isResolved && !st.threads.has(t.id)) {
        events.push({
          type: "review-comment",
          threadId: t.id,
          path: t.path,
          line: t.line ?? null,
          author: t.author,
          body: t.body,
        });
        st.threads.add(t.id);
      }
    }
    if (events.length) return { kind: "activity", state: merge, events };

    const remaining = deadline - opts.now();
    if (remaining <= 0) return { kind: "timeout", state: merge };
    if ((await sleep(Math.min(opts.intervalMs, remaining), opts.signals)) === "aborted") {
      return { kind: "aborted" };
    }
  }
}
