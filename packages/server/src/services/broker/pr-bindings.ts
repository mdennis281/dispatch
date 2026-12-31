/**
 * The GitHub half of a session's manager-tool context: one factory per binding
 * that the PR tools (`create_pr`, `watch_pr`, `request_review`, `approve_pr`…)
 * are handed.
 */
import type {
  ResolvedReviewAgent,
  WorkflowMergeMethod,
  PRRef,
  PrSnapshot,
  PrReviewAgentState,
} from "@dispatch/shared";
import { changedLines, prReviewAgentView, reviewRoundCap } from "@dispatch/shared";
import { catalogFault } from "../pr-registry.js";
import { recordingCatalog } from "../pr-catalog-binding.js";
import type { GitHubService, PrPollSnapshot } from "../github.js";
import type {
  ManagerMcpGitHub,
  ManagerMcpPrRegistry,
  ManagerMcpPrApproval,
  ManagerMcpPrCreate,
  PrLandingPolicy,
} from "../mcp/manager-mcp.js";
import { NO_CHECKS_GRACE_MS } from "../mcp/pr-watch.js";
import { type SessionDirs, makeDirResolver, makeRepoResolver } from "./repo-resolver.js";

/**
 * Adapt a {@link GitHubService} into the narrow {@link ManagerMcpGitHub} surface
 * the manager MCP's `watch_pr` tool needs, bound to one session's `cwd`.
 *
 * The whole poll is ONE call now (`pollPrState`), which needs an explicit
 * `owner/name` — GraphQL cannot auto-detect the repo the way `gh pr view` could
 * — so we resolve it from cwd lazily through {@link makeRepoResolver}. An
 * unresolvable repo or a failed read degrades to `null`, which the watch treats
 * exactly as it always treated an unreadable merge state: as fatal to this
 * watch, with "call watch_pr again" as the recovery.
 *
 * Every successful poll is also handed to {@link SessionBroker.onPrSnapshot}, so
 * an agent watching its PR keeps the PR catalog current for free — the reason
 * there is one poll body at all.
 *
 * The three ACTIONS (`requestReviewers`, `replyToThread`, `resolveThread`) throw
 * instead, because the failure they'd otherwise hide is the one that matters:
 * an agent told "resolved" for a thread that is still open.
 */
