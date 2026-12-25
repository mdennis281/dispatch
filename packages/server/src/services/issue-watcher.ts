/**
 * IssueWatcher — polls each enrolled project's tracker for issues opened since
 * the project was enrolled, claims the ones its filters admit, and starts ONE
 * chat per batch to handle them.
 *
 * What it is careful about, in the order that has bitten similar things:
 *
 * - **Two instances, one repo.** Stable and dev share `config/` (so both see a
 *   project enrolled) but not `data/` (so neither sees the other's claims). The
 *   lock that both can see is the claim LABEL on the issue: a poll skips any
 *   issue already carrying it, and labels before it spawns. This instance only
 *   runs the watcher at all when `active` says so — the installed app, never
 *   `pnpm dev` — but the label is what makes that a belt rather than the braces.
 * - **The backlog.** Enrolling a project records a baseline, and only an issue
 *   opened AFTER it is ever taken. Without that, flipping the switch on a repo
 *   with 40 open issues would spawn for all 40 at once.
 * - **Concurrency.** `maxConcurrent` bounds the issues in flight per project
 *   (claimed or working, with a chat that still exists), so a busy tracker
 *   fills the cap and waits rather than fanning out.
 * - **The poll cadence is per project**, not global: the timer ticks every
 *   minute, but a project is only read when its own `intervalMinutes` are up.
 *   The forced "poll now" from the pane bypasses that one check and nothing else.
 *
 * It notices and hands off. Spawning goes through an injected `spawn` (the
 * container wires it to `launchAgentTask`), the same shape as the PR watcher's
 * reviewer hook, so this file never learns what a chat is.
 */
