/**
 * `watch_pr` — wait on a pull request and return the moment it needs the agent.
 * The polling loop is pr-watch.ts; this holds the per-session memory of what was
 * already reported and turns each piece of news into a result.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  WATCH_PR_DEFAULT_TIMEOUT_SECONDS,
  WATCH_PR_POLL_INTERVAL_MS,
  WATCH_PR_TIMEOUT_CAP_SECONDS,
  prReviewAgentView,
  type PrSnapshot,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import { textResult } from "./tool-result.js";
import { tool, clampSeconds, extraSignal, steerInterrupt, steeredResult } from "./tool-kit.js";
import { SETTLED_RED_REMIND_MS, type WatchPrState, watchForPrActivity } from "./pr-watch.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { prToolResult } from "./pr-tool-kit.js";
import { spentReviewRounds, describeReviewAgent } from "./pr-review-agent.js";

/** How often `watch_pr` re-polls a PR's checks / review threads / merge state. */
export const PR_POLL_INTERVAL_MS = WATCH_PR_POLL_INTERVAL_MS;

/** One-line, length-bounded rendering of a review comment body for the summary. */
function firstLine(body: string | undefined, max = 200): string {
  const line = (body ?? "").split("\n").find((l) => l.trim()) ?? "";
  const trimmed = line.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

export function createPrWatchTools(ctx: ManagerMcpContext) {
  // Per-session dedup memory for watch_pr, keyed `${repo}#${number}`. Lives for
  // the life of this session's MCP server, so it survives the agent's repeated
  // watch_pr calls and never re-reports a check/comment it already handed over.
  const watchState = new Map<string, WatchPrState>();

  const watchPr = tool(
    "watch_pr",
    "Watch a GitHub pull request and RETURN THE INSTANT it needs you — a CI check " +
      "fails, ALL checks finish green, ALL checks finish with any red (ciSettledRed — " +
      "repeated every few minutes while it stays red, since a finished build can't " +
      "change by waiting), a new review comment/thread appears, or the " +
      "PR is merged/closed. This is the ONE correct way to wait on or react to a " +
      "PR: do NOT hand-roll a `gh pr view` / `gh pr checks` sleep loop, and do NOT " +
      "launch a background Bash or Monitor task to watch it. Safe to call AFTER CI " +
      "has already finished — it polls immediately and returns the current verdict " +
      "rather than waiting for the next change. Call it in a LOOP — it blocks until " +
      "something is actionable, then returns (done:false) with either work to do " +
      "(failing checks, new comments) or checksPassing:true meaning CI is green and " +
      "you can merge; act, then call watch_pr AGAIN. Each check result and comment " +
      "is reported only once, so repeated calls surface each NEW round instead of " +
      "going silent or re-firing the same news. It also watches the REVIEWER QUEUE: " +
      "if no reviewer is actually on the hook it returns reviewStalled:true rather " +
      "than blocking on a review that will never arrive (GitHub clears a reviewer's " +
      "request when they submit, and your fix commits do NOT re-queue them — use " +
      "request_review). It watches Dispatch's OWN reviewer too: when that reviewer " +
      "has spent its per-PR round cap it returns reviewsSpent:true, which is a " +
      "DIFFERENT problem with a different answer — no further round can ever spawn, " +
      "so request_review refuses there (and re-queueing a spent reviewer would only " +
      "hide the reviews it already filed), and if CI is green with no open thread it " +
      "also returns landableOnChecks:true, meaning go straight to approve_pr. " +
      "It returns done:true only when the PR merges or closes — " +
      "keep calling until then and you'll never miss a late review round.",
    {
      number: z.number().describe("The PR number to watch."),
      repo: z
        .string()
        .optional()
        .describe("Optional 'owner/name' override; defaults to the chat's repo."),
      timeoutSeconds: z
        .number()
        .optional()
        .describe(
          `Max quiet window before returning with no new activity (default ` +
            `${WATCH_PR_DEFAULT_TIMEOUT_SECONDS}s, cap ${WATCH_PR_TIMEOUT_CAP_SECONDS}s). On a quiet ` +
            `timeout you get done:false/timedOut:true — just call watch_pr again to resume.`,
        ),
    },
    async (args, extra): Promise<CallToolResult> => {
      if (!ctx.github) {
        return textResult("The watch_pr tool is not available in this session.", true);
      }
      const number =
        typeof args.number === "number" && Number.isInteger(args.number) ? args.number : NaN;
      if (!Number.isFinite(number) || number <= 0) {
        return textResult("watch_pr requires a positive integer PR number.", true);
      }
      const repo =
        typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
      const timeoutSeconds = clampSeconds(
        args.timeoutSeconds ?? WATCH_PR_DEFAULT_TIMEOUT_SECONDS,
        WATCH_PR_TIMEOUT_CAP_SECONDS,
      );

      const key = `${repo ?? ""}#${number}`;
      let st = watchState.get(key);
      if (!st) {
        st = { checks: new Map(), threads: new Set() };
        watchState.set(key, st);
      }

      // Advertise the watch in the UI header (reuses the working-status surface).
      ctx.bus.publish({
        type: "chat-status",
        chatId: ctx.chatId,
        status: "running",
        activity: {
          state: "tool",
          label: `watching PR #${number}${repo ? ` (${repo})` : ""}`,
          toolName: "watch_pr",
        },
      });

      const steer = steerInterrupt(ctx);
      // Declared for the scheduler: a reviewer chat spawned for THIS PR is what
      // we are stuck on, so if it is queued it goes ahead of unrelated work.
      ctx.broker.noteWaitingOn(ctx.chatId, { pr: number }, true);
      let outcome: Awaited<ReturnType<typeof watchForPrActivity>>;
      try {
        outcome = await watchForPrActivity(ctx.github, number, repo, st, {
        intervalMs: PR_POLL_INTERVAL_MS,
        timeoutMs: timeoutSeconds * 1000,
        signals: [ctx.signal, extraSignal(extra), steer.signal],
        now: ctx.now ?? (() => Date.now()),
        expectReview: ctx.prCreate?.expectReview,
        onPoll: () => void ctx.prRegistry?.noteWatched(number, repo)
          .catch(logger("pr-registry").swallow("watch_pr poll record failed", { repo, number })),
        reviewRounds: async () =>
          spentReviewRounds(
            (await ctx.prRegistry?.reviewAgent(number, repo)) ?? null,
            {
              statusOf: (id) => ctx.broker.getStatus(id),
              now: (ctx.now ?? Date.now)(),
            },
          ),
      });
      } finally {
        ctx.broker.noteWaitingOn(ctx.chatId, { pr: number }, false);
      }

      steer.dispose();

      /** The PR as it stands at the moment we answer — watch_pr's whole subject. */
      const snap = async (): Promise<PrSnapshot | null> =>
        (await ctx.prRegistry?.snapshot(number, repo)) ?? null;

      if (outcome.kind === "aborted" && steer.steered()) {
        // Still a card (the snapshot is worth having), but the prose is the
        // steered wording: the agent must know the message comes next and the
        // watch is unfinished, or it reads "cancelled" as "stop watching".
        const text = steeredResult(
          `Watching PR #${number}`,
          "call watch_pr again afterwards if the PR still needs watching.",
        );
        return prToolResult(
          "watch_pr",
          { summary: `Watch on PR #${number} interrupted by a new user message.`, ok: true, details: [] },
          await snap(),
          { text: text.content[0]?.type === "text" ? text.content[0].text : "" },
        );
      }
      if (outcome.kind === "aborted") {
        return prToolResult(
          "watch_pr",
          {
            summary: `Watch on PR #${number} was cancelled after being interrupted.`,
            ok: true,
            details: [],
          },
          await snap(),
        );
      }
      if (outcome.kind === "error") {
        return prToolResult(
          "watch_pr",
          { summary: `Could not watch PR #${number}`, ok: false, details: [outcome.error] },
          await snap(),
          {
            isError: true,
            text:
              `Could not watch PR #${number}: ${outcome.error}. Check the number and, ` +
              "if the repo can't be auto-detected here, pass `repo` as 'owner/name'.",
          },
        );
      }
      if (outcome.kind === "terminal") {
        const s = outcome.state;
        // The PR settled (merged/closed) — mark the chat so its dot reads green
        // ("PR done") once the agent finishes and returns to idle.
        ctx.broker.markPrWatched(ctx.chatId, {
          number: s.number,
          state: s.merged ? "merged" : "closed",
        });
        // A merge (usually the auto-merge job's, not ours) means the trunk moved;
        // tell the manager so the primary checkout can fast-forward to it.
        if (s.merged) ctx.github.notePrMerged?.();
        return prToolResult(
          "watch_pr",
          {
            summary: `PR #${s.number} ${s.merged ? "merged" : "closed"}`,
            ok: true,
            details: s.mergedAt ? [`Merged at ${s.mergedAt}`] : [],
          },
          // Refresh rather than read: the PR just reached a terminal state, and a
          // card still saying "open" on the very row announcing the merge is the
          // one bit of staleness nobody would forgive.
          (await ctx.prRegistry?.refresh(number, repo)) ?? (await snap()),
          { text:
          `PR #${s.number} reached terminal state "${s.state}"${s.merged ? " (merged)" : ""}. ` +
            `Watch complete — no need to call watch_pr again.\n` +
            JSON.stringify({
              number: s.number,
              state: s.state,
              merged: s.merged,
              done: true,
              ...(s.mergedAt ? { mergedAt: s.mergedAt } : {}),
            }) },
        );
      }
      // Dispatch's own reviewer, stated on every non-terminal return. A quiet
      // timeout or a green-CI return used to say nothing about it, so a round
      // that was queued or mid-diff looked exactly like one never requested —
      // and agents re-requested it. See `describeReviewAgent`.
      const review = ctx.prRegistry?.reviewAgent
        ? describeReviewAgent(
            await ctx.prRegistry.reviewAgent(number, repo),
            {
              statusOf: (id) => ctx.broker.getStatus(id),
              now: (ctx.now ?? Date.now)(),
            },
          )
        : null;
      const reviewLine = review ? `  ⧗ Dispatch's reviewer: ${review.line}` : null;

      if (outcome.kind === "timeout") {
        const s = outcome.state;
        return prToolResult(
          "watch_pr",
          {
            summary: `No new activity on PR #${number} for ${timeoutSeconds}s`,
            ok: true,
            details: [`Still ${s.state}.`, ...(reviewLine ? [reviewLine.trim()] : [])],
          },
          await snap(),
          { text:
          `No new activity on PR #${number} in the last ${timeoutSeconds}s (still ` +
            `${s.state}). Call watch_pr again to keep watching until it merges.\n` +
            (reviewLine ? `${reviewLine}\n` : "") +
            JSON.stringify({
              number,
              state: s.state,
              done: false,
              timedOut: true,
              events: [],
              ...(review ? { reviewAgent: review.json } : {}),
            }) },
        );
      }

      // activity — new checks/comments to act on, or CI going green, then re-watch.
      const { state: s, events } = outcome;
      const failing = events.filter((e) => e.type === "ci-failed");
      const comments = events.filter((e) => e.type === "review-comment");
      const passed = events.find((e) => e.type === "ci-passed");
      const settledRed = events.find((e) => e.type === "ci-settled-red");
      const noChecks = events.some((e) => e.type === "no-checks");
      const stalled = events.find((e) => e.type === "review-stalled");
      const spentNews = events.find((e) => e.type === "reviews-spent");
      // Why Dispatch's own reviewer isn't coming, when it structurally can't.
      // Read only on a stall: it is the one moment "no review is arriving" is
      // the subject, and the row already holds the answer (`notePolicy` mirrors
      // `resolveReviewer`'s complaint onto it every sweep). Without this the
      // stall is reported as a fact of nature — see `explainEmptyReviewQueue`.
      const agentProblem = stalled
        ? prReviewAgentView(
            (await ctx.prRegistry?.reviewAgent(number, repo)) ?? undefined,
          )?.problem
        : undefined;
      // The STANDING cap fact, not just this call's news. The advice has to know
      // the reviewer is finished on every call, or the round where only a stall
      // fires sends the agent to `request_review` and back into the dead wait.
      const spent = st.spent;
      const parts: string[] = [];
      if (failing.length) parts.push(`${failing.length} failing check(s)`);
      if (comments.length) parts.push(`${comments.length} new review comment(s)`);
      if (passed) parts.push(`all ${passed.names.length} check(s) passing`);
      if (settledRed) {
        parts.push(
          failing.length
            ? "CI has finished"
            : `CI finished red (${settledRed.failing.length} failing check(s))`,
        );
      }
      if (noChecks) parts.push("no CI checks configured");
      if (stalled) parts.push("no reviewer is queued");
      if (spentNews) {
        parts.push(
          spentNews.landable
            ? "every review round is spent and the PR is landable on checks alone"
            : "every review round is spent",
        );
      }
      const lines = events.map((e) => {
        switch (e.type) {
          case "ci-failed":
            return `  ✗ check "${e.name}" ${e.conclusion ?? "failing"}${e.url ? ` — ${e.url}` : ""}`;
          case "ci-passed":
            return `  ✓ checks passed: ${e.names.join(", ")}`;
          case "ci-settled-red":
            return (
              `  ■ CI has finished and is red (${e.failing.join(", ")}) — nothing is still ` +
              `running, so it stays red until a fix is pushed or the failed job is re-run`
            );
          case "no-checks":
            return `  · no checks are reporting on this PR`;
          case "review-stalled":
            return (
              (e.reported.length
                ? `  ⏸ nobody is queued to review — ${e.reported
                    .map((r) => `${r.author} already ${r.state.toLowerCase().replace(/_/g, " ")}`)
                    .join(", ")}. GitHub cleared their request when they reported, and your ` +
                  `commits since then did NOT re-queue them.`
                : `  ⏸ nobody is queued to review and nobody has reviewed — no review will ` +
                  `ever arrive on this PR as it stands.`) +
              // The cause, where there is one to name. Appended rather than
              // replacing the sentence above: the stall is still the news, this
              // is why it will not clear on its own.
              (agentProblem ? `\n     ⚠ ${agentProblem}` : "")
            );
          case "reviews-spent":
            return (
              `  ⏹ Dispatch's reviewer has spent all ${e.round} of ${e.maxRounds} rounds ` +
              `on this PR` +
              (e.posted
                ? "."
                : " and none of them posted a review (check the reviewer chat — a round " +
                  "is spent when it is claimed, whether or not it filed anything).") +
              ` No further round can spawn.`
            );
          default:
            // The threadId is here so `resolve_thread` is one obvious call away.
            // Replying without resolving is the failure mode; making the id
            // invisible is what caused it.
            return `  💬 ${e.author ?? "reviewer"} on ${e.path ?? "the PR"}${
              e.line ? `:${e.line}` : ""
            } — ${firstLine(e.body) || "(see thread)"}\n     thread: ${e.threadId}`;
        }
      });
      // Green (or an empty check list) is news, not a to-do list — telling the
      // agent to "address these" when nothing is wrong is what sends it hunting
      // for a problem that isn't there.
      const needsWork = failing.length > 0 || comments.length > 0 || !!settledRed;
      const adviceParts: string[] = [];
      if (settledRed) {
        // Said first and flatly, because the failure mode is an agent that
        // decides to "wait for CI" on a run that has already ended.
        adviceParts.push(
          "CI is FINISHED and red, and waiting will not change it. Push a fix, or — if " +
            "the failure is a flake unrelated to this PR — re-run the failed job " +
            "(`gh run rerun <run-id> --failed`), and only then call watch_pr again. A " +
            "build left red is repeated every " +
            `${SETTLED_RED_REMIND_MS / 60_000} minutes rather than waited out.`,
        );
      }
      if (failing.length > 0 || comments.length > 0) {
        adviceParts.push(
          "Address these, then call `mcp__dispatch-github__resolve_thread` for each comment you " +
            "actually fixed (pass the thread id above, and a `reply` saying what you did) " +
            "— an unresolved thread blocks the merge even after the code is fixed.",
        );
      } else if (!stalled && !spent && !settledRed) {
        adviceParts.push(
          review?.inProgress
            ? // "Merge it if you're ready" over a review that is still being
              // written sent agents to approve_pr early, or — reading the
              // silence as a lost request — back to request_review.
              "Nothing to fix yet, but Dispatch's review of this PR is already requested " +
                "and in progress (see above). Call watch_pr again — it returns the moment " +
                "that review posts."
            : ctx.prCreate?.expectReview === false
              ? "Nothing to fix, and PRs here are not reviewed. Land it with " +
                "`mcp__dispatch-github__approve_pr`, unless the user asked you to hold it."
              : "Nothing to fix. Merge it if you're ready, or call watch_pr again to wait for " +
                "the merge and any later review round.",
        );
      }
      // A spent cap SUPERSEDES the stalled-queue advice, and has to. Both are
      // routinely true at once — a reviewer that never submits is never
      // dequeued either, so the queue can read healthy or empty while the cap is
      // long gone — and `request_review` is the one action that cannot help
      // here. Emitting both would hand the agent a contradiction, and the half
      // it picked would send it straight back into the dead wait.
      if (spent) {
        adviceParts.push(
          `Dispatch's reviewer is DONE with this PR: the ${spent.maxRounds}-round cap is ` +
            "spent. Do not call `mcp__dispatch-github__request_review` — it refuses on a spent " +
            "cap, and if it did go through it would only re-queue the reviewer on GitHub, " +
            "which HIDES the reviews already filed and makes `approve_pr` refuse a PR " +
            "that is ready. Stop waiting for a review here.",
        );
        adviceParts.push(
          spent.landable
            ? (spent.posted
                ? "CI is green, no review thread is open, and the rounds that ran DID " +
                  "review this PR — so the project's review bar is met and " +
                  "`mcp__dispatch-github__approve_pr` is the next call. Do NOT call watch_pr " +
                  "again for a review, there is none coming."
                : "CI is green and no review thread is open, but none of those rounds " +
                  "actually posted a review — check the reviewer chat. `approve_pr` will " +
                  "refuse this for `no-review`, and that refusal is the human's to waive, " +
                  "not yours. Do NOT call watch_pr again, there is nothing coming.")
            : "Wait on CI instead — fix whatever is failing above, then call watch_pr " +
                "again for the checks and land it on those.",
        );
      } else if (stalled && review?.inProgress) {
        // GitHub's queue can read empty while Dispatch's own round is queued or
        // running — under `self` identity that reviewer never appears in it.
        // Printing the stall advice under a "being reviewed now" line handed the
        // agent two contradictory instructions, and it took the re-request one.
        adviceParts.push(
          "GitHub's reviewer queue is empty, but Dispatch's own review of this PR is " +
            "already requested and in progress (see above) — that one does not show in " +
            "GitHub's queue. Call watch_pr again; it returns when that review posts.",
        );
      } else if (stalled) {
        // A stalled queue is the one case where "call watch_pr again" is WRONG
        // advice — it would block for the full window on a review nobody is going
        // to write. Name the action instead.
        adviceParts.push(
          "Do NOT just call watch_pr again — with an empty queue it will sit until the " +
            "timeout for nothing. Either call `mcp__dispatch-github__request_review` to put a " +
            "reviewer back on the hook (do this once you've pushed your fixes, not before), " +
            "or land the PR if it's already been reviewed and there's nothing outstanding.",
        );
      } else if (needsWork && !settledRed) {
        // Not after settled red: "it keeps watching" would contradict the advice
        // above, which says the next move is a push or a re-run, not a wait.
        adviceParts.push(
          "Then call watch_pr again — it keeps watching (reporting only NEW activity) " +
            "until the PR merges.",
        );
      }
      const advice = adviceParts.join(" ");
      return prToolResult(
        "watch_pr",
        {
          summary: `PR #${number} ${needsWork ? "needs attention" : "update"}: ${parts.join(" and ")}`,
          ok: true,
          // The event lines verbatim, minus the thread ids the model needs and a
          // human reading a card does not — those are in the drilldown.
          details: [...lines, ...(reviewLine ? [reviewLine] : [])].map(
            (line) => line.split("\n")[0]!.trim(),
          ),
        },
        await snap(),
        { text:
        `PR #${number} ${needsWork ? "needs attention" : "update"}: ${parts.join(" and ")}.\n` +
          `${[...lines, ...(reviewLine ? [reviewLine] : [])].join("\n")}\n\n${advice}\n` +
          JSON.stringify({
            number,
            state: s.state,
            done: false,
            checksPassing: !!passed,
            ciSettledRed: !!settledRed,
            reviewStalled: !!stalled,
            // Separate from `reviewStalled` because the actions are opposite:
            // a stalled queue is fixed by `request_review`, a spent cap by
            // nothing. Reported as a STANDING state rather than as news, so a
            // later call about something else still carries it.
            reviewsSpent: !!spent,
            ...(spent ? { landableOnChecks: spent.landable } : {}),
            ...(review ? { reviewAgent: review.json } : {}),
            events,
          }) },
      );
    },
  );

  return { watchPr };
}
