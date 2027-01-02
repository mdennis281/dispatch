/**
 * The scheduler's rules: who holds a slot, who may take one, who goes next and
 * who a pause holds. Questions only. Nothing here changes a session, the queue
 * or a pause; the broker does that, and asks here first.
 */
import type { PauseState, QueueTier, SchedulerSnapshot } from "@dispatch/shared";
import type { LiveSession, QueueEntry } from "./live-session.js";

/** The PR number in a `owner/repo#N` catalog key. */
function prNumberOfKey(key: string): number | undefined {
  const m = /#(\d+)$/.exec(key);
  return m ? Number(m[1]) : undefined;
}

/**
 * What the rules are answered from. Functions, because the broker REPLACES its
 * queue, cap and pauses rather than editing them, so a value passed in once
 * would go stale at the first change.
 */
export interface SlotState {
  /** Every live session, by chat id. */
  sessions: ReadonlyMap<string, LiveSession>;
  queue: () => readonly QueueEntry[];
  cap: () => number;
  reviewersSkipCap: () => boolean;
  uncappedProjects: () => ReadonlySet<string>;
  pauseState: () => PauseState | undefined;
  projectPauses: () => ReadonlyMap<string, PauseState>;
  chatPauses: () => ReadonlyMap<string, PauseState>;
}

export class SlotRules {
  constructor(private readonly state: SlotState) {}

  private get sessions(): ReadonlyMap<string, LiveSession> {
    return this.state.sessions;
  }
  private get queue(): readonly QueueEntry[] {
    return this.state.queue();
  }
  private get cap(): number {
    return this.state.cap();
  }
  private get reviewersSkipCap(): boolean {
    return this.state.reviewersSkipCap();
  }
  private get pauseState(): PauseState | undefined {
    return this.state.pauseState();
  }
  private get projectPauses(): ReadonlyMap<string, PauseState> {
    return this.state.projectPauses();
  }
  private get chatPauses(): ReadonlyMap<string, PauseState> {
    return this.state.chatPauses();
  }

  /* ------------------------------------------------------------- slots */

  /**
   * Is this session's turn still OPEN — has it been handed work it hasn't
   * finished?
   *
   * Says nothing about whether anything is happening. A chat parked in
   * `watch_pr` for forty minutes is turn-live: its subprocess is up, its context
   * is loaded, and a message sent to it must STEER the open turn rather than
   * start a new one. That is what the three call sites here want, and why this
   * must not be narrowed to "is busy" — see {@link holdsSlot} for that question.
   */
  isTurnLive(s: LiveSession): boolean {
    return s.status === "running" || s.status === "waiting" || s.status === "awaiting-input";
  }

  /**
   * Does this session cost one of the `maxActiveSessions` slots?
   *
   * THE DISTINCTION THIS DRAWS. The cap exists to bound how much is happening at
   * once. Counting every turn-live chat bounded something else — how many chats
   * are mid-task — and those diverge badly, because most of a long turn is spent
   * blocked on someone else. Six chats each waiting on CI held the entire app at
   * its cap while zero tokens were being spent, and six open question cards
   * deadlocked it outright: nothing could start, and the only thing that would
   * free a slot was the human who had walked away.
   *
   * So a slot is held while the chat is doing something — generating, running a
   * tool, running a shell — and released while it is blocked on a human, a peer,
   * a subprocess of GitHub's, or a deliberate sleep. {@link ActivityTracker.occupied}
   * is the arbiter, over the same `activityClass` rollup the runtime chart uses.
   *
   * Gated on `isTurnLive` first so a settled chat can never hold a slot on the
   * strength of a span the tracker failed to close.
   *
   * RELEASING IS ADMISSION-ONLY. A blocked chat's tool call cannot be paused, so
   * when it unblocks it resumes immediately — possibly over the cap, if the slot
   * it gave up was taken meanwhile. That burst is deliberate: the alternative is
   * re-queueing a chat mid-tool-call, which is not a thing that can be done, and
   * it matches the existing rule that lowering the cap never preempts.
   */
  holdsSlot(s: LiveSession): boolean {
    return this.isTurnLive(s) && (s.activity.occupied || s.slotReserved === true);
  }

  /**
   * Is this chat outside the cap altogether? True for a PR reviewer (it has
   * `reviewOf`) while `AppSettings.reviewersSkipCap` is on, and for every chat
   * of a project listed in `AppSettings.uncappedProjects`.
   *
   * THE WHOLE RULE, in three places and no more: it is not counted
   * ({@link activeCount}), it is always admissible ({@link admission}), and it
   * does not wait its turn behind parked chats ({@link SessionBroker.schedule}). Everything
   * else — tiers, loans, reservations — is about sharing slots, and a chat that
   * doesn't use one has nothing to share. `holdsSlot` itself is untouched: it
   * still answers "is this chat busy", which the resume path relies on.
   */
  uncapped(s: LiveSession | undefined): boolean {
    if (!s) return false;
    return (this.reviewersSkipCap && s.reviewOf !== undefined) || this.state.uncappedProjects().has(s.projectId);
  }

