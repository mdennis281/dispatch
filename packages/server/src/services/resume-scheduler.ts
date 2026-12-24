/**
 * AUTO-RESUME AFTER A USAGE LIMIT.
 *
 * When a subscription window runs out, the SDK ends the turn with
 * "You've hit your session limit · resets 4:50pm (America/Chicago)" and the chat
 * simply stops — mid-task, with no retry and nothing to click. This service
 * turns that dead end into a scheduled continuation: it parses the reset time,
 * persists a {@link ResumePlan} on the chat, and re-sends a continuation prompt
 * the moment the window reopens.
 *
 * The plan lives on the chat record, not in memory, so a server restart re-arms
 * it (see {@link ResumeScheduler.restore}) instead of silently stranding the
 * chat. The user can cancel at any point, which keeps the plan around marked
 * `cancelledAt` so the transcript can still say what happened.
 *
 * Sending goes through an injected `send` so this service never has to know how
 * a session is (re)built — that stays with `ensureSession` in chat-creation.ts.
 *
 * NO CONTINUATION MAY FAIL INTO SILENCE. On 2026-12-24 a weekly limit moved three
 * chats to a fallback account that turned out to be logged out. The continue was
 * refused, and because a move had been made, nothing was armed: each sat idle with
 * its PRs open and would have stayed idle after the limit reset. So every way a
 * continue can fail now ends in one of three places, and each writes a log line:
 *
 *   - the ACCOUNT refused it → the next account in the chain;
 *   - no account is left → back on the original account, resume armed for its reset;
 *   - anything else (a locked record, a missing project) → the same account again,
 *     a bounded number of times ({@link RETRY_DELAYS_MS}), then a notice that says
 *     it has given up.
 */