export function makeGithubBinding(
  github: GitHubService,
  dirs: SessionDirs,
  chatId: string,
  reviewers: readonly string[] = [],
  onSnapshot?: (chatId: string, snapshot: PrPollSnapshot) => void,
  reviewAgent?: ReviewAgentBinding,
  onReviewRequested?: (chatId: string, repo: string, number: number) => void,
): ManagerMcpGitHub {
  const repoFor = makeRepoResolver(github, dirs);
  const dirFor = makeDirResolver(github, dirs);
  return {
    pollPrState: async (n, repo) => {
      const r = await repoFor(repo);
      if (!r) return null;
      // The LIVE directory, not the bound one: `gh` is run here, and a bound cwd
      // the reaper removed makes every poll fail on a PR that is perfectly fine.
      const cwd = await dirFor();
      const snap = await github.pollPrState(r, n, { cwd }).catch(() => null);
      if (!snap) return null;
      onSnapshot?.(chatId, snap);
      return {
        number: snap.number,
        state: snap.state,
        merged: snap.merged,
        mergedAt: snap.mergedAt,
        checks: snap.checks,
        threads: snap.threads,
        review: {
          requested: snap.requested,
          reported: snap.reported,
          everReported: snap.everReported,
        },
      };
    },
    // These three THROW on failure rather than degrading — they are actions the
    // agent asked for, and silently doing nothing is how a thread stays open.
    requestReviewers: async (n, list, repo) => {
      const r = await repoFor(repo);
      if (!r) throw new Error("could not resolve the repo — pass `repo` as 'owner/name'");
      const out = await github.requestReviewers(r, n, list, { chatId });
      // A machine reviewer account in GitHub's queue is only seen by a poll, so
      // ask for one now instead of waiting for the next sweep.
      if (out.requested.length) onReviewRequested?.(chatId, r, n);
      return out;
    },
    replyToThread: (threadId, body) => github.replyToThread(threadId, body, { chatId }),
    resolveThread: (threadId) =>
      github.resolveThread(threadId, { chatId, reviewAgentLogin: reviewAgent?.login }),
    submitReview: reviewAgent?.post
      ? async (n, input, repo) => {
          const r = await repoFor(repo);
          if (!r) throw new Error("could not resolve the repo — pass `repo` as 'owner/name'");
          return github.submitReview(r, n, input, { chatId, token: reviewAgent.token });
        }
      : undefined,
    requestReviewAgent: reviewAgent?.requestLocal
      ? async (n, repo) => {
          const r = await repoFor(repo);
          if (!r) {
            return { ok: false, detail: "could not resolve the repo for this PR" };
          }
          const res = await reviewAgent.requestLocal!(r, n)
            .catch(catalogFault("reviewer request", { chatId, repo: r, number: n }, { armed: false, reason: "unknown-pr" }));
          // Armed means the next claim is ours to make. Make it now rather than
          // on the sweep's next tick.
          if (res.armed) onReviewRequested?.(chatId, r, n);
          // Each reason gets its own sentence, and three of the five are NOT
          // failures — they are "a review is already on its way", which the old
          // single failure string reported as a missing catalog row.
          const detail = {
            armed: "Dispatch's own reviewer has been asked; it starts in a few seconds",
            "already-queued":
              "Dispatch's own reviewer was already asked at this commit and is still queued",
            "in-flight": "Dispatch's own reviewer is part-way through a round on this commit",
            "already-reviewed": "Dispatch's own reviewer has already reviewed this commit",
            "rounds-spent":
              "Dispatch's own reviewer has spent every round it gets on this PR — pass " +
              "`extraRounds` if you genuinely need another",
            "unknown-pr": "Dispatch's reviewer could not be asked — this PR is not in the " +
              "catalog yet",
          }[res.reason];
          return {
            // `ok` is "is a review coming", not "did this call write a row". The
            // three middle states all mean one is, so reporting them as failures
            // sent the agent chasing a problem that did not exist.
            ok: res.armed || res.reason === "already-queued" || res.reason === "in-flight",
            detail: detail ?? "Dispatch's reviewer could not be asked",
          };
        }
      : undefined,
    defaultReviewers: reviewers,
    reviewAgentLogin: reviewAgent?.login,
    // Bound unconditionally: it describes the ACCOUNT's Copilot budget, not this
    // project's reviewer policy, and the projects that ask Copilot for reviews
    // are exactly the ones with no Dispatch reviewer configured.
    copilotQuota: () => github.copilotQuota(),
    notePrMerged: () => github.notePrMerged(chatId),
  };
}

/**
 * What a session may do with Dispatch's own reviewer.
 *
 * Both halves are OPTIONAL and independent, because a project can want either
 * without the other: a repo with a machine account configured can be asked
 * through GitHub's own queue and needs no local request, while a project that
 * only ever launches reviews by hand still wants `post_review` to exist.
 */
interface ReviewAgentBinding {
  /** The project configured a reviewer → this session may submit reviews. */
  post: boolean;
  /**
   * The dedicated account's login, when there is one. Absent in self-review
   * mode. `request_review` uses it to scope its spent-cap refusal to Dispatch's
   * own reviewer rather than to every name it was asked to queue.
   */
  login?: string;
  /**
   * The dedicated account's token. Absent = self-review, and `gh` posts as the
   * human. It is passed per-call rather than held in the session's environment
   * so it reaches exactly one operation — submitting the review — and no shell
   * the agent can run.
   */
  token?: string;
  /**
   * Record a review request on the PR's catalog row. Present only in the mode
   * with no GitHub login, where there is no reviewer account to queue.
   *
   * Answers the registry's REASON rather than a boolean, because "not armed" is
   * four different outcomes and only one of them is a problem: a request that
   * was already queued, or that arrived mid-round, means a review IS coming.
   * Reported as a failure they read as "this PR is not in the catalog", which is
   * both wrong and alarming.
   */
  requestLocal?: (
    repo: string,
    prNumber: number,
  ) => Promise<{ armed: boolean; reason: string }>;
}

/**
 * Adapt a {@link GitHubService} into the {@link ManagerMcpPrApproval} surface the
 * `approve_pr` tool needs. Built ONLY for sessions whose project sets
 * `autoMerge: "on-green"` — the broker passing `undefined` here is what keeps the
 * tool off every other project.
 *
 * `readiness` reads the threads SEPARATELY from `prDetail` even though the detail
 * fetch also tries them: `prDetail` swallows a thread-read failure into
 * `undefined`, which is indistinguishable from "no threads", and merging over
 * review comments we merely failed to fetch is the exact mistake this tool must
 * not make. Here a failed read stays `null` and blocks.
 */
