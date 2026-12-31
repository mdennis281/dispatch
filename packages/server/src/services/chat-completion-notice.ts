/**
 * "THE CHAT YOU SPAWNED FINISHED A RUN" — a notice back to the caller, every run.
 *
 * `spawn_chat` returns the instant the new chat is started, which leaves the
 * caller with two bad options: block on `wait_for_chat` (and spend its own turn
 * doing nothing) or forget the child exists. Both were observed: a parent that
 * waited burned a turn's worth of wall-clock on a child that took twenty
 * minutes, and a parent that didn't never looked again, so work it had
 * explicitly delegated finished with nobody reading it.
 *
 * So the caller gets told. The notice rides {@link ChatMessenger}, i.e. the
 * ordinary peer-message path — same `user` row stamped `origin: "peer"`, same
 * rate limits, same waking of a dormant target — because "a chat sent you
 * something" is exactly what this is, and a second transport would be a second
 * thing to keep honest.
 *
 * EVERY RUN, NOT JUST THE FIRST. It used to be one-shot per spawn, so a parent
 * that handed its child a second piece of work with `chat_send` heard nothing
 * when THAT finished — the same silence, one round later. Now any run the child
 * finishes notifies, including one the human started by typing in the child
 * directly; sorting out which of those matter is {@link NoticeGate}'s job, not
 * a rule baked in here.
 *
 * DURABLE because of that. The target is `Chat.notifyChatId`, read back (and
 * cached) the first time the child publishes a status in this process, so a
 * restart between two runs does not quietly end the arrangement.
 *
 * The firing rule — seen working, then at rest, then STILL at rest after the
 * settle window with nothing queued — is {@link ChatSettleWatcher}'s, shared
 * with webhooks and the event feed so the three cannot drift.
 */
import type { ChatStatus } from "@dispatch/shared";
import { isChatWorking } from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import { AT_REST, ChatSettleWatcher } from "./chat-settle.js";
import { admitNotice, type NoticeGate } from "./queued-notice.js";
import type { RunOutcome } from "./run-outcome.js";
import { isoTime } from "./limit-recovery.js";
import { logger } from "../log.js";

const log = logger("chat-notices");


export { AT_REST, NOTICE_QUIESCE_TRIES, NOTICE_SETTLE_MS } from "./chat-settle.js";

/** Registering a child at spawn time — see {@link ChatCompletionNotices.arm}. */
export interface ChatCompletionNotice {
  /** The spawned chat whose runs are reported. */
  chatId: string;
  /** The chat that called `spawn_chat` and gets the messages. */
  parentChatId: string;
  /**
   * Fallback title for the notice text, used only when {@link
   * ChatCompletionNoticeOpts.getTitle} has nothing. The live title is preferred
   * because at arm time the child is usually still called whatever `createChat`
   * named it — the auto-titler renames it a turn later.
   */
  title?: string;
}

export interface ChatCompletionNoticeOpts {
  bus: EventBus;
  /**
   * Deliver the notice. Wired to `ChatMessenger.send`; narrowed to what this
   * needs so the test doesn't have to build a messenger.
   */
  send(input: { from: string; to: string; message: string }): Promise<unknown>;
  /**
   * The chat a given chat reports its runs to — `Chat.notifyChatId` — or
   * undefined for the (vast majority of) chats nobody asked about. Read once
   * per chat per process and cached, negative answers included.
   */
  getTarget(chatId: string): Promise<string | undefined>;
  /** The child's CURRENT title, read when the notice fires. Optional. */
  getTitle?(chatId: string): Promise<string | undefined>;
  /**
   * How the run ended and whether anything will restart it. The status alone calls
   * a chat that stopped on a usage limit `idle` once failover has touched it, so
   * without this the notice says "finished" about work that stopped half way.
   */
  getOutcome(chatId: string, status: ChatStatus): Promise<RunOutcome>;
  /** Live broker status, re-read after the settle window. See ChatSettleWatcher. */
  getStatus?(chatId: string): ChatStatus | undefined;
  /**
   * A turn about to open under an at-rest status — a queued message mid-flush,
   * a parked peer message. Wired to `broker.hasPendingWork` +
   * `ChatMessenger.hasPending`.
   */
  hasPendingWork?(chatId: string): boolean;
  /**
   * Whether `waiter` is blocked RIGHT NOW in a call parked on `chatId`
   * (`broker.isWaitingOn`). Covers `wait_for_chat`, whose wait returns on the
   * child's at-rest edge; `chat_ask` returns on a reply instead, mid-turn, and
   * is covered by {@link ChatCompletionNotices.noteAnswered}.
   */
  isWaitingOn?(waiter: string, chatId: string): boolean;
  /** The triage seam every app-authored notice passes through. */
  gate?: NoticeGate;
  deps?: {
    setTimer?(fn: () => void, ms: number): unknown;
    clearTimer?(handle: unknown): void;
    settleMs?: number;
  };
}