import {
  accountLabel,
  parseSessionLimit,
  type Chat,
  type MessagePart,
  type ResumePlan,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import type { HarnessLimitHit } from "../harness/types.js";
import type { FailoverResult, FailoverService } from "./failover.js";
import { RETRY_DELAYS_MS, UNKNOWN_RESET_MS, accountRefused, isSignInFailure, isoTime, resumeStillDue } from "./limit-recovery.js";
import { drainWithin } from "./sweep-timer.js";
import { logger } from "../log.js";

const log = logger("resume");

/** How soon a resume whose chat could not be read tries again. */
export const RESUME_READ_RETRY_MS = 60_000;

/** `setTimeout` silently fires immediately past this; re-arm in hops instead. */
const MAX_TIMER_MS = 2_147_483_000;

/** What we say to pick the work back up. */
export const RESUME_PROMPT =
  "The usage limit has lifted. Continue where you left off — pick up the task " +
  "you were working on when the session was interrupted.";

/**
 * What we say after moving the chat to another login instead of waiting.
 *
 * Deliberately does NOT name the account. The model has no business adapting to
 * which subscription is paying — and across providers it has just been handed a
 * transcript, so "carry on from where the transcript leaves off" is the only
 * instruction that is true on both paths.
 */
export const FAILOVER_PROMPT =
  "The previous account hit its usage limit, so this chat has been moved to a " +
  "fallback account. Continue where you left off — pick up the task you were " +
  "working on when the session was interrupted.";

/** The usage limit a chat stopped on. */
interface LimitHit {
  /** The limit sentence, or the runtime's own reason. */
  text: string;
  resetsAt: number | undefined;
}

/** A chat on a fallback account, and why it is there. */
interface Moved {
  move: FailoverResult;
  limit: LimitHit;
}

/** What became of one continuation, once every account that might take it was asked. */
type Continued =
  | "sent"
  /** Every account in the chain refused; the chat is back on its original one. */
  | "refused"
  /** It failed for a reason that has nothing to do with the account. */
  | "broken";

export interface ResumeSchedulerDeps {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  genId?: () => string;
}

export interface ResumeSchedulerOpts {
  store: Store;
  bus: EventBus;
  /**
   * Deliver the continuation prompt. Must ensure a live session first — the
   * subprocess is long gone by the time a limit lifts.
   *
   * `parts` is the authorship breakdown for the transcript row: this prompt is
   * DISPATCH talking, and must not be rendered as something the human typed.
   */
  send: (chatId: string, text: string, parts?: MessagePart[]) => Promise<void>;
  /**
   * Try another subscription instead of waiting out the window.
   *
   * Optional, and absent behaves exactly as this service did before failover
   * existed. It is consulted FIRST: parking a chat for four hours when a second
   * login is sitting idle is the worse answer, and it is the one we used to
   * always give. `onLimit` resolving null means there was nowhere to go, and the
   * window timer is armed as usual.
   */
  failover?: Pick<FailoverService, "onLimit" | "onContinueFailed" | "currentAccount">;
  deps?: ResumeSchedulerDeps;
}

export class ResumeScheduler {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly send: (
    chatId: string,
    text: string,
    parts?: MessagePart[],
  ) => Promise<void>;
  private readonly failover?: ResumeSchedulerOpts["failover"];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly genId: () => string;
  private readonly timers = new Map<string, unknown>();
  /** In-flight fires and recoveries, so shutdown (and tests) can wait one out. */
  private readonly inflight = new Set<Promise<unknown>>();
  /**
   * Chats being continued right now. `deciding` until the continuation is handed
   * over, `handing-over` from then until it is accepted or refused.
   */
  private readonly recovering = new Map<string, { phase: "deciding" | "handing-over"; done: Promise<unknown> }>();
  /**
   * Chats failover has moved that have not finished a turn since, with the limit
   * that moved them: what a continuation that fails on the new account needs in
   * order to go back or move on. A turn that ends well clears it (see the constructor).
   * In memory only, because losing it costs what an ordinary failed turn costs.
   */
  private readonly movedBy = new Map<string, Moved>();
  private readonly offRows: () => void;
  private disposed = false;

  constructor(opts: ResumeSchedulerOpts) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.send = opts.send;
    this.failover = opts.failover;
    this.now = opts.deps?.now ?? (() => Date.now());
    this.setTimer =
      opts.deps?.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        // A pending resume must never hold the process open on its own.
        (t as unknown as { unref?: () => void }).unref?.();
        return t;
      });
    this.clearTimer =
      opts.deps?.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.genId = opts.deps?.genId ?? (() => Math.random().toString(36).slice(2, 11));
    // A turn that ended well is the only proof that the fallback account works, and
    // the broker reports only the ones that did not. Without this the entry stayed for
    // good: a login that died days later would have sent the chat back to its first
    // account and told it to continue work it had long finished.
    this.offRows = this.bus.on("chat-message", ({ chatId, message }) => {
      if (message.kind === "result" && !message.isError) this.movedBy.delete(chatId);
    });
  }

  /**
   * Is this chat at rest only because it is between accounts? Choosing one means a
   * login probe and a usage read, several seconds during which the chat looks
   * finished to anything watching its status.
   */
  isRecovering(chatId: string): boolean {
    return this.recovering.has(chatId);
  }

  /** Is a live (un-cancelled, un-fired) plan armed for this chat? */
  isArmed(chatId: string): boolean {
    return this.timers.has(chatId);
  }

  /**
   * A turn ended with an error — act on it if it was a usage limit.
   *
   * Two outcomes, in order of preference. If a fallback account can take the
   * work, the chat MOVES and continues within seconds; nothing is armed, and
   * this returns null because there is no plan to wait out. Otherwise the
   * original behaviour: persist a plan and continue when the window reopens.
   *
   * `hit` is the runtime's own normalized limit, when it gave one. Codex reports
   * an exact reset timestamp and a reason that the Claude-shaped regex in
   * `parseSessionLimit` cannot read, so preferring it is what makes a Codex
   * limit actionable at all rather than silently falling through as an ordinary
   * error.
   */
  async onTurnError(
    chatId: string,
    reason: string | undefined,
    hit?: HarnessLimitHit,
  ): Promise<ResumePlan | null> {
    if (this.disposed) return null;
    // One limit can end a turn twice, milliseconds apart (see failover.ts). While
    // the first report is still choosing an account the second is that echo: the
    // chat has not run anywhere else yet, so there is no newer limit to hear about.
    // Without this both picked, both moved the chat and both sent a continuation.
    if (this.recovering.get(chatId)?.phase === "deciding") {
      log.debug("turn error during a recovery ignored", { chatId });
      return null;
    }
    const parsed = parseSessionLimit(reason, this.now());
    const text = reason ?? hit?.reason;
    // A limit at all: either the runtime said so outright, or the sentence parsed.
    if (text && (parsed || hit)) {
      const limit: LimitHit = { text, resetsAt: hit?.resetsAt ?? parsed?.resetsAt };
      return this.recover(chatId, () => this.onLimit(chatId, limit));
    }
    if (!this.movedBy.has(chatId) || !isSignInFailure(reason)) return null;
    return this.recover(chatId, () => this.onSignInLost(chatId, reason ?? ""));
  }

  /** The chat ran out: another account if one will have it, else wait for the reset. */
  private async onLimit(chatId: string, limit: LimitHit): Promise<ResumePlan | null> {
    // Already on a fallback when it ran out, so it is this chat's continuation that
    // has failed, and "no reset time" is no longer a reason to arm nothing.
    const wasMoved = this.movedBy.delete(chatId);
    const move = await this.failover
      ?.onLimit(chatId, limit.text, limit.resetsAt)
      .catch(log.fallback(null, "account failover failed", { chatId }));
    // Nowhere to fall back to. Wait the window out — which needs a reset time,
    // so a first limit whose reset we could not read stays an ordinary error.
    if (!move) return this.park(chatId, limit, limit.resetsAt ?? (wasMoved ? this.now() + UNKNOWN_RESET_MS : undefined));
    return this.continueAfterMove(chatId, move, limit);
  }

  /**
   * The fallback account took the chat, and then its first turn there (or a later
   * one) could not sign in. Same recovery as a refused continue, which is what it
   * is: the login probe had said yes. See `isSignInFailure`.
   */
  private async onSignInLost(chatId: string, reason: string): Promise<ResumePlan | null> {
    const moved = await this.stillMoved(chatId);
    this.movedBy.delete(chatId);
    if (!moved) return null;
    const { move, limit } = moved;
    log.warn("fallback account could not sign in", { chatId, account: move.to.id });
    const next = await this.nextAccount(chatId, new Error(reason), move);
    return next ? this.continueAfterMove(chatId, next, limit) : this.parkOnOriginal(chatId, limit);
  }

  /**
   * The move this chat is still living with, if any. Somebody may have moved it by
   * hand since: their choice stands, and its failure is an ordinary one that they
   * are already looking at.
   */
  private async stillMoved(chatId: string): Promise<Moved | undefined> {
    const moved = this.movedBy.get(chatId);
    if (!moved || (await this.failover?.currentAccount(chatId))?.id !== moved.move.to.id) return undefined;
    return moved;
  }

  private async continueAfterMove(
    chatId: string,
    move: FailoverResult,
    limit: LimitHit,
  ): Promise<ResumePlan | null> {
    // `setSubscription` has already re-registered the session on the new account,
    // so this send lands there.
    const outcome = await this.carryOn(chatId, FAILOVER_PROMPT, { move, limit });
    if (outcome === "sent") return null;
    if (outcome === "refused") return this.parkOnOriginal(chatId, limit);
    return this.retryLater(chatId, { reason: limit.text, prompt: FAILOVER_PROMPT });
  }

  /**
   * Deliver a continuation, asking the next account each time one refuses it.
   *
   * A `brief`, not bare text: nobody typed this. Rendered flat it landed in the
   * human's own speech bubble, so a chat that resumed itself read as though they
   * had come back and asked it to carry on. A lone brief composes to its own text,
   * so the model gets exactly the prompt it did before.
   */
  private async carryOn(
    chatId: string,
    prompt: string,
    ctx: { move?: FailoverResult; limit: LimitHit; label?: string },
  ): Promise<Continued> {
    let move = ctx.move;
    let text = prompt;
    for (;;) {
      // Shutting down: the broker is about to go. `broken` persists a retry, which
      // the next boot arms.
      if (this.disposed) return "broken";
      const label = move ? `Usage limit — continuing on ${move.to.name}` : (ctx.label ?? "Usage limit lifted — continuing");
      const account = move?.to.id ?? (await this.failover?.currentAccount(chatId))?.id;
      this.setPhase(chatId, "handing-over");
      // Before the send, not after: the turn it opens can die before `send` returns.
      if (move) this.movedBy.set(chatId, { move, limit: ctx.limit });
      try {
        await this.send(chatId, text, [{ kind: "brief", label, text }]);
        log.info("chat continued", { chatId, account });
        return "sent";
      } catch (err) {
        this.setPhase(chatId, "deciding");
        log.warn("chat could not be continued", { chatId, account, err });
        await this.notice(
          chatId,
          `Could not continue ${move ? `on ${move.to.name}` : "automatically"}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        // Kept in `movedBy`: the retry goes to the same account, and still has to be
        // able to leave it.
        if (!accountRefused(err)) return "broken";
        this.movedBy.delete(chatId);
        const next = await this.nextAccount(chatId, err, move);
        if (!next) return "refused";
        move = next;
        text = FAILOVER_PROMPT;
      }
    }
  }

  private async nextAccount(
    chatId: string,
    err: unknown,
    move: FailoverResult | undefined,
  ): Promise<FailoverResult | null> {
    return (
      (await this.failover
        ?.onContinueFailed(chatId, err, move)
        .catch(log.fallback(null, "account failover failed", { chatId }))) ?? null
    );
  }

  /**
   * Every fallback refused and the chat is back where it started. Unlike a limit
   * that was never acted on, this one ALWAYS gets a resume: with no reset time to
   * go by, look again after the hour the ledger assumes.
   */
  private async parkOnOriginal(chatId: string, limit: LimitHit): Promise<ResumePlan | null> {
    const plan = await this.park(chatId, limit, limit.resetsAt ?? this.now() + UNKNOWN_RESET_MS);
    if (!plan) return null;
    const account = await this.failover?.currentAccount(chatId);
    await this.notice(
      chatId,
      `No other account could take this chat. It stays on ${account ? accountLabel(account) : "its account"} and continues by itself when the limit lifts.`,
    );
    return plan;
  }

  /** Persist and arm a resume for `at`, or record that there is no time to arm one for. */
  private async park(chatId: string, limit: LimitHit, at: number | undefined): Promise<ResumePlan | null> {
    if (at === undefined) {
      log.warn("usage limit named no reset time, no resume armed", { chatId });
      return null;
    }
    return this.schedule(chatId, { at, reason: limit.text, prompt: RESUME_PROMPT });
  }

  /** Try the same continuation again on the same account, or say that we have stopped trying. */
  private async retryLater(
    chatId: string,
    plan: Pick<ResumePlan, "reason" | "prompt" | "attempts">,
  ): Promise<ResumePlan | null> {
    const attempts = plan.attempts ?? 0;
    const delay = RETRY_DELAYS_MS[attempts];
    if (delay === undefined) {
      log.error("gave up continuing the chat", { chatId, attempts });
      await this.notice(
        chatId,
        `Gave up continuing automatically after ${attempts} more tries. Send a message to pick the work back up.`,
        "error",
      );
      return null;
    }
    return this.schedule(chatId, {
      at: this.now() + delay,
      reason: plan.reason,
      prompt: plan.prompt,
      attempts: attempts + 1,
    });
  }

  private async schedule(chatId: string, plan: ResumePlan): Promise<ResumePlan | null> {
    let chat: Chat | null;
    try {
      chat = await this.patch(chatId, plan);
    } catch (err) {
      // The locked record that broke the continuation is often still locked here, and
      // this plan is the only thing that will bring the chat back. Hold it in memory
      // and save it when the record can be written.
      this.putBack(chatId, err, () => this.schedule(chatId, plan));
      return plan;
    }
    if (!chat) return null;
    this.arm(chatId, plan);
    log.info("resume armed", {
      chatId,
      account: (await this.failover?.currentAccount(chatId))?.id,
      resumeAt: isoTime(plan.at),
      ...(plan.attempts ? { attempt: plan.attempts } : {}),
    });
    return plan;
  }

  /**
   * Run one recovery: marked from the first tick, waited for by {@link drain}, and
   * queued behind one already running for the chat. The turn a continuation opens
   * can die (on the new account's own limit, say) before the send that opened it
   * has returned, and two recoveries at once would each move the chat.
   */
  private recover<T>(chatId: string, run: () => Promise<T>): Promise<T> {
    const prior = this.recovering.get(chatId)?.done;
    const p = prior ? prior.then(run) : run();
    const entry = { phase: "deciding" as const, done: p.then(() => undefined, () => undefined) };
    this.recovering.set(chatId, entry);
    this.inflight.add(p);
    return p.finally(() => {
      this.inflight.delete(p);
      if (this.recovering.get(chatId) === entry) this.recovering.delete(chatId);
    });
  }

  private setPhase(chatId: string, phase: "deciding" | "handing-over"): void {
    const entry = this.recovering.get(chatId);
    if (entry) entry.phase = phase;
  }

  /** Cancel a pending resume. Idempotent; returns the chat when one changed. */
  async cancel(chatId: string): Promise<Chat | null> {
    this.disarm(chatId);
    const chat = await this.store.getChat(chatId);
    const plan = chat?.resume;
    // Nothing to cancel: no plan, or one that already fired / was cancelled.
    if (!chat || !plan || plan.cancelledAt || plan.firedAt) return null;
    return this.patch(chatId, { ...plan, cancelledAt: this.now() });
  }

  /** Re-arm every persisted plan at boot (a restart must not strand a chat). */
  async restore(): Promise<void> {
    // `listReadableChats`: `listChats` rejects over a single corrupt record, and catching
    // that here left EVERY chat's resume unarmed until the next restart, in silence.
    const chats = await this.store
      .listReadableChats()
      .catch(log.fallback([] as Chat[], "no chats could be listed, resumes not re-armed"));
    for (const chat of chats) {
      const plan = chat.resume;
      if (!plan || plan.cancelledAt || plan.firedAt) continue;
      this.arm(chat.id, plan);
    }
  }

  /**
   * Wait for any resume already in flight. A fire spans several awaits (store
   * read, patch, send), so both shutdown and tests need a way to let one land
   * rather than yanking the store out from under it.
   *
   * Bounded, because a recovery can be waiting on a login probe that has fifteen
   * seconds before its own deadline, and shutdown has twenty for everything.
   */
  async drain(): Promise<void> {
    const settle = async (): Promise<void> => {
      while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
    };
    await drainWithin(settle(), "resume");
  }

  dispose(): void {
    this.disposed = true;
    this.offRows();
    for (const handle of this.timers.values()) this.clearTimer(handle);
    this.timers.clear();
  }

  /* --------------------------------------------------------------- internals */

  private async patch(chatId: string, resume: ResumePlan): Promise<Chat | null> {
    const chat = await this.store.getChat(chatId);
    if (!chat) return null;
    const saved = await this.store.saveChat({ ...chat, resume, updatedAt: this.now() });
    this.bus.publish({ type: "chat-update", chat: saved });
    return saved;
  }

  /** The chat's record could not be read or written: do `run` in a minute instead. */
  private putBack(chatId: string, err: unknown, run: () => Promise<unknown>): void {
    log.log("warn", "chat unreadable, resume put back", { chatId, err }, { every: 60 * 60_000 });
    this.arm(chatId, { at: this.now() + RESUME_READ_RETRY_MS }, run);
  }

  private arm(
    chatId: string,
    plan: Pick<ResumePlan, "at">,
    run: () => Promise<unknown> = () => this.fire(chatId),
  ): void {
    this.disarm(chatId);
    if (this.disposed) return;
    // A reset that is already in the past fires on the next tick rather than
    // never — that's the "server was down when the window reopened" case.
    const delay = Math.max(0, plan.at - this.now());
    const handle = this.setTimer(() => {
      // `.catch` BEFORE `.finally`: `fire` → `patch` does unguarded store reads,
      // writes and a bus publish, and this runs from a timer callback with no
      // caller. `drain()` only attaches a handler on dispose, so until then a
      // rejection here was an unhandled one — i.e. fatal to the process.
      void this.recover(chatId, run).catch(log.swallow("resume failed", { chatId }));
    }, Math.min(delay, MAX_TIMER_MS));
    this.timers.set(chatId, handle);
  }

  private disarm(chatId: string): void {
    const handle = this.timers.get(chatId);
    if (handle !== undefined) this.clearTimer(handle);
    this.timers.delete(chatId);
  }

  private async fire(chatId: string): Promise<void> {
    this.timers.delete(chatId);
    if (this.disposed) return;
    // Re-read rather than trust the closure: the user may have cancelled, or
    // sent their own message, while the timer was pending.
    let chat: Chat | null;
    try {
      chat = await this.store.getChat(chatId);
    } catch (err) {
      // The timer is already spent, so returning here dropped the resume for good: the
      // chat sat at its limit until a restart. The record may read a minute from now.
      return this.putBack(chatId, err, () => this.fire(chatId));
    }
    const plan = chat?.resume;
    if (!chat || !plan || plan.cancelledAt || plan.firedAt) return;
    // A clamped long sleep wakes early on purpose — go back to sleep.
    if (this.now() < plan.at) {
      this.arm(chatId, plan);
      return;
    }
    const due = resumeStillDue(chat);
    try {
      await this.patch(chatId, { ...plan, ...(due ? { firedAt: this.now() } : { cancelledAt: this.now() }) });
    } catch (err) {
      // Nothing has been sent yet, so the whole fire can simply happen again.
      return this.putBack(chatId, err, () => this.fire(chatId));
    }
    if (!due) {
      log.info("retry dropped, the chat was picked up since", { chatId });
      return;
    }
    await this.notice(
      chatId,
      plan.attempts ? "Trying again to continue." : "Usage limit lifted — continuing automatically.",
    );
    // A retry of a continuation that broke on a fallback account is still that move:
    // if the account refuses it this time, the chat goes on or back as it would have.
    const moved = plan.attempts ? await this.stillMoved(chatId) : undefined;
    const outcome = await this.carryOn(chatId, plan.prompt, {
      ...(moved ?? { limit: { text: plan.reason, resetsAt: undefined } }),
      ...(plan.attempts ? { label: "Trying again to continue" } : {}),
    });
    if (outcome === "sent") return;
    if (outcome === "refused" && moved) return void (await this.parkOnOriginal(chatId, moved.limit));
    // Refused everywhere is worth retrying here too, though not on another account:
    // the window has reopened, so what is missing is a login, and logging in is all
    // it takes for the next try to work.
    await this.retryLater(chatId, plan);
  }

  /** Drop a transcript marker so the resumed turn has a visible cause. */
  private async notice(
    chatId: string,
    text: string,
    level: "info" | "error" = "info",
  ): Promise<void> {
    try {
      const row = await this.store.appendMessage({
        kind: "notice",
        id: this.genId(),
        chatId,
        ts: this.now(),
        level,
        text,
      });
      this.bus.publish({ type: "chat-message", chatId, message: row });
    } catch (err) {
      // A missing transcript must not break the resume itself.
      log.warn("resume notice not written", { chatId, err });
    }
  }
}