/**
 * Adapt a {@link GitHubService} into the {@link ManagerMcpPrCreate} surface the
 * `create_pr` tool needs. Built for every session whose project ships change
 * through a PR (`requirePr`), which is the same condition under which the trunk
 * guard refuses a raw `gh pr create` — so the refusal always has somewhere to
 * point.
 *
 * `create` is deliberately one method covering all five steps (push, create,
 * request reviewers, record on the chat, arm the watcher). Splitting it would
 * re-create exactly the failure it exists to fix: each step individually
 * skippable, and nothing noticing when one was.
 */
export function makePrCreateBinding(
  github: GitHubService,
  dirs: SessionDirs,
  chatId: string,
  opts: {
    trunk: string;
    reviewers: readonly string[];
    draft: boolean;
    expectReview?: boolean;
    /** Pre-seeds the review watcher's dedup state; absent → no watcher wired. */
    arm?: (chatId: string, ref: PRRef) => void;
  },
): ManagerMcpPrCreate {
  const repoFor = makeRepoResolver(github, dirs);
  const dirFor = makeDirResolver(github, dirs);

  /**
   * Which directory to inspect: the caller's, if it is a worktree of the SAME
   * repository, else the session's own live one.
   *
   * The bound `cwd` is fixed when the session is built, so it is stale for any
   * agent that moved afterwards — notably one the Claude Code harness put in
   * `.claude/worktrees/` via its own `EnterWorktree`, which the server never
   * hears about. See `PrCreateWhere` in pr-create-tool.ts for what that cost.
   *
   * The same-repository check is the whole safety story, and it is deliberately
   * `--git-common-dir` rather than a path-prefix test: linked worktrees share one
   * common dir wherever they physically live, and a prefix test would both miss
   * a worktree parked outside the repo and accept an unrelated repo nested
   * inside it. Anything that fails the check falls back to the default rather
   * than throwing — a bad hint must not be able to BLOCK a PR that the default
   * would have opened correctly.
   *
   * That rule has an INVERSE, and it is the one that actually bit: a bad DEFAULT
   * must not be able to block a good hint either. The comparison is only
   * meaningful while the thing being compared against is a repository, and a
   * reaped worktree is not — `sameRepository` answers a clean, wrong `false` for
   * every directory on earth once the left-hand side has lost its `.git`, so the
   * dead default won every time and the caller's perfectly good worktree was
   * discarded. Hence {@link makeDirResolver}: validate the hint against a LIVE
   * directory, and when none survives, a hint that is itself a checkout is the
   * only evidence left — take it rather than insisting on a husk.
   *
   * That last branch DOES relax the same-repository rule, and the relaxation is
   * bounded but real: with nothing live to compare against, a `requested` in an
   * unrelated repository is accepted and the PR opens there. It is reachable
   * only when the bound cwd is dead, every `Chat.worktrees` entry is dead, AND
   * the project record is missing (`buildOptions` derives it through a
   * `.catch(() => null)`) — a session that has lost every idea of where it
   * belongs. The alternative is refusing a caller who correctly passed the
   * directory they committed in, which is the dead end this whole change exists
   * to remove. The tool's `cwd` description states the narrowed guarantee rather
   * than promising one that only holds while a live directory exists.
   */
  const cwdFor = async (requested?: string): Promise<string | undefined> => {
    const live = await dirFor();
    if (!requested) return live;
    if (live) {
      const ok = await github.sameRepository(requested, live).catch(() => false);
      return ok ? requested : live;
    }
    const ok = await github.isRepository(requested).catch(() => false);
    return ok ? requested : undefined;
  };

  /**
   * The repository to open the PR on — the session's, or the one the caller's
   * directory belongs to when the session can no longer name its own.
   *
   * `repoFor` needs a live checkout to run `gh repo view` in, so a chat with no
   * surviving directory cannot name its repository at all — and then `where`
   * being valid bought nothing, because the `!repo` check refused first. That is
   * the last way an explicit, valid `cwd` could still fail to rescue a session,
   * and it is not hypothetical: the whole point of passing `cwd` is that the
   * directory the SERVER knows about is the broken one.
   *
   * Only ever consulted after `repoFor` has come back empty, so it cannot let a
   * stray hint redirect a chat that knows perfectly well where it belongs — that
   * check lives in `cwdFor` and still runs first.
   */
  const repoOn = async (where: string | undefined): Promise<string | null> => {
    // With a live directory of its own, the session names its own repository and
    // `where` has already been proven to belong to it by `cwdFor`. Ask `repoFor`
    // and accept its memo: re-resolving here would spend a second `gh` on the
    // same directory, and on a failure it would mask the outage — the
    // retry-on-NEXT-call design exists precisely so a GitHub 503 isn't baked in,
    // and a same-turn retry quietly turns that into "the first attempt worked".
    if (await dirFor()) return await repoFor();
    if (!where) return null;
    // No live directory. `where` is the only evidence left, and the repository
    // MUST be named from it rather than from the memo — even a successful one.
    // The memo describes a repository this session can no longer see; `createPr`
    // pushes `--set-upstream origin <branch>` inside `where`, so naming a
    // different repo would run `gh pr create --repo <memo>` against a branch
    // that was only ever pushed to `where`'s origin. Two repositories, one PR,
    // and a head ref that does not exist on the one being asked.
    return await github.resolveRepo(where).catch(() => null);
  };

  return {
    reviewers: opts.reviewers,
    draft: opts.draft,
    expectReview: opts.expectReview,
    preflight: async (base, at) => {
      // `where` FIRST: it is an input to naming the repository, not just a place
      // to run the preflight once the repository is known.
      const where = await cwdFor(at);
      const repo = await repoOn(where);
      if (!repo || !where) return null;
      const pre = await github.prCreatePreflight(repo, { cwd: where, trunk: opts.trunk, base });
      return {
        branch: pre.branch,
        trunk: pre.trunk,
        base: pre.base,
        aheadOfBase: pre.aheadOfBase,
        dirty: pre.dirty,
        existing: pre.existing
          ? {
              number: pre.existing.number,
              url: pre.existing.url,
              state: pre.existing.state,
              labels: pre.existing.labels ?? [],
            }
          : null,
        cwd: where,
      };
    },
    create: async (input) => {
      // NOT named `cwd`: shadowing the binding's own parameter is how the next
      // reader convinces themselves the two are the same directory.
      const where = await cwdFor(input.cwd);
      const repo = await repoOn(where);
      if (!repo || !where) throw new Error("could not resolve this chat's repo");
      const pre = await github.prCreatePreflight(repo, {
        cwd: where,
        trunk: opts.trunk,
        base: input.base,
      });
      if (!pre.branch) throw new Error("this checkout is on a detached HEAD");
      const pr = await github.createPr(repo, {
        // `where`, NOT the binding's cwd: this is the call that PUSHES. Reading
        // the branch from one checkout and pushing from another would ship
        // whatever the session's directory happened to be sitting on.
        cwd: where,
        branch: pre.branch,
        base: pre.base,
        title: input.title,
        body: input.body,
        draft: input.draft,
        chatId,
      });
      if (!pr) throw new Error("the PR was created but could not be read back");

      // Reviewers next, and NEVER fatally: the PR already exists, so throwing
      // here would leave it open with the agent believing the call failed.
      const reviewers = opts.reviewers.length
        ? await github.requestReviewers(repo, pr.number, opts.reviewers, { chatId })
        : { requested: [], failed: [] };

      // The ownership record. Without it nothing downstream — the PRs panel, the
      // review watcher, the auto-resume rule — can tell whose PR this is.
      let attached = false;
      try {
        await github.attachPr(chatId, pr, repo);
        attached = true;
      } catch {
        /* reported to the agent as a warning line, not a failure */
      }

      const ref: PRRef = {
        number: pr.number,
        url: pr.url,
        branch: pr.branch,
        repo,
        title: pr.title,
        state: pr.state,
      };
      opts.arm?.(chatId, ref);

      return {
        number: pr.number,
        url: pr.url,
        branch: pr.branch,
        base: pr.baseBranch,
        draft: pr.isDraft,
        reviewersRequested: reviewers.requested,
        reviewersFailed: reviewers.failed,
        attached,
        watching: Boolean(opts.arm),
      };
    },
  };
}

