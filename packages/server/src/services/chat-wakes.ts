/**
 * ChatWakes — a message queued for a chat and delivered at a set time.
 *
 * Before this, a chat that wanted to look at something again in two hours had
 * `wait`, which holds its turn open the whole time and dies with the server, or
 * nothing. Wakes are rows in `state.db`, so ending the turn, stopping the
 * session and restarting the app all leave them standing.
 *
 * What it is careful about:
 *
 * - **A chat mid-turn is left alone.** The broker would hold the message for the
 *   turn's end, but only in memory. The row IS the queue instead: a due wake
 *   stays in it, visible and cancellable, until the chat is at rest. That
 *   includes a chat with a question open, which a message must not dismiss.
 * - **The row goes after the send, not before.** A crash between the two repeats
 *   a wake. The other order loses one, and nothing else would ever bring back an
 *   agent that ended its turn counting on it.
 * - **A failed delivery is retried, then said out loud** in the chat's own
 *   transcript. A provider that is signed out at 3am often isn't at 4.
 * - **An archived chat is not woken.** Archiving is a human saying they are done
 *   with it, and a turn in a hidden chat is a turn nobody sees.
 *
 * Every instance delivers its own: unlike schedules, the rows are in `data/`,
 * which stable and dev do not share.
 */
import { randomUUID } from "node:crypto";
import {
  composeMessageText,
  formatLocalTime,
  isChatWorking,
  WAKE_MAX_PER_CHAT,
  type Chat,
  type ChatStatus,
  type ChatWake,
  type MessagePart,
  type PeerSender,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import { logger } from "../log.js";
import type { Store } from "../store/index.js";
import { clearSweepTimer, drainWithin, setSweepTimer } from "./sweep-timer.js";

const log = logger("wakes");

/** How often due wakes are looked for. */
export const WAKE_TICK_MS = 15_000;

/** The wait after each failed delivery. One more failure past the last gives up. */
export const WAKE_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export interface ChatWakesOptions {
  store: Pick<Store, "listChatWakes" | "saveChatWake" | "deleteChatWake" | "getChat" | "appendMessage">;
  bus: Pick<EventBus, "publish">;
  /** Live status; undefined when the chat has no session. */
  getStatus: (chatId: string) => ChatStatus | undefined;
  /** Start the chat's session if it has none, then deliver. Throws when it can't. */
  send: (chatId: string, text: string, opts: { parts: MessagePart[]; peer?: PeerSender }) => Promise<void>;
  tickMs?: number;
  now?: () => number;
  genId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type QueueWakeResult = { ok: true; wake: ChatWake; title?: string } | { ok: false; error: string };

/**
 * A turn is open, or about to be, so a message would land inside it or dismiss its
 * question. `queued` counts: the broker takes a message for a chat waiting for a
 * slot into memory, where Stop or a crash would lose it.
 */
const busy = (s: ChatStatus | undefined): boolean => isChatWorking(s) || s === "awaiting-input";

export class ChatWakes {
  private readonly store: ChatWakesOptions["store"];
  private readonly now: () => number;
  private readonly genId: () => string;
  private timer: unknown;
  private disposed = false;
  /** The wake being handed over right now. Too late to take back, and `cancel` says so. */
  private sending: string | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(private readonly opts: ChatWakesOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now());
    this.genId = opts.genId ?? (() => `wake_${randomUUID().slice(0, 8)}`);
  }

  start(): void {
    if (this.timer !== undefined || this.disposed) return;
    const tick = (): void => void this.sweep().catch(log.swallow("wake sweep failed"));
    this.timer = (this.opts.setTimer ?? setSweepTimer)(tick, this.opts.tickMs ?? WAKE_TICK_MS);
    // Now as well: whatever came due while the app was off should not wait.
    tick();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) (this.opts.clearTimer ?? clearSweepTimer)(this.timer);
    this.timer = undefined;
  }

  drain(): Promise<void> {
    return drainWithin(this.sweeping, "wakes");
  }

  /** Queue `message` for `to`. The time is the caller's to have checked (`wakeTime`). */
  async queue(input: { from: string; to: string; message: string; at: number }): Promise<QueueWakeResult> {
    const target = await this.store.getChat(input.to);
    if (!target) return { ok: false, error: `No chat "${input.to}" exists. Find the right id with chat_find.` };
    if (target.archived) return { ok: false, error: `Chat ${input.to} is archived, and an archived chat is not woken.` };
    if ((await this.store.listChatWakes(input.to)).length >= WAKE_MAX_PER_CHAT) {
      return { ok: false, error: `Chat ${input.to} already has ${WAKE_MAX_PER_CHAT} wakes queued. Cancel one first (chat_wake_list, chat_wake_cancel).` };
    }
    const self = input.from === input.to;
    const sender = self ? target : await this.chatOrNull(input.from);
    const wake = await this.store.saveChatWake({
      id: this.genId(),
      chatId: input.to,
      fromChatId: input.from,
      ...(sender?.title ? { fromTitle: sender.title } : {}),
      message: input.message,
      at: input.at,
      createdAt: this.now(),
    });
    log.info("wake queued", { chatId: wake.chatId, fromChatId: wake.fromChatId, wakeId: wake.id, at: new Date(wake.at).toISOString() });
    await this.publish(input.to);
    return { ok: true, wake, title: target.title };
  }

  /** What is queued for a chat, soonest first. */
  list(chatId: string): Promise<ChatWake[]> {
    return this.store.listChatWakes(chatId);
  }

  /** Everything a chat may see and cancel: what will wake it, and what it queued for others. */
  async visibleTo(chatId: string): Promise<ChatWake[]> {
    return (await this.store.listChatWakes()).filter((w) => w.chatId === chatId || w.fromChatId === chatId);
  }

  /** Take one back. False when it can't be: delivered (or being delivered), cancelled, or not this chat's. */
  async cancel(id: string, chatId: string): Promise<boolean> {
    const wake = (await this.visibleTo(chatId)).find((w) => w.id === id);
    // A cancel accepted mid-send would be a lie if it lands, and undone by `failed` if it doesn't.
    if (!wake || this.sending === id || !(await this.store.deleteChatWake(id))) return false;
    await this.publish(wake.chatId);
    return true;
  }

  /** Deliver what is due. One pass at a time: a second would send the same row again. */
  sweep(): Promise<void> {
    this.sweeping ??= this.runSweep().finally(() => { this.sweeping = undefined; });
    return this.sweeping;
  }

  private async runSweep(): Promise<void> {
    const now = this.now();
    for (const wake of await this.store.listChatWakes()) {
      if (this.disposed) return;
      if (wake.at > now || (wake.retryAt ?? 0) > now) continue;
      // Read per wake: delivering the one before may have opened this chat's turn.
      if (busy(this.opts.getStatus(wake.chatId))) continue;
      // One chat's trouble (a locked record, say) must not cost the others their wake.
      await this.deliver(wake).catch(log.swallow("wake delivery failed", { chatId: wake.chatId, wakeId: wake.id }));
    }
  }

  private async deliver(wake: ChatWake): Promise<void> {
    const { chatId, id: wakeId } = wake;
    this.sending = wakeId;
    try {
      // Deliveries before this one take seconds each, long enough to cancel this one in.
      if (!(await this.store.listChatWakes(chatId)).some((w) => w.id === wakeId)) return;
      await this.handOver(wake);
    } finally {
      this.sending = undefined;
    }
  }

  private async handOver(wake: ChatWake): Promise<void> {
    const { chatId, id: wakeId } = wake;
    try {
      const chat = await this.store.getChat(chatId);
      if (chat && !chat.archived) {
        const { parts, peer } = await this.compose(wake);
        await this.opts.send(chatId, composeMessageText(parts), { parts, ...(peer ? { peer } : {}) });
        log.info("wake delivered", { chatId, wakeId, lateMs: this.now() - wake.at });
      } else {
        log.info("wake dropped, its chat is gone or archived", { chatId, wakeId });
        if (chat) await this.notice(chatId, "A queued wake message came due, but this chat is archived, so it was dropped.", "info");
      }
    } catch (err) {
      await this.failed(wake, err);
      return;
    }
    await this.store.deleteChatWake(wakeId);
    await this.publish(chatId);
  }

  private async failed(wake: ChatWake, err: unknown): Promise<void> {
    const { chatId, id: wakeId } = wake;
    const reason = err instanceof Error ? err.message : String(err);
    const attempts = (wake.attempts ?? 0) + 1;
    const delay = WAKE_RETRY_MS[attempts - 1];
    log.warn("wake could not be delivered", { chatId, wakeId, attempts, err });
    if (delay === undefined) {
      await this.store.deleteChatWake(wakeId);
      await this.notice(chatId, `A queued wake message could not be delivered after ${attempts} tries: ${reason}\n\n${wake.message}`, "error");
    } else {
      await this.store.saveChatWake({ ...wake, attempts, retryAt: this.now() + delay, lastError: reason });
    }
    await this.publish(chatId);
  }

  private async compose(wake: ChatWake): Promise<{ parts: MessagePart[]; peer?: PeerSender }> {
    const queued = formatLocalTime(wake.createdAt, undefined, { seconds: false });
    const due = formatLocalTime(wake.at, undefined, { seconds: false });
    if (wake.fromChatId === wake.chatId) {
      // All one `brief`: the human typed none of it, so none of it goes in their bubble.
      const text = `You queued this message for yourself at ${queued}, to arrive at ${due}. Nobody typed it just now.\n\n${wake.message}`;
      return { parts: [{ kind: "brief", label: "Queued wake — from this chat", text }] };
    }
    const from = await this.chatOrNull(wake.fromChatId);
    const title = from?.title ?? wake.fromTitle;
    return {
      parts: [
        { kind: "brief", label: "Queued wake", text: `Another chat queued this message at ${queued}, to arrive at ${due}.` },
        { kind: "text", text: wake.message },
      ],
      peer: { chatId: wake.fromChatId, ...(title ? { title } : {}), ...(from ? { projectId: from.projectId } : {}) },
    };
  }

  private chatOrNull(chatId: string): Promise<Chat | null> {
    return this.store.getChat(chatId).catch(log.fallback(null, "wake sender unreadable", { chatId }));
  }

  private async publish(chatId: string): Promise<void> {
    this.opts.bus.publish({ type: "chat-wakes", chatId, wakes: await this.store.listChatWakes(chatId) });
  }

  private async notice(chatId: string, text: string, level: "info" | "error"): Promise<void> {
    try {
      const message = await this.store.appendMessage({ kind: "notice", id: this.genId(), chatId, ts: this.now(), level, text });
      this.opts.bus.publish({ type: "chat-message", chatId, message });
    } catch (err) {
      log.warn("wake notice not written", { chatId, err });
    }
  }
}