export class ChatCompletionNotices {
  private readonly sendFn: ChatCompletionNoticeOpts["send"];
  private readonly getTarget: ChatCompletionNoticeOpts["getTarget"];
  private readonly getTitle?: ChatCompletionNoticeOpts["getTitle"];
  private readonly getOutcome: ChatCompletionNoticeOpts["getOutcome"];
  private readonly isWaitingOn?: ChatCompletionNoticeOpts["isWaitingOn"];
  private readonly gate?: NoticeGate;
  private readonly watcher: ChatSettleWatcher;

  /** chatId → who it reports to; `null` = nobody (cached negative). */
  private readonly targets = new Map<string, string | null>();
  private readonly lookups = new Set<string>();
  /** Fallback titles from {@link arm}. */
  private readonly titles = new Map<string, string>();
  /** Chats whose parent was parked on them when this run came to rest. */
  private readonly waitedAtRest = new Set<string>();
  /** Chats that answered their parent's `chat_ask` during the current run. */
  private readonly answered = new Set<string>();
  /** Chats last seen at rest — so the next working edge marks a NEW run. */
  private readonly resting = new Set<string>();
  private readonly offStatus: () => void;
  private disposed = false;

  constructor(opts: ChatCompletionNoticeOpts) {
    this.sendFn = opts.send;
    this.getTarget = opts.getTarget;
    this.getTitle = opts.getTitle;
    this.getOutcome = opts.getOutcome;
    this.isWaitingOn = opts.isWaitingOn;
    this.gate = opts.gate;
    this.watcher = new ChatSettleWatcher({
      onSettled: (chatId, status) => this.onSettled(chatId, status),
      getStatus: opts.getStatus,
      hasPendingWork: opts.hasPendingWork,
      setTimer: opts.deps?.setTimer,
      clearTimer: opts.deps?.clearTimer,
      settleMs: opts.deps?.settleMs,
    });
    // PERMANENT, unlike the old lazily-armed subscription: a child spawned
    // before this process started has nothing to arm it, so the only way to
    // find it is to notice it publishing. The per-event cost for a chat nobody
    // asked about is one Map hit — the negative answer is cached.
    this.offStatus = opts.bus.on("chat-status", (e) => this.onStatus(e.chatId, e.status));
  }

  /**
   * Register a freshly spawned child. CALL THIS BEFORE ITS BRIEF IS SENT: the
   * first run is reported only if its working edge is seen, and a short turn
   * would otherwise finish before a store lookup came back.
   *
   * The persisted `Chat.notifyChatId` is what keeps the arrangement after this
   * process; this is the same fact, primed so the first run cannot race it.
   */
  arm(notice: ChatCompletionNotice): void {
    if (this.disposed || notice.chatId === notice.parentChatId) return;
    this.targets.set(notice.chatId, notice.parentChatId);
    if (notice.title) this.titles.set(notice.chatId, notice.title);
  }

  /**
   * Stop reporting `chatId` for the rest of this process. For the spawn whose
   * brief never landed; the caller clears the persisted field too.
   */
  disarm(chatId: string): void {
    this.targets.set(chatId, null);
    this.titles.delete(chatId);
    this.waitedAtRest.delete(chatId);
    this.answered.delete(chatId);
    this.resting.delete(chatId);
    this.watcher.drop(chatId);
  }

  /**
   * `answerer` replied to a `chat_ask` from `asker`. If that asker is who it
   * reports to, the parent already has what this run was for, and the notice
   * at its end would be a second turn about news it acted on.
   */
  noteAnswered(answerer: string, asker: string): void {
    if (this.targets.get(answerer) === asker) this.answered.add(answerer);
  }

  /** Whether `chatId` is known to report to somebody (for tests and callers). */
  pending(chatId: string): boolean {
    return typeof this.targets.get(chatId) === "string";
  }

  dispose(): void {
    this.disposed = true;
    this.offStatus();
    this.watcher.dispose();
    this.targets.clear();
    this.waitedAtRest.clear();
    this.answered.clear();
    this.resting.clear();
  }

  private onStatus(chatId: string, status: ChatStatus): void {
    if (this.disposed) return;
    const target = this.targets.get(chatId);
    if (target === null) return;
    // Unknown yet: look it up, and feed the watcher meanwhile so this run's
    // working edge is not lost to the lookup's latency. A chat that turns out
    // to report to nobody is dropped from the watcher when the answer lands.
    if (target === undefined) this.lookup(chatId);
    if (isChatWorking(status)) {
      // A new run: whatever the parent was handed belonged to the last one.
      // Only on the rest→working edge — an answer is itself given mid-turn,
      // between working statuses, and clearing on each of them would erase it
      // at once.
      if (this.resting.delete(chatId)) {
        this.waitedAtRest.delete(chatId);
        this.answered.delete(chatId);
      }
    } else if (AT_REST.has(status)) {
      this.resting.add(chatId);
      // Asked on the RAW edge, while the waiter is still registered — a
      // returning wait deregisters a microtask later, so by the settle check
      // it is gone either way and this is the only moment it can be seen.
      if (target && this.isWaitingOn?.(target, chatId)) this.waitedAtRest.add(chatId);
    }
    this.watcher.onStatus(chatId, status);
  }