/**
 * The catalog as a SESSION sees it — PR numbers, no repo argument required.
 *
 * The broker holds the repo-agnostic version (it is one registry for the whole
 * app); this binds each session's own `owner/name` in, so a tool that was given
 * only `{ number: 96 }` still lands on the right row. An explicit `repo`
 * override always wins, exactly as it does for the watch itself.
 */
export interface SessionPrRegistry {
  snapshot(repo: string, prNumber: number): Promise<PrSnapshot | null>;
  refresh(repo: string, prNumber: number): Promise<PrSnapshot | null>;
  noteWatched(repo: string, prNumber: number): Promise<void>;
  refreshByThread(threadId: string): Promise<PrSnapshot | null>;
  snapshotByThread(threadId: string): Promise<PrSnapshot | null>;
  /** Dispatch's own reviewer on this PR — round count, cap, and last verdict. */
  reviewAgent(repo: string, prNumber: number): Promise<PrReviewAgentState | null>;
  /** Raise this PR's review-round cap by `extra` — the agent-side override. */
  raiseReviewRoundCap(repo: string, prNumber: number, extra: number): Promise<unknown>;
  /**
   * Record a request for Dispatch's own reviewer. Used only in the mode with no
   * GitHub login, where there is no reviewer account to put in GitHub's queue.
   */
  requestReviewAgent(
    repo: string,
    prNumber: number,
    by: string,
    /**
     * The cap recomputed from THIS diff, when the caller knows it. Consulted
     * ahead of the row's stored copy, which under a `dynamic` round policy is
     * only as fresh as the last sweep — see the registry's own comment.
     */
    opts?: { maxRounds?: number },
  ): Promise<{ armed: boolean; reason: string } | null>;
  /**
   * Record that this chat's review actually landed — the completion signal the
   * lease cannot be, since it is taken before the reviewer chat exists.
   */
  /** Record (or clear) GitHub's refusal to queue the reviewer on this PR. */
  noteReviewRequestError(repo: string, prNumber: number, error?: string): Promise<unknown>;
  notePostedReview(
    repo: string,
    prNumber: number,
    by: {
      chatId: string;
      findings?: number;
      event?: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
    },
  ): Promise<unknown>;
}

