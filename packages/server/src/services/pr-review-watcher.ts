/**
 * PrReviewWatcher — server-side "a PR this chat owns needs you" surface.
 *
 * WHY this exists, precisely. `mcp__dispatch-github__watch_pr` is a PULL api: it only
 * works while an agent keeps calling it in a loop. On the run that motivated
 * this file, the agent called it ONCE, got back "no CI checks configured",
 * concluded there was nothing to wait for, and stopped. Two subsequent rounds of
 * review comments landed into silence — and the human found them by opening
 * GitHub, despite the Attention Queue existing and being this app's entire
 * answer to "which chat needs you".
 *
 * So the noticing has to happen where nothing has to remember to ask. This
 * service polls the PRs recorded on chats (`Chat.prs` — the ownership record
 * `create_pr` writes) and raises a `review` attention item when something
 * actually new lands: a submitted review, a new unresolved review thread, a
 * failing check, or CI going green.
 *
 * Two policies are deliberate, not incidental:
 *
 *   - **Dedup, hard.** Each signal fires exactly once, mirroring `watch_pr`'s
 *     "each result reported only once" semantics. A badge that re-fires forever
 *     is worse than no badge: it trains the human to ignore the badge.
 *   - **Auto-resume ONLY the owning chat.** When review activity lands on a PR,
 *     we wake the chat whose own `prs` carries that PR — the chat that opened it
 *     and is the only one that can meaningfully respond. This was chosen over
 *     blanket auto-resume: `Chat.prs` is what makes "whose PR is this" a fact
 *     rather than a guess, and waking unrelated chats to tell them about someone
 *     else's review round is how an autonomy feature becomes a nuisance. Every
 *     other chat gets exactly what a human gets: the badge on the queue.
 *
 * Everything here is best-effort. A `gh` hiccup degrades to "no new activity
 * this pass" (never a false badge, never an abort), and a resume failure leaves
 * the badge standing so the human can still act on it.
 */
import type {
  AttentionItem,
  Chat,
  MessagePart,
  PRRef,
  PrSnapshot,
  ResolvedReviewAgent,
  ReviewKind,
} from "@dispatch/shared";
import { changedLines, resolveWorkflow, reviewRoundCap } from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";
import type { PrPollSnapshot } from "./github.js";
import { FAILING_CONCLUSIONS } from "./mcp/pr-tool-kit.js";
import { catalogFault, type PrScope } from "./pr-registry.js";
import { clearSweepTimer, drainWithin, setSweepTimer } from "./sweep-timer.js";
import { alreadyLogged, logger, traced, type LogFields } from "../log.js";

const log = logger("pr-watcher");
/** A PR read that failed: one line per PR per 10 minutes — the sweep retries every 90s. */
const prFailed = (msg: string, f: LogFields & { repo?: string; number: number }) =>
  log.fallback(null, msg, f, { every: 10 * 60_000, key: `${f.repo}#${f.number}` });

/** How often the watcher sweeps every chat's open PRs. */
export const PR_REVIEW_POLL_MS = 90_000;

/**
 * How often discovery runs — the pass that finds open PRs NO chat owns.
 *
 * Deliberately far slower than the activity sweep. A PR nobody in Dispatch
 * opened has no chat to wake and raises no attention item; discovery exists so
 * it is VISIBLE in the catalog, and a PR appearing in a list within five minutes
 * is not a latency anyone can feel.
 */
export const PR_DISCOVER_MS = 5 * 60_000;

/**
 * The narrow GitHub surface this watcher needs (kept decoupled for tests).
 *
 * One method, because there is now one poll: `GitHubService.pollPrState` reads
 * merge state, checks, threads and the reviewer queue in a single GraphQL round
 * trip. This used to be four methods with four independent failure modes, and
 * `watch_pr` had its own four — the same questions asked twice, with two dedup
 * memories that could disagree about the same PR.
 *
 * `null` = no snapshot this pass. Unlike the old per-signal nulls, this is
 * all-or-nothing: say nothing rather than raise a badge on a partial read, which
 * is the same rule as before, just expressed once.
 */
export interface PrReviewGitHub {
  pollPrState(repo: string, prNumber: number): Promise<PrPollSnapshot | null>;
}

/**
 * Everything a review-spawn decision reads, and nothing else.
 *
 * Narrow on purpose: it makes a stored catalog row and a live poll
 * interchangeable inputs, which is what lets the decision run on a pass where
 * the poll wasn't due. `PrPollSnapshot` satisfies it directly; a stored
 * `PrSnapshot` holds the same queue as reviewers in the `requested` state, and
 * is converted by {@link maybeSpawnReviewFromRow}.
 */
export interface ReviewCandidate {
  repo: string;
  number: number;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  /** Logins with an OUTSTANDING review request. */
  requested: string[];
  /**
   * The diff's size, when the source knows it — what a `dynamic` round policy
   * sizes the cap off (see {@link reviewRoundCap}).
   *
   * Optional because both sources may be missing it and neither failure should
   * stop a review: a poll that could not read the counts, and a catalog row
   * written before they were recorded. Absent resolves to the policy's `base`.
   */
  additions?: number;
  deletions?: number;
}

/**
 * The PR catalog, as this watcher needs it. Structural so the watcher stays
 * testable without a Store, and so the sweep's cadence questions
 * (`due`) live with the rows rather than here.
 */
