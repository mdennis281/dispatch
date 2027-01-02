/**
 * Messages a chat was sent but could not start on yet, kept on disk as well as in
 * its outbox.
 *
 * They used to live in the outbox alone, and only a graceful shutdown wrote them
 * down. A Windows reboot runs no shutdown, so rebooting with chats paused lost
 * every message held for them, and each came back red although no turn of its had
 * been cut off. The same went for chats queued behind the cap.
 *
 * Written as a `held` interruption record, which the boot pass
 * (`RestartResumeService`) already reads. It goes the moment the chat leaves the
 * queue: a turn that STARTED and then crashed is never started again by the next
 * boot, so a chat that takes the server down with it cannot do so in a loop.
 */
import type { Chat, ChatInterruption } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import { logger } from "../../log.js";
import { readInstalledRelease } from "../release.js";
import type { LiveSession, OutboxItem } from "./live-session.js";
import { channelReminder, peerReminder } from "./message-text.js";

const log = logger("broker");

export type HeldMessage = NonNullable<ChatInterruption["pending"]>[number];

/** Has this chat a record the next boot pass will act on? */
export function hasOpenTicket(chat: Pick<Chat, "interruption">): boolean {
  return chat.interruption !== undefined && chat.interruption.settledAt === undefined;
}

/**
 * What of an outbox is worth keeping. `control` items are the broker's own
 * `/compact` and `/clear`: replaying one is never right, and replaying `/clear`
 * destroys what the resume restored.
 */
export function heldMessages(outbox: readonly OutboxItem[]): HeldMessage[] {
  return outbox
    .filter((item) => !item.control && (item.text.trim().length > 0 || item.images?.length || item.fileContext))
    .map((item) => ({
      id: item.id,
      text: item.text,
      ...(item.peer ? { peer: item.peer } : {}),
      ...(item.channel ? { channel: item.channel } : {}),
      ...(item.parts ? { parts: item.parts } : {}),
      ...(item.images?.length ? { images: item.images } : {}),
      ...(item.fileContext ? { fileContext: item.fileContext } : {}),
      ...(item.memoryContext ? { memoryContext: item.memoryContext } : {}),
    }));
}

/**
 * Is a `/clear` waiting? Never replayed, but the transcript already says the context
 * is gone, so a boot has to forget the conversation itself or the messages after it
 * would run in the one the human cleared. Only then: while this process lives, a
 * message sent before the clear still belongs to the old conversation.
 */
export function clearWaits(outbox: readonly OutboxItem[]): boolean {
  return outbox.some((item) => item.command?.kind === "clear");
}

/** The outbox items `held` came from. The reminders are rebuilt from who sent it. */
export function outboxItems(held: readonly (HeldMessage & { id: string })[]): OutboxItem[] {
  return held.map((m) => ({
    ...m,
    peerContext: m.peer ? peerReminder(m.peer) : m.channel ? channelReminder(m.channel) : undefined,
    priority: "next",
  }));
}

export class HeldMessages {
  private closed = false;
  private sha: string | undefined;

  constructor(private readonly deps: { store: Pick<Store, "patchChat">; now: () => number }) {}

  /**
   * Stop following status changes. Called as the broker goes: its teardown takes
   * every chat out of the queue, which would erase the records it leaves behind.
   */
  close(): void {
    this.closed = true;
  }

  /**
   * Bring the record in line with the session. Called on every status write, so it
   * does nothing unless the held messages changed. `restamp` rewrites it anyway: a
   * record's age decides whether a boot still acts on it, and time spent paused
   * must not count.
   */
  sync(session: LiveSession, restamp = false): void {
    if (this.closed) return;
    const outbox = session.status === "queued" ? session.outbox : [];
    const pending = heldMessages(outbox);
    const clearing = clearWaits(outbox);
    const key = pending.length || clearing ? [...pending.map((m) => m.id), clearing].join() : undefined;
    if (key === session.heldKey && !(restamp && key)) return;
    session.heldKey = key;
    const at = this.deps.now();
    session.writeChain = session.writeChain
      .catch(() => {})
      .then(async () => {
        const sha = (this.sha ??= readInstalledRelease()?.sha ?? undefined);
        await this.deps.store.patchChat(session.chatId, (chat) => {
          if (key) {
            return {
              interruption: {
                at,
                status: "queued",
                held: true,
                pending,
                ...(clearing ? { clearContext: true } : {}),
                ...(sha ? { sha } : {}),
              },
            };
          }
          // Only ours. A shutdown in progress may have written its own since.
          return chat.interruption?.held && hasOpenTicket(chat) ? { interruption: undefined } : {};
        });
      })
      .catch((err) => {
        session.heldKey = undefined; // The next status write tries again.
        log.warn("held messages not saved; a crash would lose them", { chatId: session.chatId, err });
      });
  }
}
