/**
 * Why nobody is on the hook to review a pull request after `request_review`
 * asked for someone — GitHub accepts a request and can still queue nobody.
 */
import type { CopilotQuotaFacts } from "./pr-tool-kit.js";

/** A login as either half of a reviewer comparison may spell it. */
function normalizeLogin(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/, "");
}

/** Copilot's review bot, under any of the spellings GitHub gives it. */
function isCopilotReviewer(login: string): boolean {
  return normalizeLogin(login).startsWith("copilot");
}

/**
 * Why is the review queue empty, in words an agent can act on.
 *
 * WHY this is a function rather than a string at each call site. Three separate
 * failures produce a byte-identical empty queue, and the tools used to print one
 * guess covering all of them: *"a bot reviewer often refuses a re-request on a
 * head it has already reviewed; ask a human, or land the PR on the review you
 * already have."* On `hivebreak` #192 every clause of that was false — nobody
 * had ever reviewed it, so there was no review to land on, and the reviewer had
 * been dropped because the account's Copilot budget was spent. The agent
 * followed the advice it was given and put an unreviewed merge in front of the
 * human as though a review had happened.
 *
 * So each cause gets named separately, and the one fact that decides what is
 * even POSSIBLE next — has anybody reviewed this at all — is stated rather than
 * assumed.
 */
