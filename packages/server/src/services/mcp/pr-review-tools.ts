/**
 * The tools a review round is worked with: `resolve_thread` and
 * `request_review` for the author, `post_review` for the reviewer.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { prReviewAgentView } from "@dispatch/shared";
import { logger } from "../../log.js";
import {
  REVIEW_RECOMMENDATIONS,
  inferRecommendation,
  withRecommendationHeadline,
  type ReviewRecommendation,
} from "../review-headline.js";
import { textResult } from "./tool-result.js";
import { tool, TERMINAL_STATES } from "./tool-kit.js";
import { type SubmitReviewOutcome, prToolResult } from "./pr-tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { explainEmptyReviewQueue } from "./pr-review-queue.js";

export function createPrReviewTools(ctx: ManagerMcpContext) {
  const resolveThread = tool(
    "resolve_thread",
    "Mark a PR review thread RESOLVED, optionally replying in the thread first. " +
      "Use this for every review comment you actually addressed — fixing the code " +
      "and replying is not enough, an unresolved thread still reads as outstanding " +
      "to the reviewer and blocks the merge. Pass the `threadId` watch_pr reported " +
      "with the comment. Prefer this over a hand-rolled `gh api graphql` mutation. " +
      "If you did NOT fix it (you disagree, or it's out of scope), reply with " +
      "`resolve: false` and leave the thread open for the human.",
    {
      threadId: z
        .string()
        .describe("The review thread's node id, as reported by watch_pr ('thread: …')."),
      reply: z
        .string()
        .optional()
        .describe(
          "Posted IN the thread before resolving. Say what you changed — a thread " +
            "resolved in silence tells the reviewer nothing.",
        ),
      resolve: z
        .boolean()
        .optional()
        .describe("Default true. Pass false to reply WITHOUT resolving."),
    },
    async (args): Promise<CallToolResult> => {
      const gh = ctx.github;
      if (!gh?.resolveThread) {
        return textResult("The resolve_thread tool is not available in this session.", true);
      }
      const threadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (!threadId) {
        return textResult(
          "resolve_thread requires a threadId — watch_pr reports one with every review " +
            "comment (the 'thread: …' line).",
          true,
        );
      }
      const reply = typeof args.reply === "string" ? args.reply.trim() : "";
      const shouldResolve = args.resolve !== false;
      if (!reply && !shouldResolve) {
        return textResult(
          "resolve_thread with `resolve: false` and no `reply` would do nothing at all.",
          true,
        );
      }

      // Reply BEFORE resolving: if the resolve fails, the reviewer still has the
      // answer. The other order can leave a thread closed with no explanation.
      if (reply) {
        if (!gh.replyToThread) {
          return textResult("Replying in a thread is not available in this session.", true);
        }
        try {
          await gh.replyToThread(threadId, reply);
        } catch (err) {
          return textResult(
            `Could not reply in thread ${threadId}: ${
              err instanceof Error ? err.message : String(err)
            }. The thread was NOT resolved.`,
            true,
          );
        }
      }
      if (!shouldResolve) {
        return prToolResult(
          "resolve_thread",
          {
            summary: "Replied and left the thread OPEN, as asked",
            ok: true,
            details: ["It still counts as outstanding and will block the merge."],
          },
          (await ctx.prRegistry?.snapshotByThread(threadId)) ?? null,
          {
            text:
              `Replied in thread ${threadId} and left it OPEN, as asked. It still counts as an ` +
              "outstanding thread and will block the merge until someone resolves it.",
          },
        );
      }
      let outcome: { dismissedReviews: number; dismissalError?: string };
      try {
        outcome = await gh.resolveThread(threadId);
      } catch (err) {
        return prToolResult(
          "resolve_thread",
          {
            summary: reply ? "Replied, but could not resolve the thread" : "Could not resolve the thread",
            ok: false,
            details: [err instanceof Error ? err.message : String(err)],
          },
          (await ctx.prRegistry?.snapshotByThread(threadId)) ?? null,
          {
            isError: true,
            text:
              `${reply ? "Replied, but could not resolve" : "Could not resolve"} thread ` +
              `${threadId}: ${err instanceof Error ? err.message : String(err)}.`,
          },
        );
      }
      if (outcome.dismissalError) {
        return prToolResult(
          "resolve_thread",
          {
            summary: "Resolved the thread, but could not clear changes requested",
            ok: false,
            details: [outcome.dismissalError],
          },
          (await ctx.prRegistry?.refreshByThread(threadId)) ?? null,
          {
            isError: true,
            text:
              `Resolved thread ${threadId}${reply ? " (reply posted)" : ""}, but could not ` +
              `clear Dispatch's changes-requested review: ${outcome.dismissalError}.`,
          },
        );
      }
      const cleared = outcome.dismissedReviews > 0;
      return prToolResult(
        "resolve_thread",
        {
          summary:
            `Resolved a review thread${reply ? " (reply posted)" : ""}` +
            (cleared ? " and cleared changes requested" : ""),
          ok: true,
          details: [
            ...(reply ? [reply] : []),
            ...(cleared
              ? [
                  `Dismissed ${outcome.dismissedReviews} internal changes-requested ` +
                    `review${outcome.dismissedReviews === 1 ? "" : "s"}.`,
                ]
              : []),
          ],
        },
        // Re-poll, not re-read: the resolve just happened, and a card that still
        // shows the thread outstanding is reporting the opposite of what the
        // tool just did.
        (await ctx.prRegistry?.refreshByThread(threadId)) ?? null,
        {
          text:
            `Resolved thread ${threadId}${reply ? " (reply posted)" : ""}. ` +
            (cleared ? "Cleared Dispatch's changes-requested flag. " : "") +
            "Resolve every thread you fixed, then call watch_pr again.",
        },
      );
    },
  );

  const postReview = tool(
    "post_review",
    "Submit a REVIEW on a pull request: a verdict, a summary, and inline comments " +
      "on specific lines. This is how Dispatch's own reviewer speaks, and the " +
      "inline comments are the point — each one becomes a review THREAD, which is " +
      "what makes it visible to watch_pr, resolvable with resolve_thread, and " +
      "blocking for approve_pr. The same findings posted as one issue comment have " +
      "none of those properties and will be scrolled past. Prefer this over a " +
      "hand-rolled `gh api … /reviews`. Do not use it to reply to an existing " +
      "thread — that is resolve_thread's job.",
    {
      number: z.number().describe("The PR number being reviewed."),
      body: z
        .string()
        .describe(
          "The review summary. For what does not belong on a single line — a problem " +
            "whose shape spans files, or what you could not check. Keep it short; if " +
            "every finding is inline, one sentence is right. An empty review with " +
            "'nothing blocking' is a legitimate result.",
        ),
      event: z
        .enum(["comment", "request_changes"])
        .optional()
        .describe(
          "Default 'comment'. Use 'request_changes' only for something that will " +
            "actually break or that you would not want merged as-is. Approving is " +
            "deliberately not offered. Every blocking finding must also appear in " +
            "`comments`; the body may summarize them but must not add an unthreaded blocker.",
        ),
      recommendation: z
        .enum(REVIEW_RECOMMENDATIONS)
        .optional()
        .describe(
          "What you advise the human to do. The server prints it as the review's headline " +
            "(✅ Approval recommended / ⚠️ Review recommended / ⛔ Changes recommended), so " +
            "do NOT write a headline in `body` yourself. 'approve' means nothing found that " +
            "should stop a merge. 'review' means it may be fine, but a human should read the " +
            "findings before merging. 'changes' means do not merge as-is. Pick it from what " +
            "you found, NOT from `event`: a reviewer that may not block still says 'changes' " +
            "when that is its advice. If you leave it out, it is inferred from `event` and the " +
            "number of findings.",
        ),
      comments: z
        .array(
          z.object({
            path: z.string().describe("Repo-relative path, exactly as it appears in the diff."),
            line: z
              .number()
              .describe(
                "Line in the NEW file. It must be a line this PR's diff actually " +
                  "touches — GitHub rejects anything else.",
              ),
            startLine: z
              .number()
              .optional()
              .describe("First line of a multi-line comment. Omit for a single line."),
            side: z
              .enum(["LEFT", "RIGHT"])
              .optional()
              .describe("Default RIGHT (the new file). LEFT comments on a removed line."),
            body: z
              .string()
              .describe(
                "The finding: what goes wrong, and the input or state that makes it " +
                  "go wrong. Not a summary of what the line does.",
              ),
          }),
        )
        .optional()
        .describe(
          "One entry per finding. A request_changes review must put EVERY blocking finding " +
            "here so resolving its threads can safely clear the verdict. For a cross-file " +
            "finding, choose the most relevant changed line and name the other files in body.",
        ),
      commitId: z
        .string()
        .optional()
        .describe("Head sha the review was written against, so GitHub dates it correctly."),
      repo: z
        .string()
        .optional()
        .describe("Optional 'owner/name' override; defaults to the chat's repo."),
    },
    async (args): Promise<CallToolResult> => {
      const gh = ctx.github;
      if (!gh?.submitReview) {
        return textResult(
          "The post_review tool is not available in this session. This project has no " +
            "Dispatch reviewer configured (`workflow.pr.reviewAgent` in " +
            "`.dispatch/project.yaml`).",
          true,
        );
      }
      const number =
        typeof args.number === "number" && Number.isInteger(args.number) ? args.number : NaN;
      if (!Number.isFinite(number) || number <= 0) {
        return textResult("post_review requires a positive integer PR number.", true);
      }
      const body = typeof args.body === "string" ? args.body.trim() : "";
      const comments = Array.isArray(args.comments) ? args.comments : [];
      // A review with neither a verdict sentence nor a finding says nothing at
      // all, and posting it would still clear `requireReview` — a rubber stamp
      // with a bot's name on it is worse than no review.
      if (!body && !comments.length) {
        return textResult(
          "post_review needs a `body`, inline `comments`, or both. An empty review would " +
            "still count as a review and clear this project's `requireReview` bar, which " +
            "makes it worse than not posting at all.",
          true,
        );
      }
      const repo =
        typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
      const event = args.event === "request_changes" ? "REQUEST_CHANGES" : "COMMENT";
      if (event === "REQUEST_CHANGES" && !comments.length) {
        return textResult(
          "A request_changes review needs at least one inline comment, and every blocking " +
            "finding must be threaded. Attach a cross-file finding to its most relevant " +
            "changed line and name the other files in that comment.",
          true,
        );
      }
      const recommendation: ReviewRecommendation =
        typeof args.recommendation === "string" &&
        (REVIEW_RECOMMENDATIONS as readonly string[]).includes(args.recommendation)
          ? (args.recommendation as ReviewRecommendation)
          : inferRecommendation(event, comments.length);
      // A ✅ headline over a blocking verdict would contradict itself on the
      // page, and a human trusting the headline would merge over a blocker.
      if (event === "REQUEST_CHANGES" && recommendation === "approve") {
        return textResult(
          "A request_changes review cannot recommend approval. Use recommendation " +
            "'changes', or post with event 'comment' if nothing actually blocks.",
          true,
        );
      }

      let res: SubmitReviewOutcome;
      try {
        res = await gh.submitReview(number, {
          event,
          body: withRecommendationHeadline(
            body || (recommendation === "approve" ? "No blocking findings." : ""),
            recommendation,
          ),
          comments,
          commitId: typeof args.commitId === "string" ? args.commitId : undefined,
        }, repo);
      } catch (err) {
        return textResult(
          `Could not post the review on PR #${number}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          true,
        );
      }

      if (!res.posted) {
        return prToolResult(
          "post_review",
          {
            summary: `Could not post the review on PR #${number}`,
            ok: false,
            details: [res.error ?? "GitHub refused the review"],
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          {
            isError: true,
            text:
              `Could not post the review on PR #${number}: ${res.error ?? "GitHub refused it"}. ` +
              "If it names a line, that line is not part of this PR's diff — re-check it " +
              "against the diff and post again. Do NOT fall back to `gh api`.",
          },
        );
      }

      // The row's completion signal. Best-effort and BEFORE the reporting below,
      // so a catalog write cannot change what the agent is told happened.
      await ctx.prRegistry
        ?.notePostedReview(number, repo, {
          findings: comments.length,
          event: res.event ?? event,
        });

      const details: string[] = [];
      // A downgrade is REPORTED, never silent: the agent asked to block a merge
      // and did not, and finding that out from the PR page later is the kind of
      // surprise that makes a tool untrustworthy.
      if (res.event && res.event !== event) {
        details.push(
          `posted as ${res.event.toLowerCase().replace(/_/g, " ")} rather than ` +
            `${event.toLowerCase().replace(/_/g, " ")} — GitHub does not allow that verdict ` +
            "on your own pull request",
        );
      }
      if (res.droppedComments) {
        details.push(
          `${res.droppedComments} finding(s) could not be attached to their lines and were ` +
            "folded into the summary — GitHub rejected the positions as outside the diff",
        );
      }
      if (comments.length && !res.droppedComments) {
        details.push(`${comments.length} inline comment(s), each now an open review thread`);
      }

      return prToolResult(
        "post_review",
        {
          summary: `Reviewed PR #${number}${
            comments.length ? ` — ${comments.length} finding(s)` : " — nothing blocking"
          }`,
          ok: true,
          details,
        },
        // Re-poll rather than re-read: the threads this review just created are
        // the whole result, and a card that doesn't show them is reporting the
        // state from before the tool ran.
        (await ctx.prRegistry?.refresh(number, repo)) ?? null,
        {
          text:
            `Posted a ${(res.event ?? event).toLowerCase().replace(/_/g, " ")} review on PR ` +
            `#${number}${res.url ? ` (${res.url})` : ""}.` +
            (details.length ? `\n${details.map((d) => `  · ${d}`).join("\n")}` : "") +
            "\n\nYou are done with this PR. Do NOT resolve the threads you just opened — " +
            "that is the author's half of the loop.",
        },
      );
    },
  );

  const requestReview = tool(
    "request_review",
    "Put reviewers back on the hook for a PR. GitHub CLEARS a reviewer's request " +
      "the moment they submit a review, and pushing fix commits does NOT re-queue " +
      "them — so after you address a review round, nobody is waiting to look at it " +
      "and watch_pr will report reviewStalled:true. Call this AFTER pushing your " +
      "fixes and resolving the threads you addressed, then go back to watch_pr. " +
      "Do not call it before your fixes are pushed: you'd be asking for a review of " +
      "the code they already rejected. It RE-READS the queue afterwards and tells " +
      "you who is actually on the hook — GitHub can accept the request and queue " +
      "nobody, and going back to watch_pr on that is a guaranteed dead wait. " +
      "If Dispatch's reviewer has already spent its rounds on this PR, this REFUSES " +
      "and says so: the review requirement is met and the next call is approve_pr, " +
      "not another round. Pass `extraRounds` only if you genuinely need one more.",
    {
      number: z.number().describe("The PR number."),
      extraRounds: z
        .number()
        .int()
        .min(1)
        .max(3)
        .optional()
        .describe(
          "Buy N MORE review rounds on this PR after its cap is spent. Only needed " +
            "when this tool has already told you the rounds are spent — the cap is " +
            "there because two completed rounds ARE the requirement, so reach for " +
            "this when a round died without reviewing or the code changed " +
            "substantially since, not to keep asking until you like the answer. " +
            "Raises the cap for THIS PR only; the project's policy is untouched.",
        ),
      reviewers: z
        .array(z.string())
        .optional()
        .describe(
          "Logins or 'org/team' slugs. Defaults to this project's configured " +
            "reviewers (`workflow.pr.reviewers`).",
        ),
      repo: z
        .string()
        .optional()
        .describe("Optional 'owner/name' override; defaults to the chat's repo."),
    },
    async (args): Promise<CallToolResult> => {
      const gh = ctx.github;
      if (!gh?.requestReviewers) {
        return textResult("The request_review tool is not available in this session.", true);
      }
      const number =
        typeof args.number === "number" && Number.isInteger(args.number) ? args.number : NaN;
      if (!Number.isFinite(number) || number <= 0) {
        return textResult("request_review requires a positive integer PR number.", true);
      }
      const repo =
        typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
      const askedAll = (
        Array.isArray(args.reviewers) && args.reviewers.length
          ? args.reviewers
          : (gh.defaultReviewers ?? [])
      )
        .map((r) => String(r).trim())
        .filter(Boolean);
      // Everyone on the list who is NOT Dispatch's own reviewer. The spent-cap
      // refusal below is about that one account, and must not swallow the rest:
      // on a project asking both a machine account and a human, a spent Dispatch
      // cap used to abort the whole call, report success, and never queue the
      // human the agent explicitly named.
      const mine = gh.reviewAgentLogin?.toLowerCase();
      const others = mine ? askedAll.filter((r) => r.toLowerCase() !== mine) : askedAll;

      // Dispatch's round cap, BEFORE anything is asked of GitHub.
      //
      // Re-queueing a reviewer whose rounds are spent is not merely futile, it
      // is destructive: the request lands on the row, `prReviewAgentView` reads
      // it as `queued`, and `watch_pr` then blocks on a round `claimReviewAgent`
      // will never grant. Worse, GitHub drops the reviews already filed out of
      // `latestReviews` the moment their author is re-requested — which is how
      // PR #147 went from "reviewed twice, landable" to `approve_pr` refusing it
      // for `no-review`. The cheapest fix for all of that is to not make the
      // request.
      const roundState = ctx.prRegistry?.reviewAgent
        ? await ctx.prRegistry.reviewAgent(number, repo)
        : null;
      const roundView = prReviewAgentView(roundState ?? undefined);
      const extraRounds =
        typeof args.extraRounds === "number" && Number.isInteger(args.extraRounds)
          ? Math.min(3, Math.max(1, args.extraRounds))
          : 0;
      const capSpent = roundView?.roundsSpent === true && !extraRounds;
      // Refuse the CALL only when there is nobody else left to ask. With others
      // on the list the request still goes out — minus Dispatch's own reviewer,
      // whose re-queueing is the destructive part.
      if (capSpent && others.length === 0) {
        const cap = roundView.maxRounds ?? roundView.round;
        return prToolResult(
          "request_review",
          {
            summary: `PR #${number} has had every review round it gets`,
            ok: true,
            details: [
              `${roundView.round} of ${cap} rounds spent` +
                (roundView.posted ? "" : " — none of them posted a review"),
            ],
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          {
            text:
              `Not requesting another review on PR #${number}. Dispatch's reviewer has ` +
              `spent all ${cap} of its ${cap} rounds` +
              (roundView.posted
                ? `, and the review requirement for this PR is MET. Re-queueing the ` +
                  "reviewer now would only hide the reviews it already filed (GitHub " +
                  "drops a review from `latestReviews` the moment its author is " +
                  "re-requested) and make `approve_pr` refuse a PR that is ready.\n\n" +
                  "Address any open threads, then call `mcp__dispatch-github__approve_pr`."
                : " and none of them posted a review — check the reviewer chat. No " +
                  "further round can spawn on its own.") +
              "\n\nIf you genuinely need another round — a reviewer chat died, or the " +
              "code has changed substantially since — call this again with " +
              "`extraRounds: 1`. That raises the cap for THIS PR only.\n" +
              JSON.stringify({
                number,
                requested: [],
                reviewsSpent: true,
                rounds: roundView.round,
                maxRounds: cap,
                posted: roundView.posted,
                requirementMet: roundView.posted,
              }),
          },
        );
      }
      // A grant CLEARS the head dedup, which is what makes it work on the
      // unchanged head a dead reviewer leaves behind — and would also let a
      // second round spawn beside one still writing. So the one state it must
      // refuse is a round that is genuinely running: claimed, unposted, and a
      // reviewer chat we can still see. Waiting is the answer there, not a
      // second reviewer on the same diff.
      if (extraRounds && roundView?.phase === "running") {
        const live = roundView.chatId ? ctx.broker.getStatus(roundView.chatId) : undefined;
        if (live !== undefined && !TERMINAL_STATES.has(live)) {
          return prToolResult(
            "request_review",
            {
              summary: `A review round is already running on PR #${number}`,
              ok: false,
              details: [`round ${roundView.round} is claimed and still writing`],
            },
            (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
            {
              isError: true,
              text:
                `Not granting an extra round on PR #${number}: round ${roundView.round} is ` +
                "claimed and its reviewer chat is still running. A second round beside it " +
                "would put two reviewers on the same diff. Call `mcp__dispatch-github__watch_pr` " +
                "and wait for the one in flight; ask again only if it finishes without " +
                "posting.\n" +
                JSON.stringify({ number, requested: [], reviewRunning: true }),
            },
          );
        }
      }
      if (extraRounds && ctx.prRegistry?.raiseReviewRoundCap) {
        await ctx.prRegistry.raiseReviewRoundCap(number, repo, extraRounds);
      }

      // With a spent cap we ask everyone EXCEPT Dispatch's own reviewer; that
      // one name is the whole reason the cap matters.
      const asked = capSpent ? others : askedAll;
      // Dispatch's own reviewer, where the project configured one with no GitHub
      // account to queue. Asked ALONGSIDE the GitHub reviewers rather than
      // instead of them: a project can genuinely want both, and it is the same
      // verb either way — which is the point of routing it through this tool
      // instead of adding a second one the loop instructions would have to teach.
      const local =
        gh.requestReviewAgent && !capSpent
          ? await gh.requestReviewAgent(number, repo).catch(logger("pr-registry").fallback({
              ok: false,
              detail: "Dispatch's reviewer could not be asked",
            }, "reviewer request failed", { number, repo }))
          : null;
      // Said alongside whatever DID get requested, so a spent cap is never
      // silent just because somebody else was still askable.
      const spentNote = capSpent
        ? ` Dispatch's own reviewer was NOT asked: it has spent all ` +
          `${roundView?.maxRounds ?? roundView?.round} of its rounds on this PR` +
          (roundView?.posted
            ? ", so the review requirement is already met. Pass `extraRounds` if you " +
              "genuinely need another round from it."
            : " and none of them posted a review — check the reviewer chat.")
        : "";

      // An empty list is a CONFIG problem, not a call to retry with. Saying so
      // here stops the loop where an agent re-requests nothing and re-watches.
      // Unless Dispatch's own reviewer took it — then somebody IS on the hook,
      // and "nobody will ever be asked" would be false.
      if (!asked.length && local?.ok) {
        return prToolResult(
          "request_review",
          {
            summary: `Asked Dispatch's reviewer to look at PR #${number}`,
            ok: true,
            details: [local.detail],
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          {
            text:
              `Asked Dispatch's own reviewer to look at PR #${number}. ${local.detail}. ` +
              "Now call `mcp__dispatch-github__watch_pr` to wait for it to report.",
          },
        );
      }
      if (!asked.length) {
        return textResult(
          "No reviewers to request: none were passed and this project asks none " +
            "(`workflow.pr.reviewers` in `.dispatch/project.yaml` is empty, or every " +
            "reviewer in it is switched off). Nobody will ever be asked to review here — " +
            "that's a config fix, not something to retry.",
          true,
        );
      }

      let res: { requested: string[]; failed: Array<{ reviewer: string; error: string }> };
      try {
        res = await gh.requestReviewers(number, asked, repo);
      } catch (err) {
        return prToolResult(
          "request_review",
          {
            summary: `Could not request review on PR #${number}`,
            ok: false,
            details: [err instanceof Error ? err.message : String(err)],
          },
          (await ctx.prRegistry?.snapshot(number, repo)) ?? null,
          {
            isError: true,
            text: `Could not request review on PR #${number}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        );
      }
      const lines: string[] = [];
      for (const f of res.failed) {
        lines.push(`  · ⚠ could not ask ${f.reviewer}: ${f.error}`);
      }
      if (local) lines.push(`  · ${local.ok ? "" : "⚠ "}${local.detail}`);
      if (spentNote) lines.push(`  ·${spentNote}`);

      // VERIFY, don't trust the status code. GitHub answers 200 for this POST and
      // can still queue nobody — observed asking Copilot for a re-review after it
      // had already reported: exit 0, `requested_reviewers: []`. Reporting that as
      // success is the worst possible outcome here, because it sends the agent
      // back to watch_pr to wait on the empty queue this tool exists to refill.
      const queue = await gh.pollPrState(number, repo).catch(() => null);
      const onHook = queue?.review?.requested ?? null;
      // Built here because it needs `onHook`, and consumed by the advice below.
      // Undefined when the queue is not empty — there is nothing to explain.
      const emptyQueue =
        onHook !== null && !onHook.length
          ? await explainEmptyReviewQueue({
              asked,
              onHook,
              // `everReported`, not `reported`. An earlier accepted re-request
              // supersedes a filed review out of `latestReviews` and that state
              // PERSISTS once the request itself is gone — so `reported` can be
              // empty on a PR that has genuinely been reviewed, which is #147's
              // failure and precisely the lie this function exists to stop.
              // `everReported` also drops PENDING and the PR's own author.
              // Falls back only for a binding that predates the field.
              everReviewed: (queue?.review?.everReported ?? queue?.review?.reported ?? []).some(
                (r) => r.state !== "PENDING",
              ),
              // The other half of the same question, which GitHub cannot answer:
              // under `self` identity Dispatch's round IS the review, and it is
              // filtered out of both lists above as an author review. Handed
              // over whole rather than reduced here, because the bar is
              // `roundsSpent && posted` and only the explainer should decide.
              dispatchRounds: roundView
                ? {
                    posted: roundView.posted,
                    roundsSpent: roundView.roundsSpent,
                    round: roundView.round,
                    maxRounds: roundView.maxRounds,
                  }
                : undefined,
              reviewAgentProblem: roundView?.problem,
              copilotQuota: gh.copilotQuota?.bind(gh),
              hadFailures: res.failed.length > 0,
            })
          : undefined;
      if (onHook !== null) {
        if (onHook.length) {
          lines.push(`  · now awaiting review from ${onHook.join(", ")}`);
        } else {
          lines.push(
            "  · ⚠ the reviewer queue is STILL EMPTY — GitHub answered success and queued nobody",
          );
          for (const cause of emptyQueue?.causes ?? []) lines.push(`  · ${cause}`);
        }
      } else if (res.requested.length) {
        lines.push(`  · asked ${res.requested.join(", ")} (queue not re-read)`);
      }

      // Persist a refusal of OUR reviewer. `res.failed` is already the per-reviewer
      // verdict; the binding matches it against the configured login. Best-effort
      // — a catalog write must not change what the agent is told happened.
      await ctx.prRegistry
        ?.noteReviewRequestError(number, repo, res.failed);

      // Truth is what's on the hook now. Only fall back to "gh said ok" when the
      // queue genuinely couldn't be re-read. Dispatch's own reviewer counts as
      // on the hook even so: it never appears in GitHub's queue, and reading an
      // empty queue as "nobody is coming" while a reviewer is starting up is the
      // same false stall the queue code already exists to prevent.
      const ok =
        (onHook !== null ? onHook.length > 0 : res.requested.length > 0) || Boolean(local?.ok);
      const advice = ok
        ? "Now call `mcp__dispatch-github__watch_pr` again to wait for their review." +
          (spentNote && roundView?.posted
            ? " Do not wait on Dispatch's own reviewer — its rounds are spent and the " +
              "review bar is already met."
            : "")
        : (emptyQueue?.advice ??
          "Fix the reviewer names or the project's `workflow.pr.reviewers`; retrying the " +
            "same list will fail the same way.");
      return prToolResult(
        "request_review",
        {
          summary: ok
            ? `Review requested on PR #${number}`
            : `Nobody is queued on PR #${number}`,
          ok,
          details: lines.map((line) => line.replace(/^\s*·\s*/, "").trim()),
        },
        // Re-poll: the reviewer queue is the thing that just changed, and it is
        // the first thing the card shows.
        (await ctx.prRegistry?.refresh(number, repo)) ?? null,
        {
          isError: !ok,
          text:
            `${ok ? `Review requested on PR #${number}.` : `Nobody is queued on PR #${number}.`}\n` +
            `${lines.join("\n")}\n\n${advice}\n` +
            JSON.stringify({
              number,
              requested: onHook ?? res.requested,
              failed: res.failed,
              verified: onHook !== null,
            }),
        },
      );
    },
  );

  return { resolveThread, postReview, requestReview };
}