  /** Count of sessions holding one of the cap's slots — see {@link holdsSlot}, {@link uncapped}. */
  activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (this.holdsSlot(s) && !this.uncapped(s)) n += 1;
    return n;
  }

  /* --------------------------------------------------------- admission */

  /**
   * May this chat take a slot now?
   *
   * THE SECOND HALF OF PRIORITY INHERITANCE. Tier 1 puts a chat somebody is
   * waiting on at the head of the queue — but the head of the queue still needs
   * a free slot, and on a busy install one never comes: six chats were
   * generating under a cap of six for half an hour while two shippers sat in
   * `watch_pr` and their reviewers sat queued at tier 1. The shippers had each
   * released a slot (PR #258), and cold starts had taken both. The pair that
   * should cost one slot was costing zero, and the reviewer could not run.
   *
   * So a blocked waiter LENDS its slot: a chat that some turn-live, unoccupied
   * chat is waiting on is admitted even at a full cap, as long as that waiter
   * is not already lending to another running dependent. The waiter cannot use
   * the slot — it is parked on exactly this chat — so nothing new is spent, and
   * the overshoot is bounded by the number of chats parked on a dependency.
   * Lent slots are reported in the snapshot (`lent`) so the panel can say
   * "7/6 slots · 1 lent" rather than look like a broken cap.
   *
   * Load is counted NET of lent slots, and ONLY slots actually lent count:
   * a chat is credited as lent when it was admitted past the cap on a loan
   * (`onLentSlot`, stamped at admission), never because it happens to have a
   * blocked waiter. The waiter's own slot already left the count under #258;
   * crediting a dependent that got an ordinary slot would count that pair
   * twice and admit a cold start on the difference. So the effective cap is
   * `cap + dependents that NEEDED a loan`, not `cap + waiters`.
   *
   * Returns how the chat would be admitted — on a free slot, on a loan — or
   * `undefined` when it cannot be. A free slot is taken before a loan is.
   */
  admission(chatId: string): "slot" | "lent" | undefined {
    if (this.uncapped(this.sessions.get(chatId))) return "slot";
    const net = this.activeCount() - this.lentCount();
    if (net + 1 <= this.cap) return "slot";
    return this.freeSponsorOf(chatId) ? "lent" : undefined;
  }

  /**
   * Chats this blocked waiter is parked on, by id or through the PR a reviewer
   * was spawned for — the same two edges {@link isWaitedOn} reads, inverted.
   */
  private dependentsOf(waiter: LiveSession): LiveSession[] {
    const out: LiveSession[] = [];
    for (const d of this.sessions.values()) {
      if (d === waiter) continue;
      const reviewed = d.reviewOf ? prNumberOfKey(d.reviewOf) : undefined;
      if (waiter.waitingOn.chats.has(d.chatId) || (reviewed !== undefined && waiter.waitingOn.prs.has(reviewed))) {
        out.push(d);
      }
    }
    return out;
  }

  /** A waiter is lending when a dependent of its is working ON A LOAN. One each. */
  private isLending(waiter: LiveSession): boolean {
    return this.dependentsOf(waiter).some((d) => d.onLentSlot === true && this.holdsSlot(d));
  }

  /**
   * Blocked, turn-live sessions — the only ones with a slot to lend. Not an
   * uncapped one: it never held a slot, so its loan would be a chat over the cap.
   */
  private blockedWaiters(): LiveSession[] {
    return [...this.sessions.values()].filter((s) => this.isTurnLive(s) && !this.holdsSlot(s) && !this.uncapped(s));
  }

  /**
   * How many working chats are running on a lent slot right now. Counts the
   * CHATS, not their lenders: two chats parked on the same dependent lend it one
   * slot between them, not two.
   */
  lentCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.onLentSlot && this.holdsSlot(s) && !this.uncapped(s)) n += 1;
    return n;
  }

  /** A blocked waiter of `chatId` that is not lending to anyone yet, if there is one. */
  private freeSponsorOf(chatId: string): LiveSession | undefined {
    const target = this.sessions.get(chatId);
    const reviewed = target?.reviewOf ? prNumberOfKey(target.reviewOf) : undefined;
    return this.blockedWaiters().find(
      (w) =>
        w.chatId !== chatId &&
        (w.waitingOn.chats.has(chatId) || (reviewed !== undefined && w.waitingOn.prs.has(reviewed))) &&
        !this.isLending(w),
    );
  }

  /* ------------------------------------------------------------- queue */

  /** The queue as it will be admitted: lowest tier first, oldest first within it. */
  orderedQueue(): QueueEntry[] {
    return [...this.queue]
      .map((e) => ({ e, tier: this.tierOf(e) }))
      .sort((a, b) => a.tier - b.tier || a.e.since - b.e.since)
      .map((x) => x.e);
  }

  /**
   * The admission class of a parked chat. Computed at PICK time, not at
   * enqueue, because the facts it reads move: the shipper that was watching a
   * PR may have been steered away, the parent waiting on a child may have ended
   * its turn.
   *
   *   0  a resume a human answered — see {@link QueueEntry.human}
   *   1  a chat another live, BLOCKED chat is waiting on — admitting it frees
   *      two chats, not one. This is the deadlock PR #258 was written against:
   *      ship chats parked on reviewer chats that sat behind unrelated cold
   *      starts in a FIFO. Releasing blocked chats' slots made room; this is
   *      the actual fix.
   *   2  any other resume — its context is loaded and it is closer to
   *      finishing. Finishing in-flight work before admitting new work is what
   *      keeps the queue from growing.
   *   3  a cold start.
   */
  tierOf(e: Pick<QueueEntry, "chatId" | "kind" | "human">): QueueTier {
    if (e.kind === "resume" && e.human) return 0;
    if (this.isWaitedOn(e.chatId)) return 1;
    return e.kind === "resume" ? 2 : 3;
  }

  /**
   * Is some OTHER chat — turn-live and blocked, so genuinely stuck — parked on
   * this one, either by id (`wait_for_chat`, `chat_ask`) or through the PR this
   * chat was spawned to review (`watch_pr` on the shipper's side, `reviewOf` on
   * the reviewer's)?
   */
  private isWaitedOn(chatId: string): boolean {
    const target = this.sessions.get(chatId);
    const reviewed = target?.reviewOf ? prNumberOfKey(target.reviewOf) : undefined;
    for (const s of this.sessions.values()) {
      if (s.chatId === chatId || !this.isTurnLive(s) || this.holdsSlot(s)) continue;
      if (s.waitingOn.chats.has(chatId)) return true;
      if (reviewed !== undefined && s.waitingOn.prs.has(reviewed)) return true;
    }
    return false;
  }

  /** Would something already parked be admitted before an entry of this shape? */
  outranked(shape: Pick<QueueEntry, "chatId" | "kind" | "human">): boolean {
    const mine = this.tierOf(shape);
    // A paused project's parked entries cannot be admitted, so they outrank
    // nothing — otherwise one paused project's cold starts would queue every
    // other project's sends behind a door that is shut.
    return this.queue.some(
      (e) =>
        e.chatId !== shape.chatId &&
        this.tierOf(e) <= mine &&
        !this.pauseFor(this.sessions.get(e.chatId)),
    );
  }

  isQueuedToStart(chatId: string): boolean {
    return this.queue.some((e) => e.chatId === chatId && e.kind === "start");
  }

  /* ------------------------------------------------------------ pauses */

  /**
   * The pause holding this chat, if any: the global one, else its project's.
   * Every gate asks this rather than reading `pauseState`, so a project pause
   * closes exactly the doors the global one does — for that project only.
   */
  pauseFor(
    session: Pick<LiveSession, "projectId" | "chatId"> | undefined,
  ): PauseState | undefined {
    if (this.pauseState) return this.pauseState;
    if (!session) return undefined;
    return this.projectPauses.get(session.projectId) ?? this.chatPauses.get(session.chatId);
  }

  /**
   * Was this chat cut off by a pause still in force? Checks EVERY scope, not
   * just {@link pauseFor}'s answer: a chat a project pause interrupted is still
   * owed its project brief while a global pause sits on top of it.
   */
  interruptedByPause(session: Pick<LiveSession, "projectId" | "chatId">): boolean {
    return [
      this.pauseState,
      this.projectPauses.get(session.projectId),
      this.chatPauses.get(session.chatId),
    ].some((p) => p?.interrupted.includes(session.chatId) ?? false);
  }

  /**
   * Should a turn that just settled park behind the pause instead of going
   * idle? Yes when our outbox holds work, and yes for a chat the pause itself
   * cut off — that one is owed a resume note and runs first on resume, so it
   * is queued in every sense but having the note yet. Settling it `idle` made
   * every chat the pause stopped read as finished, indistinguishable from the
   * ones that really were.
   *
   * Input the runtime already holds (`runtimePending`) cannot be taken back,
   * so that case still chains — it was handed over before the pause and the
   * provider will start it regardless.
   */
  holdsForPause(session: LiveSession, runtimePending: number): boolean {
    if (!this.pauseFor(session) || runtimePending > 0) return false;
    return session.outbox.length > 0 || this.interruptedByPause(session);
  }

  /* ---------------------------------------------------------- snapshot */

  /** What is running and what is waiting, for the scheduler panel. */
  schedulerSnapshot(): SchedulerSnapshot {
    const running: SchedulerSnapshot["running"] = [];
    for (const s of this.sessions.values()) {
      if (this.isTurnLive(s)) running.push({
          chatId: s.chatId,
          status: s.status,
          occupied: this.holdsSlot(s),
          uncapped: this.uncapped(s),
        });
    }
    return {
      paused: this.pauseState ?? null,
      projectPauses: Object.fromEntries(this.projectPauses),
      chatPauses: Object.fromEntries(this.chatPauses),
      cap: this.cap,
      lent: this.lentCount(),
      running,
      queued: this.orderedQueue()
        .filter((e) => e.kind === "resume" || this.sessions.get(e.chatId)?.status === "queued")
        .map((e) => ({ chatId: e.chatId, kind: e.kind, tier: this.tierOf(e) })),
    };
  }
}