export interface PrReviewRegistry {
  record(snapshot: PrPollSnapshot, scope: PrScope): Promise<unknown>;
  track(ref: PRRef, scope: PrScope): Promise<unknown>;
  noteError(repo: string, number: number, error: string): Promise<void>;
  due(now?: number): Promise<Array<{ repo: string; number: number } & PrScope>>;
  /**
   * A stored row, cadence ignored — what the review-spawn check reads on the
   * passes where the poll wasn't due. See {@link maybeSpawnReviewFromRow}.
   */
  snapshot(repo: string, number: number): Promise<PrSnapshot | null>;
  /** Record that Dispatch's own reviewer was asked (idempotent per head sha). */
  requestReviewAgent(
    repo: string,
    number: number,
    by: string,
    opts?: { fromQueue?: boolean },
  ): Promise<unknown>;
  /** Take the review job, or null because there isn't one. See the registry. */
  claimReviewAgent(
    repo: string,
    number: number,
    opts: { maxRounds: number },
  ): Promise<{ reviewAgent?: { rounds: number } } | null>;
  /** Attach the reviewer's chat to the row, once it exists. */
  noteReviewChat(repo: string, number: number, chatId: string): Promise<unknown>;
  /** Mirror the round cap and any blocking misconfiguration onto the row. */
  notePolicy(
    repo: string,
    number: number,
    policy: { maxRounds?: number; problem?: string },
  ): Promise<unknown>;
}

/**
 * How the sweep spawns a review, and how it finds out whether it should.
 *
 * Split into a policy read and an action for the same reason the spawn consent
 * surface is: the decision has to be answerable without doing anything. The
 * sweep asks this per PR it just polled, so `policyFor` must be cheap — it reads
 * the project record, which the store already holds.
 */
export interface PrReviewAgentHooks {
  /**
   * This project's reviewer policy; null = no project, or GitHub is unreadable.
   *
   * `problem` travels WITH the policy rather than being reported separately,
   * because the disabled-for-a-reason case is indistinguishable from
   * disabled-on-purpose once it is reduced to `enabled: false` — and those want
   * opposite things from the UI: one is a setting, the other is a fault.
   */
  policyFor(
    projectId: string | undefined,
  ): Promise<{ policy: ResolvedReviewAgent; problem?: string } | null>;
  /** Launch the reviewer. Returns the chat it created, so the row can link to it. */
  spawn(input: {
    projectId: string;
    repo: string;
    number: number;
    round: number;
    policy: ResolvedReviewAgent;
  }): Promise<{ chatId: string } | null>;
}

/** Per-(chat, PR) dedup memory — what we have ALREADY told this chat about. */
interface SeenState {
  /** Review thread ids already surfaced. */
  threads: Set<string>;
  /** check name → the conclusion/status last reported (a pass→fail flip re-fires). */
  checks: Map<string, string>;
  /** `${author}:${state}` of every submitted review already surfaced. */
  reviews: Set<string>;
  /**
   * Fingerprint of the green CI run last seen; `null` while CI is not green;
   * `undefined` until this PR has been observed at all. Reset to null on every
   * pending/red pass so a re-run that goes red→green on the SAME sha re-fires,
   * and keyed to the head sha so a fix push that went green entirely between two
   * sweeps (pending window never observed) still counts as a new pass.
   *
   * The `undefined` state is what keeps a server restart quiet: this memory is
   * in-process, and without it the first sweep after every restart would wake
   * each chat whose PR was already sitting green.
   */
  green?: string | null;
}

/** A reviewer's row state → the `latestReviews` state `reported` carries. */
const REPORTED_STATE: Partial<Record<PrSnapshot["reviewers"][number]["state"], string>> = {
  approved: "APPROVED",
  changes_requested: "CHANGES_REQUESTED",
  commented: "COMMENTED",
  dismissed: "DISMISSED",
};

/**
 * Seed a fresh dedup state from the catalog row — what the LAST process saw.
 *
 * `seen` is in-process, so after a restart every (chat, PR) started empty and
 * the first sweep reported every review, thread and red check already sitting
 * on the PR as new — waking each owning chat with "New activity on your PR:
 * dispatch-review commented" about a review from a week ago. The woken turn
 * bumps the chat's `updatedAt`, which is what the sidebar orders idle rows by
 * on reload, so every install visibly reshuffled the chat list (bayou-boys#430
 * was re-announced after four consecutive updates). The row is persisted, so
 * diffing against it keeps what arrived DURING the downtime as news and drops
 * only what was already told.
 *
 * Fingerprints must match `checkOne` exactly, like `arm`'s. A reviewer whose
 * row state is `in_progress` has no reported key to seed — worst case is the
 * old single noisy sweep, never a missed round.
 */
function seedFromRow(st: SeenState, row: PrSnapshot): void {
  for (const c of row.checks) st.checks.set(c.name, c.conclusion ?? c.status);
  for (const t of row.threads) {
    if (t.isResolved || t.isOutdated) continue;
    st.threads.add(t.id);
  }
  for (const r of row.reviewers) {
    const state = REPORTED_STATE[r.state];
    if (state) st.reviews.add(`${r.login}:${state}`);
  }
  st.green = greenFingerprint(row) ?? null;
}

/**
 * The fingerprint of an all-green CI run, or undefined when it isn't one.
 *
 * Same definition `watch_pr` uses for `checksPassing`: at least one check, all
 * completed, none failing. Zero checks is NOT a pass — on a repo with no CI that
 * would wake every PR's chat to tell it nothing.
 */
function greenFingerprint(
  snap: Pick<PrPollSnapshot, "checks" | "headRefOid">,
): string | undefined {
  const checks = snap.checks ?? [];
  if (!checks.length) return undefined;
  for (const c of checks) {
    if (c.status !== "completed") return undefined;
    if (c.conclusion && FAILING_CONCLUSIONS.has(c.conclusion)) return undefined;
  }
  return snap.headRefOid ?? checks.map((c) => `${c.name}:${c.conclusion}`).sort().join(",");
}

