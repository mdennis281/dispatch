/**
 * What ties the pull-request services to the session broker and to each other:
 * the catalog as a session sees it, the PRs nobody in Dispatch opened, and what
 * happens when `create_pr` opens one or `request_review` asks for a round.
 *
 * `wiring/` connects these; nothing here knows how the services are built.
 */
import { prRecordKey, PrSnapshotSchema, realProjects, type PRRef, type PrRecord, type PrSnapshot } from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";
import type { SessionPrRegistry } from "./broker/pr-bindings.js";
import type { GitHubService, PrPollSnapshot } from "./github.js";
import { catalogFault, type PrRegistry } from "./pr-registry.js";
import type { PrReviewAgentHooks, PrReviewWatcher } from "./pr-review-watcher.js";
import { resolveReviewer } from "./reviewer.js";
import { logger } from "../log.js";

const log = logger("services");

// Every PR tool reads the catalog to freeze a card into its result, and
// `watch_pr` writes back through it to keep the sweep on its fast cadence
// while an agent is blocked. Repo-agnostic here; the broker binds each
// session's own owner/name in.
export function brokerPrCatalog(prRegistry: PrRegistry): SessionPrRegistry {
  return {
    snapshot: (repo, number) => prRegistry.snapshot(repo, number),
    refresh: (repo, number) => prRegistry.refresh(prRecordKey(repo, number)).then(toPrSnapshot),
    noteWatched: async (repo, number) => {
      await prRegistry.noteWatched(repo, number);
    },
    refreshByThread: async (threadId) => {
      const row = await prRegistry.findByThread(threadId);
      if (!row) return null;
      return toPrSnapshot(await prRegistry.refresh(row.key));
    },
    snapshotByThread: async (threadId) => toPrSnapshot(await prRegistry.findByThread(threadId)),
    reviewAgent: (repo, number) => prRegistry.reviewAgent(repo, number),
    raiseReviewRoundCap: async (repo, number, extra) => {
      await prRegistry.raiseReviewRoundCap(repo, number, extra);
    },
    // BOUND, not re-wrapped. The hand-written arrow dropped the options
    // argument the day one was added — and silently, because a function of
    // fewer parameters is assignable to one of more, so the fresh round cap
    // `request_review` computes was discarded here while every type checked.
    // Binding forwards whatever the interface grows next by construction.
    requestReviewAgent: prRegistry.requestReviewAgent.bind(prRegistry),
    notePostedReview: (repo, number, by) => prRegistry.notePostedReview(repo, number, by),
    noteReviewRequestError: (repo, number, error) =>
      prRegistry.noteReviewRequestError(repo, number, error),
  };
}

// Every `watch_pr` poll lands in the catalog too. An agent watching its PR
// polls far more tightly than the background sweep can afford to; before this
// that answer was read once and discarded.
export function recordWatchedPoll(
  prRegistry: Pick<PrRegistry, "record">,
  chatId: string,
  snapshot: PrPollSnapshot,
): void {
  void prRegistry.record(snapshot, { chatId }).catch(log.swallow("PR snapshot record failed", { chatId }));
}

/**
 * A catalog row reduced to the display half a PR tool freezes into its result.
 *
 * Null-tolerant because every caller here is best-effort: a PR the catalog has
 * never seen yields no card, never an error on a tool that otherwise worked.
 */
function toPrSnapshot(row: PrRecord | null): PrSnapshot | null {
  return row ? PrSnapshotSchema.parse(row) : null;
}

// Open PRs nobody in Dispatch opened. Resolving project → repo → open PRs
// needs the Store and the GitHub service together, so it lives here rather
// than widening the watcher's GitHub surface. Best-effort per project: a
// repo we can't resolve (no remote, no auth) simply contributes nothing.
export async function discoverOpenPrs(
  { store, github }: { store: Pick<Store, "listProjects">; github: Pick<GitHubService, "repoForProject" | "projectOpenPrs"> },
): Promise<Array<{ projectId: string; ref: PRRef }>> {
  const out: Array<{ projectId: string; ref: PRRef }> = [];
  for (const project of realProjects(await store.listProjects().catch(readFault("project list", {}, [])))) {
    const repo = await github.repoForProject(project).catch(() => null);
    if (!repo) continue;
    const prs = await github.projectOpenPrs(repo).catch(() => []);
    for (const pr of prs) {
      out.push({
        projectId: project.id,
        ref: {
          number: pr.number,
          url: pr.url,
          branch: pr.branch,
          repo,
          title: pr.title,
          state: pr.state,
        },
      });
    }
  }
  return out;
}