/**
 * This PR's round cap, confirmed against GitHub only when the cheap answer
 * would be a permanent stop.
 *
 * The catalog row is the free read, and under a `dynamic` policy its
 * `additions`/`deletions` are stale in exactly the window this exists for: the
 * push-then-`request_review` sequence the watcher's own wake() prompt
 * prescribes. Computing the cap off that row would recompute the PRE-PUSH size
 * and refuse a PR that had just earned another round.
 *
 * So the live poll is spent only on the case where it can change the answer —
 * when the row says every round is gone. That is the one verdict with no way
 * back (no further round can spawn, and `watch_pr` stops waiting), so it is
 * worth one GraphQL call to be sure of; every other read stays free, which
 * matters because `watch_pr` makes this one every 20 seconds.
 *
 * A failed refresh keeps the stored answer rather than inventing a bigger cap:
 * "GitHub was unreadable" is not evidence that the diff grew.
 */
export async function freshReviewRoundCap(
  registry: SessionPrRegistry,
  repo: string,
  prNumber: number,
  policy: ResolvedReviewAgent,
  /** Rounds already spent out of the POLICY's allowance — per-PR grants removed. */
  spent: number,
  opts: {
    /**
     * Poll first, whatever the stored row says. For the paths that ACT on the
     * answer — arming a request spends a round — where the conditional poll
     * below is not enough: a force-push that SHRANK the diff leaves a stale cap
     * that is too big, which reads as headroom, so nothing triggers the
     * confirmation and a round gets armed that the policy would not allow.
     *
     * Not the default, because `watch_pr` makes the passive read every 20
     * seconds per watched PR and over-granting by one round until the next
     * sweep is a far smaller problem than a poll per PR per 20s.
     */
    force?: boolean;
  } = {},
): Promise<number> {
  if (policy.rounds.mode !== "dynamic") return policy.maxRounds;
  const live = opts.force ? await registry.refresh(repo, prNumber).catch(catalogFault("refresh", { repo, number: prNumber })) : null;
  if (live) return reviewRoundCap(policy, changedLines(live));
  const stored = await registry.snapshot(repo, prNumber).catch(catalogFault("snapshot", { repo, number: prNumber }));
  const cap = reviewRoundCap(policy, stored ? changedLines(stored) : undefined);
  if (spent < cap) return cap;
  const fresh = await registry.refresh(repo, prNumber).catch(catalogFault("refresh", { repo, number: prNumber }));
  return fresh ? reviewRoundCap(policy, changedLines(fresh)) : cap;
}

