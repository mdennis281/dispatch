/**
 * The PR pipeline: the sweep that notices reviews and failing checks, and
 * Dispatch's own reviewer. The logic is in pr-review-hooks.ts and
 * unattended-chats.ts; this connects it to the broker and to GitHub. The catalog
 * they share is built with GitHub, in workspace.ts.
 */
import type { ServiceOverrides, Services } from "../container.js";
import { armPrWatch, discoverOpenPrs, nudgeRequestedReview, reviewPolicyFor } from "../pr-review-hooks.js";
import { PrReviewWatcher } from "../pr-review-watcher.js";
import { spawnReviewer, type LaunchTask } from "../unattended-chats.js";

export type PullRequestWiringDeps = Pick<Services, "store" | "bus" | "github" | "prRegistry" | "broker"> & {
  overrides: Pick<ServiceOverrides, "prReviewWatcher">;
  ensureSession: (chatId: string) => Promise<unknown>;
  launchTask: LaunchTask;
};

export function wirePullRequests(
  { store, bus, github, prRegistry, broker, overrides, ensureSession, launchTask }: PullRequestWiringDeps,
): Pick<Services, "prReviewWatcher"> {
  // Review activity → the Attention Queue, and a nudge for the chat that OWNS the
  // PR. `watch_pr` only notices while an agent keeps calling it; the run that
  // motivated this stopped calling after one "no CI checks configured" reply and
  // then missed two rounds of review comments entirely. This is the half that
  // doesn't depend on anybody remembering to ask.
  const prReviewWatcher =
    overrides.prReviewWatcher ??
    new PrReviewWatcher({
      store,
      bus,
      github: {
        pollPrState: (repo, n) => github.pollPrState(repo, n),
      },
      registry: prRegistry,
      discover: () => discoverOpenPrs({ store, github }),
      // Same lazy-session path the ResumeScheduler uses — by the time a review
      // round lands, the chat's subprocess is long gone.
      resume: async (chatId, text, parts) => {
        await ensureSession(chatId);
        await broker.sendMessage(chatId, text, { parts });
      },
      // A chat that's mid-turn is already working (quite possibly inside
      // `watch_pr`); it gets the badge and nothing more.
      isBusy: (chatId) => {
        const status = broker.getStatus(chatId);
        return (
          status === "running" || status === "waiting" || status === "awaiting-input"
        );
      },
      // Dispatch's own reviewer. Resolving the policy needs the project record
      // and spawning needs the whole task launcher, so both live here rather
      // than widening the watcher — which stays a thing that notices, and hands
      // off what to do about it.
      reviewAgent: {
        policyFor: (projectId) => reviewPolicyFor(store, projectId),
        spawn: (input) => spawnReviewer({ store, launchTask }, input),
      },
    });
  return { prReviewWatcher };
}

/** What the broker calls when a session opens a PR or asks for a review. */
export function attachPrReviewHooks(
  { store, broker, prRegistry, prReviewWatcher }: Pick<Services, "store" | "broker" | "prRegistry" | "prReviewWatcher">,
): void {
  broker.armPrWatch = (chatId, ref) => armPrWatch({ store, prRegistry, prReviewWatcher }, chatId, ref);
  broker.onReviewRequested = (chatId, repo, number) =>
    nudgeRequestedReview({ store, prReviewWatcher }, chatId, repo, number);
}