/** The sweep's per-PR question: should Dispatch's own reviewer run here, and as whom? */
export async function reviewPolicyFor(
  store: Store,
  projectId: string | undefined,
): ReturnType<PrReviewAgentHooks["policyFor"]> {
  if (!projectId) return null;
  const project = await store.projectOrNull(projectId);
  if (!project) return null;
  // Through `resolveReviewer` rather than `resolveWorkflow` directly, so
  // a project asking for a dedicated account it has no credential for
  // comes back DISABLED instead of quietly reviewing as the human.
  //
  // `problem` is handed BACK rather than published as a notice. The
  // sweep asks this per PR every 90 seconds, so a notice here was a
  // toast storm for a standing misconfiguration — and a toast is the
  // wrong shape for it anyway: miss the one you were shown and the
  // reviewer is silently not running. The watcher records it on the PR
  // rows it is costing instead, where it survives a reload.
  const { policy, problem } = await resolveReviewer(store, project);
  return { policy, problem };
}

// `create_pr` pre-seeds the watcher so the first sweep after a PR opens can't
// badge the chat for activity that predates it.
// Fire-and-forget: arming now reads GitHub, and `create_pr` must not wait on
// (or fail from) a dedup optimisation. A rejection here is already swallowed
// inside `arm`; the `.catch` is belt-and-braces against an unhandled rejection.
export function armPrWatch(
  { store, prRegistry, prReviewWatcher }: {
    store: Store;
    prRegistry: Pick<PrRegistry, "track" | "requestReviewAgent">;
    prReviewWatcher: Pick<PrReviewWatcher, "arm" | "nudgeReview">;
  },
  chatId: string,
  ref: PRRef,
): void {
  void prReviewWatcher.arm(chatId, ref).catch(log.swallow("PR watch arm failed", { chatId }));
  // The tracking hook for `create_pr`. Separate from arming because they want
  // different things: arming reads GitHub to SUPPRESS pre-existing activity,
  // this records the row so the PR is in the catalog the instant it is opened
  // — even if that read fails, and even before the first sweep.
  const tracked = prRegistry.track(ref, { chatId }).catch(catalogFault("track", { chatId, repo: ref.repo, number: ref.number }));
  // Ask Dispatch's own reviewer, where the project configured one with no
  // GitHub account to queue. This is `create_pr`'s half of the same request
  // `request_review` makes on later rounds — without it, the first round is
  // the only one nobody asks for, which is precisely the round that matters.
  void (async () => {
    const chat = await store.chatOrNull(chatId);
    if (!chat?.projectId || !ref.repo) return;
    const project = await store.projectOrNull(chat.projectId);
    if (!project) return;
    const { policy } = await resolveReviewer(store, project);
    if (!policy.enabled) return;
    // Only self-review records a LOCAL request: a dedicated account is put in
    // GitHub's own reviewer queue by `create_pr`, and recording a second
    // request here would give the sweep two ways to trigger one review.
    if (policy.identity === "self") {
      // Track first: the request refuses on a PR the catalog has no row for,
      // and the two used to race.
      await tracked;
      await prRegistry.requestReviewAgent(ref.repo, ref.number, chatId).catch(catalogFault("reviewer request", { chatId, repo: ref.repo, number: ref.number }));
    }
    // Either way a round is now asked for. Spawn it now rather than on the
    // next 90s sweep (see `nudgeReview`).
    await prReviewWatcher.nudgeReview(ref.repo, ref.number, { chatId, projectId: chat.projectId })
      .catch(log.swallow("reviewer nudge failed", { chatId, repo: ref.repo, number: ref.number }));
  })().catch(log.swallow("reviewer request failed", { chatId }));
}

// `request_review`'s later rounds: the same nudge as above, so the round
// after a fix push does not sit waiting for the sweep either.
export function nudgeRequestedReview(
  { store, prReviewWatcher }: { store: Pick<Store, "chatOrNull">; prReviewWatcher: Pick<PrReviewWatcher, "nudgeReview"> },
  chatId: string,
  repo: string,
  number: number,
): void {
  void (async () => {
    const chat = await store.chatOrNull(chatId);
    if (!chat?.projectId) return;
    await prReviewWatcher.nudgeReview(repo, number, { chatId, projectId: chat.projectId });
  })().catch(log.swallow("reviewer nudge failed", { chatId, repo, number }));
}

// The reviewer identity for a session — the policy joined to the app-wide
// credential. A function on the broker rather than a Store reach-in, so the
// broker keeps knowing nothing about where credentials are kept.
export async function reviewerFor(
  store: Store,
  projectId: string | undefined,
): Promise<Awaited<ReturnType<typeof resolveReviewer>> | null> {
  if (!projectId) return null;
  const project = await store.projectOrNull(projectId);
  return project ? resolveReviewer(store, project) : null;
}