export async function explainEmptyReviewQueue(opts: {
  /** Logins this call asked GitHub for. */
  asked: readonly string[];
  /** Logins actually on the hook afterwards (already known to be missing some). */
  onHook: readonly string[];
  /** Has ANY review ever been submitted on this PR, by anyone but its author? */
  everReviewed: boolean;
  /**
   * Dispatch's own round record, as `prLandingBlockers` reads it.
   *
   * The second, independent way `pr.requireReview` is met, and under `self`
   * identity the ONLY way — a self-review is authored by the PR author, so it
   * is filtered out of both `reported` and `everReported`. Without it this
   * function said "NOBODY has reviewed this PR at any point" and sent the agent
   * to ask the human to waive a review that had happened.
   *
   * BOTH fields, because the bar is `roundsSpent && posted` (`roundsMetIt`) and
   * `posted` alone is weaker. On the default `maxRounds: 4`, a posted round 1
   * has `posted` true and `roundsSpent` false: claiming the bar was met there
   * asserted the opposite of the `no-review` `approve_pr` was about to raise —
   * this function's own failure mode, inverted a second time.
   */
  dispatchRounds?: { posted: boolean; roundsSpent: boolean; round: number; maxRounds?: number };
  /** `resolveReviewer`'s complaint, when Dispatch's own reviewer cannot run here. */
  reviewAgentProblem?: string;
  /** Best-effort Copilot budget read — only consulted if Copilot was dropped. */
  copilotQuota?: () => Promise<CopilotQuotaFacts | null>;
  /**
   * GitHub refused one or more reviewers by name, rather than silently dropping
   * them. A different fix from everything else here — the list itself is wrong —
   * so the advice has to keep saying so.
   */
  hadFailures?: boolean;
}): Promise<{ causes: string[]; advice: string }> {
  const queued = new Set(opts.onHook.map(normalizeLogin));
  const dropped = opts.asked.filter((a) => !queued.has(normalizeLogin(a)));
  const causes: string[] = [];

  // First, because it is the only cause that is permanent AND fixable in this
  // repo's own config — every other line below describes something on GitHub.
  if (opts.reviewAgentProblem) {
    causes.push(`Dispatch's own reviewer cannot run here: ${opts.reviewAgentProblem}`);
  }

  const copilot = dropped.filter(isCopilotReviewer);
  if (copilot.length) {
    // Only NOW is the undocumented budget endpoint worth calling: we already
    // know a Copilot reviewer went missing, so a null read costs one wasted
    // `gh` call on a path that is already failing.
    const quota = await opts.copilotQuota?.().catch(() => null);
    if (quota?.exhausted) {
      const usage =
        quota.used != null && quota.entitlement != null
          ? ` (${quota.used} of ${quota.entitlement} used`
          : " (spent";
      causes.push(
        `${copilot.join(", ")} was dropped by GitHub because this account's Copilot ` +
          `premium-request budget is exhausted${usage}` +
          (quota.resetDate ? `, resets ${quota.resetDate}` : "") +
          "). Copilot code review costs one premium request per review, and with none left " +
          "GitHub accepts the request and queues nobody rather than refusing it. No Copilot " +
          "review can arrive until the budget resets, or until premium-request overage is " +
          "enabled in GitHub billing. This is NOT something to retry.",
      );
    } else {
      causes.push(
        `${copilot.join(", ")} was dropped by GitHub, which answers success either way. ` +
          "The usual causes, in order: the account's Copilot premium-request budget is spent " +
          "(github.com/settings/billing), Copilot code review is not enabled for this " +
          "repository, or the bot is declining to re-review a head it has already reported on.",
      );
    }
  }

  const humans = dropped.filter((d) => !isCopilotReviewer(d));
  if (humans.length) {
    causes.push(
      `${humans.join(", ")} ${humans.length === 1 ? "was" : "were"} not queued. GitHub only ` +
        "accepts a review request for a collaborator on the repo — check the account name and " +
        "its access.",
    );
  }

  // The load-bearing fact, and the one the old advice got wrong. Stated even
  // when nothing above could be diagnosed, because it decides what is possible
  // next regardless of WHY the queue is empty.
  //
  // Both sources of review evidence are consulted, or this asserts the opposite
  // of what `approve_pr` is about to do — see `dispatchRounds`. The bar is
  // `roundsSpent && posted`, spelled the same way `prLandingBlockers` spells it.
  const rounds = opts.dispatchRounds;
  const roundsMetBar = rounds?.posted === true && rounds.roundsSpent;
  const reviewed = opts.everReviewed || roundsMetBar;
  causes.push(
    opts.everReviewed
      ? "This PR does already carry a submitted review, so the review bar may be met even " +
          "with the queue empty."
      : roundsMetBar
        ? "Dispatch's own reviewer has posted and spent its rounds on this PR, which satisfies " +
          "`pr.requireReview` on its own. GitHub's review list does not show it under `self` " +
          "identity — a self-review is authored by the PR author and is filtered out."
        : rounds?.posted
          ? // Reviewed, but not by enough to clear the bar. Saying "nobody has
            // reviewed" here would be false, and saying the bar is met would be
            // the `no-review` refusal in disguise — so say which it is, and that
            // another round is still available, because that is the way out that
            // does not involve a waiver.
            `Dispatch's own reviewer has posted round ${rounds.round}` +
            (rounds.maxRounds ? ` of ${rounds.maxRounds}` : "") +
            ", but `pr.requireReview` is only met once its rounds are SPENT — so this does " +
            "not clear the bar yet, and another round can still run. Not a case for a waiver."
          : "NOBODY has reviewed this PR at any point — there is no existing review to fall back on.",
  );

  const advice =
    "Do NOT call watch_pr — it would block on an empty queue — and do NOT re-call " +
    "request_review, which will fail identically. " +
    // Kept verbatim from before this function existed: a NAMED refusal is the
    // one empty queue whose fix really is "the list is wrong", and folding it
    // into the generic advice below would lose the only actionable sentence.
    (opts.hadFailures || humans.length
      ? "Fix the reviewer names or the project's `workflow.pr.reviewers`; retrying the " +
        "same list will fail the same way. "
      : "") +
    (reviewed
      ? "If no threads are outstanding, land it on the review it already has — call " +
        "`approve_pr`, which counts both GitHub's reviews and Dispatch's completed rounds. " +
        "Do NOT ask the human to waive a review that happened."
      : "The review requirement cannot be met as things stand. Fix a cause above if you can; " +
        "otherwise put the waiver to the human with `mcp__dispatch-confirm__ask_user` and only " +
        "then call `approve_pr({ allowNoReview: true })` — telling them plainly that nobody " +
        "has reviewed this PR.");
  return { causes, advice };
}