/** One round of new activity on one PR. */
export interface PrReviewActivity {
  chatId: string;
  ref: PRRef;
  /** Human sentences, one per new signal. */
  reasons: string[];
}

export interface PrReviewWatcherOptions {
  store: Store;
  bus: EventBus;
  github: PrReviewGitHub;
  /**
   * Wake a chat with a prompt. Must ensure a live session first — by the time a
   * review round lands the subprocess is usually long gone (same contract as
   * ResumeScheduler's `send`).
   *
   * `parts` is the authorship breakdown for the transcript row: this prompt is
   * DISPATCH talking, and must be rendered as such rather than as a sentence the
   * human sat and typed.
   */
  resume?: (chatId: string, text: string, parts?: MessagePart[]) => Promise<void>;
  /**
   * Is this chat currently busy? A chat mid-turn is already working (very
   * possibly inside `watch_pr`); nudging it would just queue a message behind
   * whatever it's doing. It still gets the badge.
   */
  isBusy?: (chatId: string) => boolean;
  /**
   * The PR catalog. Every poll this sweep makes is handed to it, and its `due`
   * answers decide which rows get polled at all — that's where the adaptive
   * cadence lives. Absent → the watcher behaves exactly as it did before the
   * catalog existed.
   */
  registry?: PrReviewRegistry;
  /**
   * Find open PRs across the projects, including ones no chat owns.
   *
   * A function rather than a GitHub method because resolving project → repo →
   * open PRs needs the Store and the GitHub service together; doing it in the
   * container keeps this class's GitHub surface at one method. Absent →
   * discovery is off and the catalog holds only what chats own.
   */
  discover?: () => Promise<Array<{ projectId: string; ref: PRRef }>>;
  /**
   * Dispatch's own reviewer. Absent → the sweep never spawns one, which is
   * exactly how it behaved before this existed.
   *
   * It hangs off the sweep rather than off `create_pr` because the trigger is a
   * review REQUEST, and requests keep arriving long after a PR is opened — after
   * every fix round, and whenever a human asks on GitHub. The sweep is already
   * the thing that notices what happened on a PR while nobody was looking.
   */
  reviewAgent?: PrReviewAgentHooks;
  intervalMs?: number;
  discoverMs?: number;
  now?: () => number;
  genId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class PrReviewWatcher {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly github: PrReviewGitHub;
  private readonly resumeFn?: (
    chatId: string,
    text: string,
    parts?: MessagePart[],
  ) => Promise<void>;
  private readonly isBusy: (chatId: string) => boolean;
  private readonly registry?: PrReviewRegistry;
  private readonly discoverFn?: () => Promise<Array<{ projectId: string; ref: PRRef }>>;
  private readonly reviewAgent?: PrReviewAgentHooks;
  private readonly intervalMs: number;
  private readonly discoverMs: number;
  /** When discovery last ran; 0 = never, so the first sweep discovers. */
  private lastDiscoverAt = 0;
  private readonly now: () => number;
  private readonly genId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  /** `${chatId}|${repo}#${number}` → what that chat has already been told. */
  private readonly seen = new Map<string, SeenState>();
  private timer: unknown;
  private running = false;
  private disposed = false;
  private sweeping?: Promise<PrReviewActivity[]>;
  /**
   * `repo#number` → the tail of that PR's poll → record → spawn sequences. See
   * {@link withPrLock}.
   */
  private readonly prLocks = new Map<string, Promise<unknown>>();
  /** `repo#number` → the nudge in flight for it, so a burst of requests polls once or twice, not once each. */
  private readonly nudges = new Map<string, { again: boolean; done: Promise<void> }>();

  constructor(opts: PrReviewWatcherOptions) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.github = opts.github;
    this.resumeFn = opts.resume;
    this.isBusy = opts.isBusy ?? (() => false);
    this.registry = opts.registry;
    this.discoverFn = opts.discover;
    this.reviewAgent = opts.reviewAgent;
    this.intervalMs = opts.intervalMs ?? PR_REVIEW_POLL_MS;
    this.discoverMs = opts.discoverMs ?? PR_DISCOVER_MS;
    this.now = opts.now ?? (() => Date.now());
    this.genId = opts.genId ?? (() => Math.random().toString(36).slice(2, 11));
    this.setTimer = opts.setTimer ?? setSweepTimer;
    this.clearTimer = opts.clearTimer ?? clearSweepTimer;
  }

