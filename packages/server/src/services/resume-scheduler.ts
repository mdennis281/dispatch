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
 * a session is (re)built — that stays with the route layer's `ensureSession`.
 */
import {
  parseSessionLimit,
  type Chat,
  type MessagePart,
  type ResumePlan,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import type { HarnessLimitHit } from "../harness/types.js";
import type { FailoverResult } from "./failover.js";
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
   * always give. Resolving null means there was nowhere to go, and the window
   * timer is armed as usual.
   */
  failover?: (
    chatId: string,
    reason: string,
    resetsAt: number | undefined,
  ) => Promise<FailoverResult | null>;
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
  /** In-flight fires, so shutdown (and tests) can wait one out. */
  private readonly inflight = new Set<Promise<void>>();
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
    const parsed = parseSessionLimit(reason, this.now());
    const text = reason ?? hit?.reason;
    // A limit at all: either the runtime said so outright, or the sentence parsed.
    const resetsAt = hit?.resetsAt ?? parsed?.resetsAt;
    if (!text || (!parsed && !hit)) return null;

    const moved = await this.failover?.(chatId, text, resetsAt).catch(log.fallback(null, "account failover failed", { chatId }));
    if (moved) {
      // `setSubscription` has already re-registered the session on the new
      // account, so this send lands there. A `brief` for the same reason the
      // window-reopened one is: nobody typed it.
      try {
        await this.send(chatId, FAILOVER_PROMPT, [
          { kind: "brief", label: `Usage limit — continuing on ${moved.to.name}`, text: FAILOVER_PROMPT },
        ]);
      } catch (err) {
        await this.notice(
          chatId,
          `Could not continue on ${moved.to.name}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      return null;
    }

    // Nowhere to fall back to. Wait the window out — which needs a reset time,
    // so a limit whose reset we could not read stays an ordinary error.
    if (resetsAt === undefined) return null;
    const plan: ResumePlan = { at: resetsAt, reason: text, prompt: RESUME_PROMPT };
    const chat = await this.patch(chatId, plan);
    if (!chat) return null;
    this.arm(chatId, plan);
    return plan;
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
   */
  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  dispose(): void {
    this.disposed = true;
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

  private arm(chatId: string, plan: Pick<ResumePlan, "at">): void {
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
      const p = this.fire(chatId)
        .catch(log.swallow("resume failed", { chatId }))
        .finally(() => this.inflight.delete(p));
      this.inflight.add(p);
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
      log.log("warn", "chat unreadable, resume put back", { chatId, err }, { every: 60 * 60_000 });
      this.arm(chatId, { at: this.now() + RESUME_READ_RETRY_MS });
      return;
    }
    const plan = chat?.resume;
    if (!chat || !plan || plan.cancelledAt || plan.firedAt) return;
    // A clamped long sleep wakes early on purpose — go back to sleep.
    if (this.now() < plan.at) {
      this.arm(chatId, plan);
      return;
    }
    await this.patch(chatId, { ...plan, firedAt: this.now() });
    await this.notice(chatId, "Usage limit lifted — continuing automatically.");
    try {
      // A `brief`, not bare text: nobody typed this. Rendered flat it landed in
      // the human's own speech bubble, so a chat that resumed itself read as
      // though they had come back and asked it to carry on. A lone brief
      // composes to its own text, so the model gets exactly the prompt it did
      // before.
      await this.send(chatId, plan.prompt, [
        { kind: "brief", label: "Usage limit lifted — continuing", text: plan.prompt },
      ]);
    } catch (err) {
      await this.notice(
        chatId,
        `Could not continue automatically: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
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
    } catch {
      /* a missing transcript must not break the resume itself */
    }
  }
}