/**
 * Exported for its own test: the cap refresh below is read by three tools that
 * each decide whether another review can ever happen, and driving that through
 * a live broker would test the wiring rather than the rule.
 */
export function makePrRegistryBinding(
  registry: SessionPrRegistry,
  github: GitHubService,
  dirs: SessionDirs,
  /** Whose review this is. The registry ignores a post from a chat holding no lease. */
  chatId: string,
  /**
   * The reviewer this project reviews AS, when it has one.
   *
   * The login lives here rather than in the MCP layer because this is where the
   * reviewer identity is already resolved. It is what turns "GitHub refused some
   * reviewer" into "Dispatch's reviewer will not run on this PR" — a request
   * that fails for a human on the reviewers list is a different, much smaller
   * problem, and recording it as a reviewer fault would cry wolf.
   */
  reviewerLogin: string | undefined,
  /**
   * The resolved round policy, so a READ of the reviewer row can report the cap
   * that is actually in force rather than the one the last sweep happened to
   * write.
   *
   * It has to be here and not at each call site because three tools decide
   * "can another round still happen" off this one read — `request_review`'s
   * spent-cap refusal, `watch_pr`'s `reviewsSpent`, and `approve_pr` — and
   * under a `dynamic` policy the stored cap is a function of a diff that moves.
   */
  reviewPolicy: ResolvedReviewAgent | undefined,
): ManagerMcpPrRegistry {
  const repoFor = makeRepoResolver(github, dirs);
  // Degrades to null, logged, rather than throwing: no tool should fail for want of a card.
  return recordingCatalog({
    snapshot: async (n, repo) => {
      const r = await repoFor(repo);
      return r ? registry.snapshot(r, n) : null;
    },
    refresh: async (n, repo) => {
      const r = await repoFor(repo);
      return r ? registry.refresh(r, n) : null;
    },
    noteWatched: async (n, repo) => {
      const r = await repoFor(repo);
      if (r) await registry.noteWatched(r, n);
    },
    noteReviewRequestError: async (n, repo, failed) => {
      const r = await repoFor(repo);
      if (!r) return;
      const login = reviewerLogin?.toLowerCase();
      const mine = login
        ? failed.find((f) => f.reviewer.toLowerCase() === login)
        : undefined;
      // Undefined CLEARS. A call that reports no refusal for our reviewer is a
      // request that worked, which is exactly when a recorded one goes stale.
      await registry.noteReviewRequestError(r, n, mine?.error);
    },
    notePostedReview: async (n, repo, by) => {
      const r = await repoFor(repo);
      if (r) await registry.notePostedReview(r, n, { ...by, chatId });
    },
    reviewAgent: async (n, repo) => {
      const r = await repoFor(repo);
      if (!r) return null;
      const state = await registry.reviewAgent(r, n);
      // The cap, recomputed from the diff as it is NOW.
      //
      // The sweep writes `maxRounds` onto the row every ~90s, which is fine
      // while the number is a constant and wrong the moment it is a function of
      // the diff. The sequence the `wake()` prompt in `pr-review-watcher.ts`
      // actually tells an agent to follow is: push the fix, then call
      // `request_review` — so a push that grows the PR past the next bracket
      // lands squarely in the stale window. Read off the row, the cap is the
      // pre-push one, `request_review` refuses `rounds-spent` without ever
      // setting `requestedAt`, and the sweep that follows raises the
      // denominator onto a row with no request left to claim. The PR then
      // strands on a manual `extraRounds` grant — which is the exact failure
      // dynamic sizing exists to remove.
      //
      // Only when the row ALREADY carries a cap: a row that never recorded one
      // cannot say the cap is reached, and inventing a number here would turn
      // "we don't know" into a confident refusal.
      if (!state || state.maxRounds == null || reviewPolicy?.rounds.mode !== "dynamic") {
        return state;
      }
      const cap = await freshReviewRoundCap(
        registry,
        r,
        n,
        reviewPolicy,
        (state.rounds ?? 0) - (state.extraRounds ?? 0),
      );
      return cap === state.maxRounds ? state : { ...state, maxRounds: cap };
    },
    raiseReviewRoundCap: async (n, repo, extra) => {
      const r = await repoFor(repo);
      if (r) await registry.raiseReviewRoundCap(r, n, extra);
    },
    // Thread ids are globally unique node ids, so these need no repo at all.
    refreshByThread: (threadId) => registry.refreshByThread(threadId),
    snapshotByThread: (threadId) => registry.snapshotByThread(threadId),
  }, chatId);
}