  /** Begin sweeping. Idempotent. */
  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.timer = this.setTimer(() => void this.sweep().catch(alreadyLogged), this.intervalMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /** Let an in-flight sweep land (shutdown + tests), within a bound. */
  drain(): Promise<void> {
    // Nudges too. They run outside the sweep, and one that arrives just before
    // shutdown would otherwise spawn a reviewer chat against services that are
    // already being torn down.
    return drainWithin(Promise.allSettled([this.sweeping, ...[...this.nudges.values()].map((n) => n.done)]), "PR");
  }

  /**
   * Pre-seed a PR's dedup state so the very first sweep after `create_pr`
   * doesn't badge the chat for review activity that predates it. Called by the
   * create path — "arming the watcher" is mostly this plus the fact that the
   * `PRRef` now exists for the sweep to find.
   *
   * This used to just call `stateFor`, which creates an EMPTY state — so it was
   * a no-op and the first sweep still reported every pre-existing check, thread
   * and review as new (review caught this). It now reads the current snapshot
   * and records the same fingerprints `checkOne` would, so only what happens
   * AFTER arming counts as activity.
   *
   * Best-effort and non-fatal: if the reads fail, the state stays empty and the
   * worst case is the old behaviour — one noisy first sweep, never a crash in
   * the create path. Returns a promise so tests can await it; the caller
   * deliberately does not.
   */
  async arm(chatId: string, ref: PRRef): Promise<void> {
    const st = this.stateFor(chatId, ref);
    const repo = ref.repo;
    if (!repo) return;
    const snap = await this.github.pollPrState(repo, ref.number).catch(prFailed("PR poll failed", { chatId, repo, number: ref.number }));
    if (!snap) return;
    // Fingerprints must match `checkOne` EXACTLY, or arming shifts the noise
    // rather than removing it.
    for (const c of snap.checks) st.checks.set(c.name, c.conclusion ?? c.status);
    for (const t of snap.threads) {
      if (t.isResolved || t.isOutdated) continue;
      st.threads.add(t.id);
    }
    for (const r of snap.reported) {
      if (r.state === "PENDING") continue;
      st.reviews.add(`${r.author}:${r.state}`);
    }
    // A PR already green when it's armed has told the chat nothing new.
    st.green = greenFingerprint(snap) ?? null;
    // The catalog gets the arming poll too — a PR opened seconds ago should show
    // its real state, not sit blank until the first sweep comes round.
    await this.registry?.record(snap, { chatId })
      .catch(catalogFault("record", { chatId, repo, number: ref.number }));
  }

  /**
   * A review was just requested on this PR: poll it and spawn the reviewer NOW,
   * not on the next sweep.
   *
   * WHY. The reviewer is only ever spawned by the sweep, which runs every 90s.
   * `request_review` and `create_pr` only arm a flag (or put an account in
   * GitHub's queue) and then leave it for the sweep to notice. Measured on
   * bayou-boys and dispatch PRs, a request took 80–195s to become a posted
   * review, and the reviewer's own run was only 30–110s of that. The rest was
   * waiting for the sweep, paid again on every round of every PR.
   *
   * The poll is a fresh one, not the stored row. The order this arrives in is
   * push, then request: the row's head can still be the commit the last
   * round reviewed, and `claimReviewAgent` would refuse it as already reviewed.
   * A GitHub-queue request also needs a fresh read, because that is the only
   * place the requested login shows up.
   *
   * Coalesced per PR. `request_review` can ask both Dispatch's local reviewer
   * and GitHub reviewers in one call. A request that lands while a nudge is
   * running sets `again`, so that request still gets its own poll, and
   * anything more collapses into that one rerun. Best-effort throughout: a
   * failure here just leaves the PR to the sweep.
   */
  nudgeReview(repo: string, number: number, scope: PrScope): Promise<void> {
    if (this.disposed || !this.reviewAgent) return Promise.resolve();
    const key = `${repo}#${number}`;
    const live = this.nudges.get(key);
    if (live) {
      live.again = true;
      return live.done;
    }
    const entry = { again: false, done: Promise.resolve() };
    this.nudges.set(key, entry);
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          await this.nudgeOnce(repo, number, scope).catch(log.swallow("reviewer nudge failed", { repo, number }));
        } while (entry.again && !this.disposed);
      } finally {
        this.nudges.delete(key);
      }
    })();
    return entry.done;
  }

  private async nudgeOnce(repo: string, number: number, scope: PrScope): Promise<void> {
    const hooks = this.reviewAgent;
    if (!hooks || !scope.projectId) return;
    // Policy first: it is cheap, and a project with no reviewer configured
    // should not pay a GitHub poll for every `request_review`.
    const resolved = await hooks.policyFor(scope.projectId).catch(log.fallback(null, "review policy could not be read", { projectId: scope.projectId }));
    if (!resolved?.policy.enabled) return;
    await this.withPrLock(repo, number, async () => {
      if (this.disposed) return;
      const snap = await this.github.pollPrState(repo, number).catch(prFailed("PR poll failed", { repo, number }));
      if (!snap || this.disposed) return;
      await this.registry?.record(snap, scope).catch(catalogFault("record", { repo, number }));
      await this.maybeSpawnReview(snap, scope).catch(log.swallow("reviewer spawn check failed", { repo, number }));
    });
  }

  /**
   * Run one poll → record → spawn sequence for a PR, one at a time per PR.
   *
   * Two races, both new once `nudgeReview` could run alongside a sweep:
   *
   *   - The claim is a read-then-write on the row. Two decisions in flight
   *     could both read "requested, unclaimed" and launch two reviewers for
   *     one round.
   *   - `record` overwrites the row's head unconditionally. A sweep poll that
   *     STARTED before a push can return after the nudge for that push has
   *     recorded the new head and claimed its round. Its stale head then makes
   *     the claimed round look unreviewed, and a GitHub-queue request still
   *     listed in that old snapshot re-arms it: a second reviewer, on old code,
   *     while the real round is running.
   *
   * So the lock covers the poll as well as the spawn, not just the spawn.
   * Per PR, so it never slows a sweep's other PRs.
   */
  private withPrLock<T>(repo: string, number: number, fn: () => Promise<T>): Promise<T> {
    const key = `${repo}#${number}`;
    const next = (this.prLocks.get(key) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => undefined);
    this.prLocks.set(key, tail);
    void tail.then(() => {
      if (this.prLocks.get(key) === tail) this.prLocks.delete(key);
    });
    return next;
  }

  /**
   * One full pass over every chat's PRs. Returns the activity it raised, so
   * tests (and a future manual "check now" button) can assert on it directly.
   * Joins a pass already running: one hung `gh` used to stack a new one per tick.
   */
  sweep(): Promise<PrReviewActivity[]> {
    return (this.sweeping ??= traced(log, "PR sweep", () => this.runSweep(), (out) => ({ activity: out.length }))
      .finally(() => { this.sweeping = undefined; }));
  }

  /* --------------------------------------------------------------- internals */

  private async runSweep(): Promise<PrReviewActivity[]> {
    // Discovery FIRST, so a PR found this pass is polled on this pass rather
    // than waiting a full interval to be looked at.
    await this.discoverUnowned().catch(log.swallow("PR discovery failed"));

    const chats = await this.store.listChats().catch(readFault("chat list", {}, [] as Chat[]));
    /** Every PR an owning chat covered — so the unowned pass doesn't re-poll it. */
    const owned = new Set<string>();
    const work: Array<{ chat: Chat; ref: PRRef; scope: PrScope }> = [];
    for (const chat of chats) {
      for (const ref of chat.prs ?? []) {
        // A merged/closed PR is over. Note the state on the REF rather than
        // re-polling it forever — a chat with a year of landed PRs must not cost
        // a `gh` call per PR per sweep.
        if (ref.state === "merged" || ref.state === "closed") continue;
        const scope: PrScope = { chatId: chat.id, projectId: chat.projectId || undefined };
        work.push({ chat, ref, scope });
        // The row is created from the ref alone, ALWAYS — even when the poll
        // won't be due. A PR the catalog has never heard of must appear at once;
        // waiting for its turn in the cadence would leave a just-opened PR
        // missing from the list for as long as the backoff said. Creating them
        // BEFORE the due set is read is what makes a brand-new row (nextPollAt
        // 0) get its first poll on this very pass rather than the next one.
        if (ref.repo) {
          owned.add(`${ref.repo}#${ref.number}`);
          await this.registry?.track(ref, scope).catch(catalogFault("track", { chatId: chat.id, repo: ref.repo, number: ref.number }));
        }
      }
    }

    // The due rows are read ONCE per sweep and then serve BOTH passes below.
    // Asking the catalog per PR would mean re-reading the whole roster file for
    // every PR in it, which is quadratic in the one dimension this feature is
    // expected to grow in.
    const due = await this.dueRows();

    const out: PrReviewActivity[] = [];
    for (const { chat, ref, scope } of work) {
      if (this.disposed) return out;
      const activity = await this.checkOne(chat, ref, scope, due?.keys ?? null)
        .catch(prFailed("PR check failed", { chatId: chat.id, repo: ref.repo, number: ref.number }));
      if (activity) out.push(activity);
    }
    await this.pollUnowned(owned, due?.rows ?? []).catch(log.swallow("unowned PR refresh failed"));
    return out;
  }

  /**
   * The rows due this pass, plus their `repo#number` keys for membership tests —
   * or `null` when there is no catalog, which means "poll everything" and is
   * exactly how this watcher behaved before the catalog existed.
   */
  private async dueRows(): Promise<{
    rows: Array<{ repo: string; number: number } & PrScope>;
    keys: Set<string>;
  } | null> {
    if (!this.registry) return null;
    const rows = await this.registry.due(this.now()).catch(catalogFault("due list"));
    if (!rows) return null;
    return { rows, keys: new Set(rows.map((r) => `${r.repo}#${r.number}`)) };
  }

  /**
   * Find open PRs no chat owns and put them in the catalog, unattributed.
   *
   * They raise no attention and wake nobody — there is no owning chat, and
   * badging a human's PR is the nuisance this module's docblock rules out. They
   * are here to be SEEN, which is the same reason a worktree that appeared from
   * outside is listed as `external` rather than hidden.
   */
  private async discoverUnowned(): Promise<void> {
    if (!this.discoverFn || !this.registry) return;
    const now = this.now();
    if (now - this.lastDiscoverAt < this.discoverMs) return;
    this.lastDiscoverAt = now;
    for (const { projectId, ref } of await this.discoverFn()) {
      await this.registry.track(ref, { projectId }).catch(catalogFault("track", { projectId, repo: ref.repo, number: ref.number }));
    }
  }

  /**
   * Refresh catalog rows that no chat's sweep covered — the discovered ones.
   * Same due-based cadence, no attention side effects.
   */
  private async pollUnowned(
    covered: ReadonlySet<string>,
    due: ReadonlyArray<{ repo: string; number: number } & PrScope>,
  ): Promise<void> {
    if (!this.registry) return;
    for (const row of due) {
      if (this.disposed) return;
      if (covered.has(`${row.repo}#${row.number}`)) continue;
      const registry = this.registry;
      await this.withPrLock(row.repo, row.number, async () => {
        const snap = await this.github.pollPrState(row.repo, row.number).catch(
          prFailed("PR poll failed", { repo: row.repo, number: row.number, projectId: row.projectId }),
        );
        if (this.disposed) return; // `drain` may have stopped waiting: the store is closing
        if (!snap) {
          await registry
            .noteError(row.repo, row.number, "GitHub could not be read for this PR")
            .catch(catalogFault("error note", { repo: row.repo, number: row.number }));
          return;
        }
        await registry.record(snap, { projectId: row.projectId }).catch(catalogFault("record", { repo: row.repo, number: row.number }));
        await this.maybeSpawnReview(snap, { projectId: row.projectId })
          .catch(log.swallow("reviewer spawn check failed", { repo: row.repo, number: row.number }));
      });
    }
  }

  /**
   * Consider spawning a reviewer for a PR this pass did NOT poll.
   *
   * The decision needs a reviewer queue, not a fresh one — so it reads the
   * catalog row, which costs one indexed row read and no GitHub call. That is
   * what lets it run on every sweep for every open PR regardless of the poll
   * cadence, which is the whole point: see the bug at {@link checkOne}.
   */
  private async maybeSpawnReviewFromRow(row: PrSnapshot | null, scope: PrScope): Promise<void> {
    if (!this.reviewAgent || !this.registry || !row) return;
    await this.maybeSpawnReview(
      {
        repo: row.repo,
        number: row.number,
        state: row.state,
        isDraft: row.isDraft,
        // The same derivation `pollPrState` makes — the row stores the queue as
        // reviewer states, and the two must not drift.
        requested: row.reviewers.filter((r) => r.state === "requested").map((r) => r.login),
        additions: row.additions,
        deletions: row.deletions,
      },
      scope,
    );
  }

  /**
   * Spawn Dispatch's own reviewer, if this PR is asking for one.
   *
   * Runs off every poll rather than off any single event, because the two
   * request sources arrive differently: a local request is a write we made, and
   * a GitHub one is a field that quietly appears in the reviewer queue between
   * one sweep and the next. Reading both from the same snapshot is what keeps
   * "was a review requested" a single question with a single answer.
   *
   * Takes only {@link ReviewCandidate} — the four facts the decision actually
   * reads — so a stored row serves it exactly as well as a live poll does.
   *
   * Every failure here is swallowed. A sweep that cannot spawn a reviewer must
   * still record the poll, raise its attention items and move to the next PR —
   * this is an addition to the sweep, not a new way for it to die.
   */
  private async maybeSpawnReview(snapshot: ReviewCandidate, scope: PrScope): Promise<void> {
    const hooks = this.reviewAgent;
    const registry = this.registry;
    if (!hooks || !registry || snapshot.state !== "open") return;
    // A draft is the author saying "not yet". Reviewing one spends a round on
    // code that is expected to change, and `create_pr` requests reviewers on
    // drafts too — so honouring the request here would make `draft: true` cost
    // a review every time. A draft can still be reviewed on demand from its row.
    if (snapshot.isDraft) return;
    const projectId = scope.projectId;
    if (!projectId) return;
    const resolved = await hooks.policyFor(projectId);
    // The cap for THIS pull request, which under a `dynamic` policy is a
    // function of its diff and therefore moves as the branch grows. Computed
    // once here and then carried everywhere — onto the row, into the claim, and
    // into the reviewer's own briefing — because a second derivation anywhere
    // downstream is a PR whose chip says spent while the sweep keeps spawning.
    //
    // Recomputing it every pass is a feature, not churn: push another 600 lines
    // onto a PR that had used its last round and the next sweep re-arms it,
    // which is exactly the behaviour "size the cap to the diff" promises.
    const maxRounds = resolved
      ? reviewRoundCap(resolved.policy, changedLines(snapshot))
      : undefined;
    // BEFORE the enabled gate, and on every pass: the state most worth showing
    // is the one where the reviewer is disabled by a missing credential, and
    // that is exactly the case in which nothing further down ever writes a row.
    // `notePolicy` no-ops unless something actually changed.
    await registry
      .notePolicy(snapshot.repo, snapshot.number, {
        maxRounds,
        problem: resolved?.problem,
      })
      .catch(catalogFault("policy note", { repo: snapshot.repo, number: snapshot.number }));
    const policy = resolved?.policy;
    if (!policy?.enabled) return;

    // GitHub-sourced request: the configured account is sitting in the queue.
    // Recorded onto the row first so both sources converge on one fact before
    // anything reads it — see `PrReviewAgentStateSchema`.
    if (policy.login) {
      const login = policy.login.toLowerCase();
      if (snapshot.requested.some((r) => r.toLowerCase() === login)) {
        await registry.requestReviewAgent(snapshot.repo, snapshot.number, policy.login, {
          fromQueue: true,
        });
      }
    }

    const claimed = await registry.claimReviewAgent(snapshot.repo, snapshot.number, {
      maxRounds: maxRounds ?? policy.maxRounds,
    });
    if (!claimed) return;

    const round = claimed.reviewAgent?.rounds ?? 1;
    // Shut down while deciding: launching a chat now would start a session on
    // services being torn down. The claimed round stays on the row unspawned,
    // exactly as when `spawn` fails.
    if (this.disposed) return;
    const chat = await hooks.spawn({
      projectId,
      repo: snapshot.repo,
      number: snapshot.number,
      round,
      // The EFFECTIVE cap, not the static one. This is what reaches the
      // reviewer's briefing ("round 2 of at most 3"), and a reviewer told it has
      // four rounds when the row will only grant two writes a first pass that
      // defers the hard half of the diff to a round that never comes.
      policy: { ...policy, maxRounds: maxRounds ?? policy.maxRounds },
    });
    if (chat) {
      await registry
        .noteReviewChat(snapshot.repo, snapshot.number, chat.chatId)
        .catch(catalogFault("reviewer chat note", { repo: snapshot.repo, number: snapshot.number }));
      this.bus.publish({
        type: "notice",
        level: "info",
        text:
          `Reviewing PR #${snapshot.number} in ${snapshot.repo} ` +
          `(round ${round} of ${maxRounds ?? policy.maxRounds})`,
      });
    }
  }

  private async checkOne(
    chat: Chat,
    ref: PRRef,
    scope: PrScope,
    due: ReadonlySet<string> | null,
  ): Promise<PrReviewActivity | null> {
    const repo = ref.repo;
    // Without an owner/repo there is nothing pollable: the poll is one GraphQL
    // query, and GraphQL cannot auto-detect a repository the way `gh pr view`
    // could. A ref that old predates `repo` being recorded.
    if (!repo) return null;
    // The catalog decides WHEN, via its adaptive cadence: a PR with a reviewer on
    // the hook or CI in flight stays on the sweep's own interval, and only a
    // genuinely parked one backs off.
    //
    // The review-spawn check runs ANYWAY, off the stored row. It used to sit
    // below this line, and that starved it in the one case it exists for: every
    // `watch_pr` poll records a snapshot, which re-arms `nextPollAt` to 30s out,
    // and `watch_pr` polls every 20s. So an author looping on `watch_pr` — which
    // is exactly what the workflow tells it to do the moment `create_pr`
    // returns — held its own PR permanently un-due, this returned before the
    // spawn every single 90s pass, and no reviewer was ever launched. The chat
    // then waited for a review its own waiting had suppressed. Observed on
    // the-salesman#138: 13 minutes in `watch_pr`, `dispatch-review` sitting in
    // the queue the whole time, zero rounds spent, merged unreviewed.
    if (due && !due.has(`${repo}#${ref.number}`)) {
      await this.withPrLock(repo, ref.number, async () => {
        const row = (await this.registry?.snapshot(repo, ref.number).catch(catalogFault("snapshot", { chatId: chat.id, repo, number: ref.number }))) ?? null;
        // The same starvation, for the green memory: while the owner loops
        // `watch_pr` this branch is all the sweep ever runs, so without syncing here
        // the green it already saw through `watch_pr` looks brand-new once the row
        // falls due — and wakes a chat that deliberately left its PR open (hold, a
        // denied override, "just open it") with "land it". A row this pass skipped
        // was recorded by a poll someone already acted on, so it is taken silently.
        //
        // A FIRST sighting here (straight after a restart) seeds everything from
        // the row, not just green: this branch used to create an otherwise-empty
        // state, so the day the parked PR fell due its old reviews all fired.
        if (row) {
          const fresh = !this.seen.has(this.key(chat.id, ref));
          const st = this.stateFor(chat.id, ref);
          if (fresh) seedFromRow(st, row);
          else st.green = greenFingerprint(row) ?? null;
        }
        await this.maybeSpawnReviewFromRow(row, scope).catch(log.swallow("reviewer spawn check failed", { chatId: chat.id, repo, number: ref.number }));
      });
      return null;
    }

    const snap = await this.withPrLock(repo, ref.number, async () => {
      const polled = await this.github.pollPrState(repo, ref.number)
        .catch(prFailed("PR poll failed", { chatId: chat.id, repo, number: ref.number }));
      if (this.disposed) return null; // as in `pollUnowned`
      // Unreadable this pass → say nothing. A badge raised on a failed read is a
      // false alarm, and false alarms are how a queue stops being read.
      if (!polled) {
        await this.registry
          ?.noteError(repo, ref.number, "GitHub could not be read for this PR")
          .catch(catalogFault("error note", { chatId: chat.id, repo, number: ref.number }));
        return null;
      }
      // Seed BEFORE `record`: that call overwrites the row with this very poll,
      // and diffing a snapshot against itself would hide what arrived while the
      // server was down.
      if (!this.seen.has(this.key(chat.id, ref))) {
        const prior = (await this.registry?.snapshot(repo, ref.number).catch(catalogFault("snapshot", { chatId: chat.id, repo, number: ref.number }))) ?? null;
        const st = this.stateFor(chat.id, ref);
        if (prior) seedFromRow(st, prior);
      }
      await this.registry?.record(polled, scope).catch(catalogFault("record", { chatId: chat.id, repo, number: ref.number }));
      await this.maybeSpawnReview(polled, scope)
        .catch(log.swallow("reviewer spawn check failed", { chatId: chat.id, repo, number: ref.number }));
      return polled;
    });
    if (!snap) return null;
    if (snap.state !== "open") {
      await this.markSettled(chat.id, ref, snap.state);
      return null;
    }

    const st = this.stateFor(chat.id, ref);
    const checks = snap.checks;
    const threads = snap.threads;
    const reviews = { reported: snap.reported };

    const reasons: string[] = [];
    // Which CLASS of activity fired, so notification filters can be finer than
    // "review": a red check is worth a 2am push, a nit is not. A single poll can
    // find several, so this is a set and the item carries all of them.
    const reviewKinds = new Set<ReviewKind>();

    for (const c of checks ?? []) {
      const conclusion = c.conclusion ?? undefined;
      const fingerprint = conclusion ?? c.status;
      const failing = conclusion !== undefined && FAILING_CONCLUSIONS.has(conclusion);
      if (failing && st.checks.get(c.name) !== fingerprint) {
        reasons.push(`check "${c.name}" ${conclusion}`);
        reviewKinds.add("check");
      }
      st.checks.set(c.name, fingerprint);
    }

    // The other half of "the agent went idle waiting on CI": a chat that stopped
    // calling `watch_pr` was woken for a red build but never for the green one,
    // so a landable PR sat there with nobody landing it.
    const green = greenFingerprint(snap) ?? null;
    if (green && st.green !== undefined && st.green !== green) {
      reasons.push(`CI passed (${checks.length} check${checks.length === 1 ? "" : "s"})`);
      reviewKinds.add("passed");
    }
    st.green = green;

    for (const t of threads ?? []) {
      if (t.isResolved || t.isOutdated) continue;
      if (st.threads.has(t.id)) continue;
      st.threads.add(t.id);
      reasons.push(`review comment from ${t.author ?? "a reviewer"}${t.path ? ` on ${t.path}` : ""}`);
      reviewKinds.add("comment");
    }

    for (const r of reviews?.reported ?? []) {
      // PENDING is a draft review nobody can see yet — not activity.
      if (r.state === "PENDING") continue;
      const key = `${r.author}:${r.state}`;
      if (st.reviews.has(key)) continue;
      st.reviews.add(key);
      reasons.push(`${r.author} ${r.state.toLowerCase().replace(/_/g, " ")}`);
      reviewKinds.add("review");
    }

    if (!reasons.length) return null;

    const summary = `PR #${ref.number}: ${reasons.join("; ")}`;
    const item: AttentionItem = {
      // Stable per ROUND, not per PR: an id that never changed would let the
      // queue's dedup-by-id silently swallow the second round of comments —
      // which is the exact failure this service exists to prevent.
      id: `att-review-${chat.id}-${ref.number}-${this.genId()}`,
      chatId: chat.id,
      kind: "review",
      summary,
      projectId: chat.projectId || undefined,
      prNumber: ref.number,
      url: ref.url,
      reviewKinds: [...reviewKinds],
      createdAt: this.now(),
    };
    this.bus.publish({ type: "attention-add", item });

    // ONLY the owning chat is woken — see the module docblock. `chat` here IS the
    // owner by construction: we found this PR by walking ITS `prs`.
    await this.wake(chat, ref, reasons, reviewKinds);
    return { chatId: chat.id, ref, reasons };
  }

  /** Nudge the owning chat to work the round, unless it's already busy. */
  private async wake(
    { id: chatId, projectId }: Chat,
    ref: PRRef,
    reasons: string[],
    kinds: ReadonlySet<ReviewKind>,
  ): Promise<void> {
    if (!this.resumeFn || this.isBusy(chatId)) return;
    const head = `PR #${ref.number}${ref.url ? ` (${ref.url})` : ""}`;
    // A green build alone is not a review round: "address what it reports" with
    // nothing to address sends the agent hunting for work. It gets its own
    // instruction — confirm nothing is outstanding, then land.
    const onlyPassed = kinds.size === 1 && kinds.has("passed");
    // On `pr` there is nobody to put back on the hook, and `request_review` refuses.
    const project = await this.store.getProject(projectId).catch(readFault("project"));
    const { requirePr, reviewLoop } = resolveWorkflow(project);
    const unreviewed = requirePr && !reviewLoop;
    const prompt = onlyPassed
      ? `CI passed on your ${head}.\n\n` +
        "Call `mcp__dispatch-github__watch_pr` to confirm nothing else is outstanding " +
        "(open review threads, a reviewer still on the hook). If the PR is landable, land " +
        "it the way this project lands changes — unless the user asked to look first."
      : `New activity on your ${head}: ` +
      `${reasons.join("; ")}.\n\n` +
      "Work this review round: call `mcp__dispatch-github__watch_pr` for the details, address " +
      "what it reports, call `mcp__dispatch-github__resolve_thread` for each thread you actually " +
      "fixed, and " +
      (unreviewed
        ? "push your fixes. PRs here are not reviewed, so don't request one. "
        : "once your fixes are pushed call `mcp__dispatch-github__request_review` to put " +
          "the reviewer back on the hook (submitting a review clears their request — new " +
          "commits do NOT re-queue them). ") +
      "Keep going until the PR lands.";
    // Sent as a `brief`, not as bare text: nobody typed this. Rendered flat it
    // arrived in the human's own speech bubble, so the transcript read as though
    // they had sat there and dictated the watcher's standing instructions —
    // which is both untrue and unreadable next to what they actually said.
    // `composeMessageText` of a lone brief is the text verbatim, so the model
    // receives exactly the prompt it always did.
    const parts: MessagePart[] = [
      {
        kind: "brief",
        label: onlyPassed ? `PR #${ref.number} — CI passed` : `PR #${ref.number} — new review activity`,
        text: prompt,
      },
    ];
    await this.resumeFn(chatId, prompt, parts).catch((err: unknown) => {
      // Leave the badge standing — the human can still act on it.
      this.bus.publish({
        type: "notice",
        chatId,
        level: "warn",
        text: `Could not resume this chat for PR #${ref.number}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    });
  }

  /**
   * Record a PR's terminal state on the chat so later sweeps skip it, and drop
   * its dedup memory (nothing more will ever be reported for it).
   */
  private async markSettled(
    chatId: string,
    ref: PRRef,
    state: "merged" | "closed",
  ): Promise<void> {
    this.seen.delete(this.key(chatId, ref));
    try {
      const chat = await this.store.getChat(chatId);
      if (!chat) return;
      const prs = (chat.prs ?? []).map((p) =>
        p.number === ref.number && p.repo === ref.repo
          ? { ...p, state, settledAt: p.settledAt ?? this.now() }
          : p,
      );
      // `updatedAt` is NOT stamped. This fires from a sweep, so it lands on
      // chats that finished weeks ago — and because the sweep walks a batch at a
      // time, it walks them back to the top of the Idle queue (which sorts by
      // `updatedAt`) in groups. "Your PR landed" reaches the human through the
      // `attention-add` below, which is the channel built for it; re-sorting
      // their whole sidebar is not a second, better notification.
      const saved = await this.store.saveChat({ ...chat, prs });
      this.bus.publish({ type: "chat-update", chat: saved });
      // "It landed" is the one PR event that closes a loop rather than opening
      // one, and until now it was the only state change the human had to go
      // looking for. It rides the `review` kind (so it inherits the queue's
      // triage weight) but carries the `settled` sub-kind, which is what lets
      // someone keep failed-check pushes and mute merge confetti.
      this.bus.publish({
        type: "attention-add",
        item: {
          id: `att-review-${chatId}-${ref.number}-settled`,
          chatId,
          kind: "review",
          summary: `PR #${ref.number} ${state}`,
          projectId: chat.projectId || undefined,
          prNumber: ref.number,
          url: ref.url,
          reviewKinds: ["settled"],
          createdAt: this.now(),
        },
      });
    } catch {
      /* best-effort: a failed write just means we re-poll it next sweep */
    }
  }

  private key(chatId: string, ref: PRRef): string {
    return `${chatId}|${ref.repo ?? ""}#${ref.number}`;
  }

  private stateFor(chatId: string, ref: PRRef): SeenState {
    const k = this.key(chatId, ref);
    let st = this.seen.get(k);
    if (!st) {
      st = { threads: new Set(), checks: new Map(), reviews: new Set() };
      this.seen.set(k, st);
    }
    return st;
  }
}