  private lookup(chatId: string): void {
    if (this.lookups.has(chatId)) return;
    this.lookups.add(chatId);
    void this.getTarget(chatId)
      .then((t) => {
        // `arm` may have answered while this was in flight; it wins.
        if (this.targets.has(chatId)) return;
        const resolved = t && t !== chatId ? t : null;
        this.targets.set(chatId, resolved);
        if (resolved === null) this.watcher.drop(chatId);
      })
      // Not cached: a store hiccup must not end a child's reporting for the
      // life of the process. The next status event asks again.
      .catch(log.swallow("chat's parent unreadable, asking again", { chatId }, { every: 10 * 60_000 }))
      .finally(() => this.lookups.delete(chatId));
  }

  private onSettled(chatId: string, status: ChatStatus): void {
    const to = this.targets.get(chatId);
    if (typeof to !== "string") return;
    // The parent already has this run's outcome: its wait_for_chat was parked
    // when the run ended AND has since returned with it, or the child answered
    // its chat_ask during the run. A notice too says it twice, the second time
    // after the parent moved on. A waiter STILL parked got nothing —
    // wait_for_chat does not return on `failed` — and for it this notice is the
    // only signal, so it goes out.
    const waited = this.waitedAtRest.delete(chatId);
    const answered = this.answered.delete(chatId);
    void this.fire(chatId, to, status, answered || (waited && !this.isWaitingOn?.(to, chatId)));
  }

  /** `told`: the parent already has this run's outcome, as far as a status can carry it. */
  private async fire(chatId: string, to: string, status: ChatStatus, told: boolean): Promise<void> {
    try {
      const outcome = await this.getOutcome(chatId, status);
      // What a wait does not carry: it answers `idle` for a chat that stopped on a
      // limit or continues by itself later, and the parent takes that for finished.
      if (told && outcome.ended !== "limit" && outcome.resumesAt === undefined) return;
      const title = (await this.getTitle?.(chatId).catch(() => undefined)) ?? this.titles.get(chatId);
      const message = completionNotice({ chatId, title }, outcome);
      if (!(await admitNotice(this.gate, { kind: "child-run-ended", chatId: to, fromChatId: chatId, status, text: message }))) {
        return;
      }
      await this.sendFn({ from: chatId, to, message });
    } catch (err) {
      // Best-effort by design. A notice that cannot be delivered — the parent
      // was deleted, the rate limit refused it — must not become an unhandled
      // rejection. The log is the only place left to say that a parent which
      // ended its turn to wait for this will not be woken by it.
      log.warn("completion notice not delivered", { chatId, parentChatId: to, err });
    }
  }
}

/**
 * The notice text.
 *
 * Exported for the test, and because the wording is the feature: it has to say
 * what happened, what to do next, and why it is arriving — a parent told only
 * "chat X is done" either ignores it or guesses at a follow-up.
 */
export function completionNotice(
  notice: Pick<ChatCompletionNotice, "chatId" | "title">,
  outcome: RunOutcome,
): string {
  const name = notice.title ? `"${notice.title}"` : "the chat";
  const read = `Read what it actually did with chat_read({ chatId: "${notice.chatId}" }) before acting on this`;
  return (
    `${name} — a chat you spawned — ${endedHow(outcome)}. Nothing is running in it now.\n` +
    (outcome.resumesAt !== undefined
      ? `It continues BY ITSELF at ${isoTime(outcome.resumesAt)}, so its work is paused, not finished. ` +
        `${read}. Send it a message with chat_send only if you want it to go on sooner.\n`
      : outcome.ended === "ok"
        ? `${read}; send it more work with chat_send, or carry on with your own.\n`
        : `Nothing is scheduled to restart it. ${read}; if the work is unfinished, chat_send it a message to carry on.\n`) +
    "(You hear about every run it finishes because you spawned it with notifyWhenComplete.)"
  );
}

function endedHow(outcome: RunOutcome): string {
  if (outcome.ended === "ok") return "finished a run and is now idle";
  if (outcome.ended === "error") return "stopped on an error and may not have finished the work";
  // The provider's own sentence, which names the reset in its own words. One line
  // and bounded, because it is quoted into another chat's transcript.
  const said = outcome.reason?.replace(/\s+/g, " ").trim().slice(0, 200);
  return `stopped on a USAGE LIMIT before finishing the work${said ? ` ("${said}")` : ""}`;
}
