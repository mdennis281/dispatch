/**
 * The PR pipeline: the catalog of tracked PRs, the sweep that notices reviews
 * and failing checks, Dispatch's own reviewer, and the trunk catching up after a
 * merge. The logic is in pr-review-hooks.ts and unattended-chats.ts; this connects
 * it to the broker and to GitHub.
 */
import { logger } from "../../log.js";
import type { ServiceOverrides, Services } from "../container.js";
import { PrRegistry } from "../pr-registry.js";
import {
  armPrWatch, brokerPrCatalog, discoverOpenPrs, nudgeRequestedReview, reviewerFor, reviewPolicyFor,
} from "../pr-review-hooks.js";
import { PrReviewWatcher } from "../pr-review-watcher.js";
import { TrunkSyncService } from "../trunk-sync.js";
import { spawnReviewer, type LaunchTask } from "../unattended-chats.js";

const log = logger("services");

type Built = "trunkSync" | "prRegistry" | "prReviewWatcher";

export type PullRequestWiringDeps = Pick<Services, "store" | "bus" | "projectConfig" | "github" | "broker"> & {
  overrides: Pick<ServiceOverrides, Built>;
  ensureSession: (chatId: string) => Promise<unknown>;
  launchTask: LaunchTask;
};

/** Also sets `github.onMerged`, and gives the broker the catalog and the polls `watch_pr` makes. */
export function wirePullRequests(
  { store, bus, projectConfig, github, broker, overrides, ensureSession, launchTask }: PullRequestWiringDeps,
): Pick<Services, Built> {
  // A merged PR means the trunk moved. Under the `review` profile the primary
  // checkout is never worked in, so nothing else would ever advance it — and the
  // next worktree cut from a stale base inherits the drift. Fires both for merges
  // we perform and for ones `watch_pr` observes the auto-merge job performing.
  const trunkSync =
    overrides.trunkSync ?? new TrunkSyncService({ store, bus, projectConfig });
  github.onMerged = ({ chatId }) => {
    void trunkSync.syncForChat(chatId, "merge").catch(log.swallow("trunk sync failed", { chatId }));
  };
  // Review activity → the Attention Queue, and a nudge for the chat that OWNS the
  // PR. `watch_pr` only notices while an agent keeps calling it; the run that
  // motivated this stopped calling after one "no CI checks configured" reply and
  // then missed two rounds of review comments entirely. This is the half that
  // doesn't depend on anybody remembering to ask.
  // The PR catalog: rows for every tracked PR, fed by the one poll body. It owns
  // no timer — the sweep below and `watch_pr` both hand it what they read, which
  // is what keeps the app's picture of a PR and the agent's the same picture.
  const prRegistry =
    overrides.prRegistry ??
    new PrRegistry({
      store,
      bus,
      poll: (repo, number) => github.pollPrState(repo, number),
    });
  // Every `watch_pr` poll lands in the catalog too. An agent watching its PR
  // polls far more tightly than the background sweep can afford to; before this
  // that answer was read once and discarded.
  broker.onPrSnapshot = (chatId, snapshot) => {
    void prRegistry.record(snapshot, { chatId }).catch(log.swallow("PR snapshot record failed", { chatId }));
  };
  broker.prRegistry = brokerPrCatalog(prRegistry);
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
  return { trunkSync, prRegistry, prReviewWatcher };
}

/** What the broker calls when a session opens a PR, asks for a review, or posts one. */
export function attachPrReviewHooks(
  { store, broker, prRegistry, prReviewWatcher }: Pick<Services, "store" | "broker" | "prRegistry" | "prReviewWatcher">,
): void {
  broker.armPrWatch = (chatId, ref) => armPrWatch({ store, prRegistry, prReviewWatcher }, chatId, ref);
  broker.onReviewRequested = (chatId, repo, number) =>
    nudgeRequestedReview({ store, prReviewWatcher }, chatId, repo, number);
  broker.resolveReviewer = (projectId) => reviewerFor(store, projectId);
}