import {
  HttpError,
  issueKey,
  issueSourceLabel,
  matchIssue,
  resolveIssuePolicy,
  type Issue,
  type IssueClaim,
  type IssueConfig,
  type IssueWatch,
  type ResolvedIssuePolicy,
  realProjects,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { clearSweepTimer, drainWithin, setSweepTimer } from "./sweep-timer.js";
import type { BoundIssueTracker } from "./issues/service.js";
import { alreadyLogged, logger, traced } from "../log.js";
import { readFault } from "../store/read-fault.js";

const log = logger("issue-watcher");

/** How often the timer ticks. Each project then decides whether it is due. */
export const ISSUE_TICK_MS = 60_000;

/** Issues read per poll — enough that a burst since the last poll all fits. */
const POLL_LIMIT = 100;

/**
 * How long a row may sit at `claimed` with no chat before it is treated as an
 * interrupted claim. Claim → label → spawn spans several awaits, and a restart
 * in that window (every app upgrade is one) leaves the row parked there with
 * nothing that would ever move it. Generous, because a slow spawn is not a
 * dead one: launching a chat reads GitHub and starts a runtime.
 */
export const CLAIM_GRACE_MS = 10 * 60_000;

export interface IssueWatcherSpawn {
  projectId: string;
  issues: Issue[];
  policy: ResolvedIssuePolicy;
  sourceLabel: string;
}

export interface IssueWatcherOptions {
  store: Pick<
    Store,
    | "listProjects"
    | "getProject"
    | "getSettings"
    | "listIssueClaims"
    | "claimIssues"
    | "updateIssueClaim"
    | "deleteIssueClaim"
    | "getIssueWatch"
    | "saveIssueWatch"
  >;
  bus: Pick<EventBus, "publish" | "on">;
  /** The project's authored `issues:` block — null when it has none. */
  configFor: (projectId: string) => IssueConfig | null;
  /** The project's tracker, or null when nothing claims its remote. */
  trackerFor: (projectId: string) => Promise<BoundIssueTracker | null>;
  /** Start the chat for a batch. Null = it could not be started. */
  spawn: (input: IssueWatcherSpawn) => Promise<{ chatId: string } | null>;
  /** Does this chat still exist? Undefined = unknown (treated as alive). */
  chatExists?: (chatId: string) => Promise<boolean>;
  /**
   * Whether THIS process should poll at all. False on a dev checkout, where a
   * poll would race the installed instance for the same issues. Read per tick,
   * never cached, so a test can flip it.
   */
  active?: () => boolean;
  tickMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** What one project's poll did — returned to "poll now", recorded for the pane. */
export interface IssuePollResult {
  projectId: string;
  /** Why nothing was read at all, when nothing was. */
  skipped?: "disabled" | "not-due" | "no-source" | "baseline-set" | "at-capacity" | "inactive";
  seen: NonNullable<IssueWatch["lastSeen"]>;
  taken: number[];
  chatId?: string;
  error?: string;
}

/**
 * One open issue as the pane lists it: the tracker's row plus what THIS
 * instance would do with it — the claim it already holds, or why the next
 * poll would pass it over. The pane's "why didn't it pick that one up" answer,
 * and the row a human hands over by hand.
 */
export interface ListedIssue {
  issue: Issue;
  claim?: Pick<IssueClaim, "state" | "chatId" | "note">;
  /** Why a poll would not take it; absent when it would. */
  reason?: string;
}

/** What a manual hand-over did — per issue, since some may be refused. */
export interface IssueTakeResult {
  projectId: string;
  taken: number[];
  refused: Array<{ number: number; reason: string }>;
  chatId?: string;
  error?: string;
}

export class IssueWatcher {
  private readonly store: IssueWatcherOptions["store"];
  private readonly bus: IssueWatcherOptions["bus"];
  private readonly opts: IssueWatcherOptions;
  private readonly tickMs: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<IssueWatcherOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<IssueWatcherOptions["clearTimer"]>;

  private timer: unknown;
  private running = false;
  private disposed = false;
  private inflight: Promise<void> | undefined;
  /** Polls run one at a time, project by project, in the order asked. */
  private chain: Promise<unknown> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;

  constructor(opts: IssueWatcherOptions) {
    this.opts = opts;
    this.store = opts.store;
    this.bus = opts.bus;
    this.tickMs = opts.tickMs ?? ISSUE_TICK_MS;
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? setSweepTimer;
    this.clearTimer = opts.clearTimer ?? clearSweepTimer;
  }

  /** Is this instance the one that polls? */
  get active(): boolean {
    return this.opts.active?.() ?? true;
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.timer = this.setTimer(() => void this.sweep().catch(alreadyLogged), this.tickMs);
    // A deleted chat releases what it was holding. The claim row stays, marked
    // released, so the poll does not hand the same issue straight back out —
    // deleting the chat was the human saying stop.
    this.unsubscribe = this.bus.on("chat-deleted", (evt) => {
      void this.releaseChat(evt.chatId).catch(log.swallow("issue claim release failed", { chatId: evt.chatId }));
    });
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /** Let an in-flight pass land, within a bound (see {@link drainWithin}). */
  drain(): Promise<void> {
    return drainWithin(this.inflight, "issue");
  }

  /** One pass over every project. Serialised behind any pass already running. */
  async sweep(): Promise<IssuePollResult[]> {
    const run = this.chain.then(() => traced(log, "issue sweep", () => this.runSweep(), (out) => ({
      projects: out.length,
      taken: out.reduce((n, r) => n + r.taken.length, 0),
      errors: out.filter((r) => r.error).length,
    })));
    this.chain = run.catch(() => undefined);
    this.inflight = this.chain.then(() => undefined);
    return run;
  }

  /**
   * Poll one project NOW, ignoring its interval. The pane's button. Still
   * respects everything else — enrolment, the master switch, the baseline, the
   * cap — because "now" is about when, not about what.
   */
  async pollNow(projectId: string): Promise<IssuePollResult> {
    const run = this.chain.then(() => this.pollProject(projectId, { force: true }));
    this.chain = run.catch(() => undefined);
    this.inflight = this.chain.then(() => undefined);
    return run;
  }

  private async runSweep(): Promise<IssuePollResult[]> {
    if (this.disposed) return [];
    const out: IssuePollResult[] = [];
    for (const project of realProjects(await this.store.listProjects().catch(readFault("project list", {}, [])))) {
      if (this.disposed) break;
      const result = await this.pollProject(project.id, { force: false });
      // A project whose poll failed reports it in the result rather than
      // throwing, so the sweep carries on — and nothing else would say so.
      if (result.error) {
        log.log("warn", "issue poll failed", { projectId: project.id, why: result.error }, { every: 10 * 60_000 });
      }
      out.push(result);
    }
    return out;
  }

  private async globallyEnabled(): Promise<boolean> {
    return (await this.store.getSettings()).issueWatcher?.enabled ?? true;
  }

  private async pollProject(projectId: string, { force }: { force: boolean }): Promise<IssuePollResult> {
    const result: IssuePollResult = { projectId, seen: [], taken: [] };
    if (!this.active) return { ...result, skipped: "inactive" };
    const policy = resolveIssuePolicy(this.opts.configFor(projectId));
    if (!policy.enabled) return { ...result, skipped: "disabled" };

    const now = this.now();
    // This watcher's own state is read strictly, and a fault ends the poll. Each fallback
    // here used to ACT: unreadable settings read as "the master switch is on", an unreadable
    // watch row as "never enrolled", which moved the baseline to now and dropped every issue
    // opened since the last poll, and unreadable claims as "nothing in flight".
    let watch: IssueWatch | null;
    let held: IssueClaim[];
    try {
      if (!(await this.globallyEnabled())) return { ...result, skipped: "disabled" };
      watch = await this.store.getIssueWatch(projectId);
      held = await this.store.listIssueClaims(projectId);
    } catch (err) {
      return { ...result, error: `could not read the watcher's state: ${msg(err)}` };
    }
    if (!watch) {
      // First sight of this project enrolled: mark where "new" starts and take
      // nothing. The backlog is the human's to hand over, one issue at a time.
      await this.store.saveIssueWatch({ projectId, baselineAt: now, lastPolledAt: now });
      return { ...result, skipped: "baseline-set" };
    }
    if (!force && watch.lastPolledAt && now - watch.lastPolledAt < policy.intervalMinutes * 60_000) {
      return { ...result, skipped: "not-due" };
    }

    const save = async (patch: Partial<IssueWatch>) => {
      await this.store.saveIssueWatch({ ...watch, ...patch, projectId, lastPolledAt: now }).catch(log.swallow("issue watch not saved", { projectId }));
    };

    let tracker: BoundIssueTracker | null;
    try {
      tracker = await this.opts.trackerFor(projectId);
    } catch (err) {
      const error = msg(err);
      await save({ lastError: error });
      return { ...result, error };
    }
    if (!tracker) {
      await save({ lastError: "no issue source: set issues.source or point origin at a supported host" });
      return { ...result, skipped: "no-source" };
    }
    const sourceLabel = issueSourceLabel(tracker.source);

    // Reap BEFORE listing: the reap takes our own label off, and a list read
    // first still shows it there, so the issue the reap just freed would be
    // turned away as "being worked elsewhere" by its own stale lock.
    const claims = await this.reapInterrupted(tracker, policy, held, now);

    let open: Issue[];
    try {
      open = await tracker.list({ state: "open", limit: POLL_LIMIT });
    } catch (err) {
      const error = msg(err);
      await save({ lastError: error });
      this.bus.publish({ type: "notice", level: "warn", text: `Issue poll failed for ${sourceLabel}: ${error}` });
      return { ...result, error };
    }
    // `drain` may have stopped waiting for that read: taking an issue now would
    // start a chat on a server that is closing.
    if (this.disposed) return result;
    const claimed = new Map(claims.map((c) => [c.key, c]));
    // Settle BEFORE counting: an issue the last chat closed or parked is a slot
    // this poll can use, not one it should wait a full interval to notice.
    await this.settle(tracker, policy, claims, open, now);
    if (this.disposed) return result;
    // Anything this instance took and is not finished with, whose chat is
    // still around. A chat that vanished without a `chat-deleted` (a crash, a
    // hand-deleted file) drops out of the count here rather than holding a
    // slot forever.
    let inFlight = 0;
    for (const c of claims) {
      if (c.state !== "claimed" && c.state !== "working") continue;
      const gone = c.chatId && this.opts.chatExists && !(await this.opts.chatExists(c.chatId)
        // Unreadable is not gone: releasing here abandons an issue a chat is still working.
        .catch(log.fallback(true, "chat unreadable, issue claim kept", { chatId: c.chatId }, { every: 10 * 60_000 })));
      if (gone) {
        await this.store.updateIssueClaim(c.key, { state: "released", note: "chat gone", updatedAt: now });
        continue;
      }
      inFlight++;
    }

    const candidates: Issue[] = [];
    for (const issue of open) {
      const key = issueKey(tracker.source, issue.number);
      const entry = { number: issue.number, title: issue.title, url: issue.url, taken: false as boolean, reason: "" };
      const prior = claimed.get(key);
      if (prior) entry.reason = `${prior.state} by this instance`;
      else if (Date.parse(issue.createdAt) <= watch.baselineAt) entry.reason = "opened before enrolment";
      else {
        const m = matchIssue(issue, policy);
        if (!m.ok) entry.reason = m.reason;
        else candidates.push(issue);
      }
      result.seen.push(entry.reason ? entry : { ...entry, reason: undefined });
    }
    // Oldest first: the batch is capped, and the issue that has waited longest
    // should not lose its place to one opened a minute ago.
    candidates.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    const room = Math.max(0, policy.maxConcurrent - inFlight);
    const overflow = candidates.splice(room);
    for (const issue of overflow) mark(result.seen, issue.number, `at capacity (${policy.maxConcurrent} in flight)`);
    if (!candidates.length) {
      await save({ lastError: undefined, lastSeen: result.seen });
      return { ...result, skipped: room === 0 && overflow.length ? "at-capacity" : undefined };
    }

    const out = await this.handOff(tracker, policy, projectId, candidates, now, sourceLabel, "new");
    for (const r of out.refused) mark(result.seen, r.number, r.reason);
    for (const n of out.taken) mark(result.seen, n, undefined, true);
    result.taken = out.taken;
    result.chatId = out.chatId;
    result.error = out.error;
    await save({ lastError: result.error, lastSeen: result.seen });
    return result;
  }

  /**
   * The hand-over itself: claim in the store, label on the tracker, spawn ONE
   * chat for whatever survived. Shared by the poll and by {@link take}, so a
   * human handing an issue over by hand gets exactly the lock, the label and
   * the briefing a polled one gets — the only difference is who chose it.
   */
  private async handOff(
    tracker: BoundIssueTracker,
    policy: ResolvedIssuePolicy,
    projectId: string,
    candidates: Issue[],
    now: number,
    sourceLabel: string,
    /** "new" for the poll's own finds; a human's pick is just "issues". */
    adjective: "new" | "",
  ): Promise<Omit<IssueTakeResult, "projectId">> {
    const out: Omit<IssueTakeResult, "projectId"> = { taken: [], refused: [] };
    if (!candidates.length || this.disposed) return out;
    // Claim in the store first: a second poll landing right now gets the rest.
    const taken = await this.store.claimIssues(
      candidates.map((issue) => ({
        key: issueKey(tracker.source, issue.number),
        projectId,
        source: tracker.source,
        number: issue.number,
        title: issue.title,
        url: issue.url,
        state: "claimed",
        mode: policy.mode,
        claimedAt: now,
        updatedAt: now,
      })),
    );
    const takenNumbers = new Set(taken.map((c) => c.number));
    const batch: Issue[] = [];
    for (const issue of candidates) {
      if (!takenNumbers.has(issue.number)) {
        out.refused.push({ number: issue.number, reason: "claimed by a concurrent poll" });
        continue;
      }
      // The label is the lock the OTHER instance sees. Labelling fails → that
      // issue is out of this batch and its claim is dropped, so the next poll
      // (or the other instance) can try again.
      try {
        await tracker.update(issue.number, { addLabels: [policy.claimLabel] });
        batch.push(issue);
      } catch (err) {
        const key = issueKey(tracker.source, issue.number);
        await this.store.updateIssueClaim(key, { state: "failed", note: `label: ${msg(err)}`, updatedAt: now });
        out.refused.push({ number: issue.number, reason: `could not label: ${msg(err)}` });
      }
      if (this.disposed) break;
    }
    // `drain` waits 5 s, and one label write may take longer. No chat may start on
    // a server that is closing, so the claims are left at `claimed` with no chat:
    // what a crash leaves, and what `reapInterrupted` undoes on the next boot.
    if (this.disposed) {
      out.refused.push(...batch.map((i) => ({ number: i.number, reason: "the server is shutting down" })));
      return out;
    }
    if (!batch.length) return out;

    const spawned = await this.opts
      .spawn({ projectId, issues: batch, policy, sourceLabel })
      .catch((err: unknown) => {
        out.error = msg(err);
        return null;
      });
    for (const issue of batch) {
      const key = issueKey(tracker.source, issue.number);
      if (spawned) {
        await this.store.updateIssueClaim(key, { state: "working", chatId: spawned.chatId, updatedAt: now });
        out.taken.push(issue.number);
      } else {
        // Spawn failed: give the issue back. The label comes off so nothing
        // reads it as being worked, and the row records why.
        await this.store.updateIssueClaim(key, {
          state: "failed",
          note: `spawn: ${out.error ?? "unknown"}`,
          updatedAt: now,
        });
        await tracker.update(issue.number, { removeLabels: [policy.claimLabel] }).catch(log.swallow("claim label not removed", { projectId, number: issue.number }));
        out.refused.push({ number: issue.number, reason: `chat could not be started: ${out.error ?? "unknown"}` });
      }
    }
    if (spawned) {
      out.chatId = spawned.chatId;
      const n = batch.length;
      this.bus.publish({
        type: "notice",
        chatId: spawned.chatId,
        level: "info",
        text: `Started a chat for ${n === 1 ? `issue #${batch[0]!.number}` : `${n} ${adjective ? `${adjective} ` : ""}issues`} in ${sourceLabel}`,
      });
    }
    return out;
  }

  /**
   * Every open issue in the tracker, read NOW, with what this instance would
   * do about each — not the last poll's memory of it. The pane lists these so
   * a human can hand one over whatever the poll thinks: a dev instance never
   * polls and an un-enrolled project has no watch row, and both still have a
   * backlog worth pointing a chat at.
   */
  async listOpen(projectId: string): Promise<ListedIssue[]> {
    const tracker = await this.opts.trackerFor(projectId);
    // 409, as the CI page answers a project with no GitHub remote: nothing is broken.
    if (!tracker) throw new HttpError(409, "no issue source: set issues.source or point origin at a supported host");
    const policy = resolveIssuePolicy(this.opts.configFor(projectId));
    const [open, claims, watch] = await Promise.all([
      tracker.list({ state: "open", limit: POLL_LIMIT }),
      this.store.listIssueClaims(projectId).catch(readFault("issue claim list", { projectId }, [])),
      this.store.getIssueWatch(projectId).catch(readFault("issue watch", { projectId })),
    ]);
    const claimed = new Map(claims.map((c) => [c.key, c]));
    const rows = open.map((issue) => {
      const prior = claimed.get(issueKey(tracker.source, issue.number));
      const row: ListedIssue = { issue };
      if (prior) {
        row.claim = { state: prior.state, chatId: prior.chatId, note: prior.note };
        if (prior.state === "claimed" || prior.state === "working") row.reason = `${prior.state} by this instance`;
        // The poll never re-takes a parked issue, so the pane must not say it would.
        else if (prior.state === "parked") row.reason = "parked — its chat is waiting on a person";
      }
      if (row.reason) return row;
      if (!policy.enabled) row.reason = "handling is off";
      else if (!watch) row.reason = "not enrolled yet";
      else if (Date.parse(issue.createdAt) <= watch.baselineAt) row.reason = "opened before enrolment";
      else {
        const m = matchIssue(issue, policy);
        if (!m.ok) row.reason = m.reason;
      }
      return row;
    });
    // The cap, applied the way the poll applies it — oldest candidate first,
    // the rest "at capacity". Without this, two issues that both pass the
    // filters under a cap with one slot free would both read "would take", and
    // the pane's answer to "why didn't it pick that one up" would be wrong for
    // exactly the case the cap exists for. Counted the same way as the poll:
    // claimed or working here. (The poll also drops a claim whose chat has
    // vanished; this read does not touch the store, so such a claim still
    // counts until the next poll reaps it.)
    const inFlight = claims.filter((c) => c.state === "claimed" || c.state === "working").length;
    const room = Math.max(0, policy.maxConcurrent - inFlight);
    const candidates = rows
      .filter((r) => !r.reason)
      .sort((a, b) => Date.parse(a.issue.createdAt) - Date.parse(b.issue.createdAt));
    for (const r of candidates.slice(room)) r.reason = `at capacity (${policy.maxConcurrent} in flight)`;
    return rows;
  }

  /**
   * Hand chosen issues to ONE chat, because a human said so.
   *
   * Skips every gate the poll applies on the human's behalf — enrolment, the
   * baseline, the author/label filters, the cap, even the master switch: each
   * of those exists so the watcher doesn't act on its own, and none of them
   * should stop a person who clicked on a specific issue. What it keeps is the
   * lock: an issue already claimed or working here, or carrying the claim label
   * (another instance's lock), is refused rather than handed out twice. A
   * finished claim (done, released, failed) is replaced, since taking it again
   * is exactly what "start a chat" on a settled issue means.
   */
  async take(projectId: string, numbers: number[]): Promise<IssueTakeResult> {
    const run = this.chain.then(() => this.runTake(projectId, numbers));
    this.chain = run.catch(() => undefined);
    this.inflight = this.chain.then(() => undefined);
    return run;
  }

  private async runTake(projectId: string, numbers: number[]): Promise<IssueTakeResult> {
    const result: IssueTakeResult = { projectId, taken: [], refused: [] };
    const now = this.now();
    const policy = resolveIssuePolicy(this.opts.configFor(projectId));
    let tracker: BoundIssueTracker | null;
    try {
      tracker = await this.opts.trackerFor(projectId);
    } catch (err) {
      return { ...result, error: msg(err) };
    }
    if (!tracker) return { ...result, error: "no issue source: set issues.source or point origin at a supported host" };
    const sourceLabel = issueSourceLabel(tracker.source);
    const claims = new Map(
      (await this.store.listIssueClaims(projectId).catch(readFault("issue claim list", { projectId }, []))).map((c) => [c.key, c]),
    );
    const candidates: Issue[] = [];
    for (const number of [...new Set(numbers)]) {
      const key = issueKey(tracker.source, number);
      const prior = claims.get(key);
      if (prior && (prior.state === "claimed" || prior.state === "working")) {
        result.refused.push({ number, reason: `already ${prior.state} by this instance` });
        continue;
      }
      let issue: Issue | null;
      try {
        issue = await tracker.get(number);
      } catch (err) {
        result.refused.push({ number, reason: msg(err) });
        continue;
      }
      if (!issue) {
        result.refused.push({ number, reason: "not found (or a pull request)" });
        continue;
      }
      if (issue.state !== "open") {
        result.refused.push({ number, reason: "closed" });
        continue;
      }
      if (issue.labels.includes(policy.claimLabel)) {
        result.refused.push({ number, reason: `carries ${policy.claimLabel} — being worked elsewhere` });
        continue;
      }
      if (prior) await this.store.deleteIssueClaim(key).catch(log.swallow("finished claim not cleared", { projectId, number }));
      candidates.push(issue);
    }
    const out = await this.handOff(tracker, policy, projectId, candidates, now, sourceLabel, "");
    result.taken = out.taken;
    result.refused.push(...out.refused);
    result.chatId = out.chatId;
    result.error = out.error;
    return result;
  }

  /**
   * Drop claims a crash or restart left at `claimed` with no chat. The row is
   * DELETED rather than released: released means a human ended it and it must
   * not come back, whereas this one was never handed to anyone — the issue is
   * still new, and the next poll should take it again. The label comes off so
   * that poll (or the other instance) is not turned away by our own lock.
   */
  private async reapInterrupted(
    tracker: BoundIssueTracker,
    policy: ResolvedIssuePolicy,
    claims: IssueClaim[],
    now: number,
  ): Promise<IssueClaim[]> {
    const kept: IssueClaim[] = [];
    for (const c of claims) {
      if (c.state === "claimed" && !c.chatId && now - c.claimedAt > CLAIM_GRACE_MS) {
        await tracker.update(c.number, { removeLabels: [policy.claimLabel] }).catch(log.swallow("claim label not removed", { projectId: c.projectId, number: c.number }));
        await this.store.deleteIssueClaim(c.key).catch(log.swallow("stale claim not deleted", { projectId: c.projectId, number: c.number }));
        continue;
      }
      kept.push(c);
    }
    return kept;
  }

  /**
   * Move working and parked claims on from what the tracker says now.
   *
   * No longer open → done: the PR merged and `Fixes #n` closed it, or the chat
   * closed it, or a human did. Still open but the claim label is gone → parked:
   * the brief tells the chat to take the label off when it stands down, and an
   * issue left open after that is waiting on a person, not on this instance.
   * Counting it as in flight is what held anoxia's two slots for three days.
   * Parked with the label back on → working again: the human answered and the
   * chat resumed, and the brief has it re-label first so the work is locked
   * against a second instance — which makes it in flight again, too.
   *
   * One `get` per claim not in the open list, which is a handful at most.
   */
  private async settle(
    tracker: BoundIssueTracker,
    policy: ResolvedIssuePolicy,
    claims: IssueClaim[],
    open: Issue[],
    now: number,
  ): Promise<void> {
    const openByNumber = new Map(open.map((i) => [i.number, i]));
    const label = policy.claimLabel.toLowerCase();
    for (const c of claims) {
      if (c.state !== "working" && c.state !== "parked") continue;
      let issue = openByNumber.get(c.number) ?? null;
      if (!issue) {
        try {
          issue = await tracker.get(c.number);
        } catch (err) {
          // `get` answers null for an issue that is gone and throws when it could not ask.
          // Taking the second for the first marked live work `done` on one failed request.
          log.log("warn", "issue unreadable, claim left as it is", { projectId: c.projectId, number: c.number, err },
            { every: 10 * 60_000, key: c.key });
          continue;
        }
      }
      if (this.disposed) return;
      let next: IssueClaim["state"] | null = null;
      const labelled = issue?.labels.some((l) => l.toLowerCase() === label) ?? false;
      if (!issue || issue.state !== "open") next = "done";
      else if (c.state === "working" && !labelled) next = "parked";
      else if (c.state === "parked" && labelled) next = "working";
      if (!next) continue;
      c.state = next;
      await this.store.updateIssueClaim(c.key, { state: next, updatedAt: now });
    }
  }

  /** Release every claim a deleted chat held, and take the label back off. */
  async releaseChat(chatId: string): Promise<void> {
    const now = this.now();
    for (const c of await this.store.listIssueClaims()) {
      if (c.chatId !== chatId || (c.state !== "claimed" && c.state !== "working" && c.state !== "parked")) continue;
      await this.store.updateIssueClaim(c.key, { state: "released", note: "chat deleted", updatedAt: now });
      const tracker = await this.opts.trackerFor(c.projectId).catch(log.fallback(null, "no tracker, claim label left on", { projectId: c.projectId, number: c.number }));
      const label = resolveIssuePolicy(this.opts.configFor(c.projectId)).claimLabel;
      await tracker?.update(c.number, { removeLabels: [label] }).catch(log.swallow("claim label not removed", { projectId: c.projectId, number: c.number }));
    }
  }

  /** The pane's view of one project: the watch row plus its claims. */
  async status(projectId: string): Promise<{ watch: IssueWatch | null; claims: IssueClaim[]; active: boolean }> {
    const [watch, claims] = await Promise.all([
      this.store.getIssueWatch(projectId).catch(readFault("issue watch", { projectId })),
      this.store.listIssueClaims(projectId).catch(readFault("issue claim list", { projectId }, [])),
    ]);
    return { watch, claims: claims.slice().reverse(), active: this.active };
  }
}

function mark(seen: IssuePollResult["seen"], number: number, reason: string | undefined, taken = false): void {
  const entry = seen.find((s) => s.number === number);
  if (entry) {
    entry.reason = reason;
    entry.taken = taken;
  }
}

function msg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}