export function makePrApprovalBinding(
  github: GitHubService,
  dirs: SessionDirs,
  chatId: string,
  defaultMethod: WorkflowMergeMethod,
  policy: PrLandingPolicy,
  /**
   * Puts a load-bearing override in front of the human. Injected rather than
   * reached for off the broker so this stays a plain function and the "what
   * happens when they say no" path is testable without a live session.
   */
  confirmOverride: ManagerMcpPrApproval["confirmOverride"],
  /**
   * Dispatch's own reviewer row for a PR. Optional — a deployment with no PR
   * catalog lands on GitHub's evidence alone, which is where this started.
   */
  reviewRounds?: (repo: string, prNumber: number) => Promise<PrReviewAgentState | null>,
  /** The chat's project, named in the update a merge sends to every window. */
  projectId?: string,
): ManagerMcpPrApproval {
  const repoFor = makeRepoResolver(github, dirs);
  const requireRepo = async (override?: string): Promise<string> => {
    const r = await repoFor(override);
    if (!r) throw new Error("could not resolve this chat's repo — pass `repo` as 'owner/name'");
    return r;
  };
  return {
    defaultMethod,
    policy,
    confirmOverride,
    readiness: async (n, repo) => {
      const r = await repoFor(repo);
      if (!r) return null;
      const pr = await github.prDetail(r, n);
      if (!pr) return null;
      const threads = await github.reviewThreads(r, n).catch(() => null);
      // Who was asked vs who actually reported. `reviewDecision` alone can't
      // answer this: it's null both when nobody has reviewed and when the repo
      // has no review requirement, and treating those the same is what let a PR
      // be called done with nobody having looked at it.
      // `null`, NOT an empty result — the same rule `threads` follows above.
      // Coercing a failed read into "requested: []" reads downstream as "nobody
      // was even asked", which points the agent at re-opening the PR through
      // `create_pr` when the actual problem was a transient API error.
      const reviews = await github.prReviewState(r, n).catch(() => null);
      return {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        state: pr.state,
        isDraft: pr.isDraft,
        mergeable: pr.mergeable ?? null,
        mergeStateStatus: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision ?? null,
        labels: pr.labels ?? [],
        checks: pr.checks,
        checksSettling: Date.now() - Date.parse(pr.updatedAt ?? "") < NO_CHECKS_GRACE_MS,
        threads,
        requestedReviewers: reviews?.requested ?? null,
        submittedReviews: reviews?.reported ?? null,
        everSubmittedReviews: reviews?.everReported ?? null,
        // Dispatch's own round record — the review evidence GitHub's
        // `latestReviews` throws away the moment the reviewer is re-queued.
        // Best-effort: an unreadable row is `null`, which the blocker treats as
        // "no help here" and falls back to GitHub alone, exactly as before.
        ...(await (async () => {
          const state = await reviewRounds?.(r, n).catch(catalogFault("reviewer state", { chatId, repo: r, number: n }));
          const v = prReviewAgentView(state ?? undefined);
          return {
            reviewRounds: v
              ? {
                  roundsSpent: v.roundsSpent,
                  posted: v.posted,
                  round: v.round,
                  maxRounds: v.maxRounds,
                }
              : null,
            // Read off the SAME view, in one pass: two reads of the row could
            // disagree, and this exists precisely to explain a `reviewRounds`
            // of null.
            reviewAgentProblem: v?.problem ?? null,
          };
        })()),
      };
    },
    approve: async (n, repo, body) => github.approve(await requireRepo(repo), n, body, { chatId }),
    merge: async (n, repo, method) => {
      // GitHubService.merge already emits the notice, refreshes the PR and fires
      // notePrMerged → the trunk sync, so a manager merge and an observed one
      // land the manager in exactly the same state.
      const target = await requireRepo(repo);
      // An agent may name another repo, whose PR is not one of this project's.
      const ours = !repo || target.toLowerCase() === (await repoFor())?.toLowerCase();
      await github.merge(target, n, method, { chatId, projectId: ours ? projectId : undefined });
    },
  };
}
