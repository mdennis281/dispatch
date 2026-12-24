/**
 * Spawned chats and the word that comes back from them: `spawn_chat` itself, how
 * deep a tree may get, and the two notices that wake a chat whose child or whose
 * background command has finished.
 */
import { isChatWorking, type Chat } from "@dispatch/shared";
import { readFault } from "../../store/read-fault.js";
import { ChatCompletionNotices } from "../chat-completion-notice.js";
import type { CreateChatInput } from "../chat-creation.js";
import { chatNestingDepth } from "../chat-nesting.js";
import { spawnChat } from "../chat-spawn.js";
import type { ServiceOverrides, Services } from "../container.js";
import { readRunOutcome } from "../run-outcome.js";
import { TerminalExitNotices } from "../terminal-exit-notice.js";

export type SpawningWiringDeps = Pick<Services, "store" | "bus" | "broker" | "terminals" | "chatMessenger"> & {
  overrides: Pick<ServiceOverrides, "chatCompletionNotices" | "noticeGate">;
  /** A turn is about to open here, so the chat has not finished. */
  hasPendingWork: (chatId: string) => boolean;
  createChat: (input: CreateChatInput) => Promise<Chat>;
  ensureSession: (chatId: string) => Promise<unknown>;
};

/** Also gives the broker `spawnChat` and `chatNestingDepth`. */
export function wireSpawning(
  { store, bus, broker, terminals, chatMessenger, overrides, hasPendingWork, createChat, ensureSession }: SpawningWiringDeps,
): Pick<Services, "chatCompletionNotices"> & { terminalExitNotices: TerminalExitNotices } {
  // "A chat you spawned finished a run" — armed by `broker.spawnChat` below,
  // found again after a restart through `Chat.notifyChatId`, delivered over the
  // messenger above. Disposed in `dispose()` so a pending notice is not a
  // reason the process stays up.
  const noticeGate = overrides.noticeGate;
  const chatCompletionNotices =
    overrides.chatCompletionNotices ??
    new ChatCompletionNotices({
      bus,
      gate: noticeGate,
      // Strict: `lookup` caches "reports to nobody" but asks again after a rejection.
      getTarget: async (chatId) => (await store.getChat(chatId))?.notifyChatId,
      // A parent parked in wait_for_chat / chat_ask on the child is handed the
      // outcome by that call; the notice would be the same news twice.
      isWaitingOn: (waiter, chatId) => broker.isWaitingOn(waiter, chatId),
      // Re-read after the settle window, so a child that only LOOKED finished
      // — `onTurnEnd` publishes `idle` before flushing whatever was queued
      // during the turn — is not announced as done mid-flight.
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
      getTitle: async (chatId) => (await store.chatOrNull(chatId))?.title,
      getOutcome: (chatId, status) => readRunOutcome(store, chatId, status),
      send: ({ from, to, message }) =>
        // `queue`, never `interrupt`: a parent mid-turn on something else must
        // not have that turn derailed by news it did not ask for right now.
        chatMessenger.send({ from, to, message, delivery: "queue" }),
    });
  // chat_ask returns on the reply, mid-turn, and deregisters its wait before
  // the child is at rest — so the notice is told about answers directly.
  chatMessenger.onAnswered?.(({ asker, answerer }) => chatCompletionNotices.noteAnswered(answerer, asker));
  // "Your background command finished" — so a chat that started a long job
  // with `terminal({ background: true })` can end its turn and be woken,
  // instead of guessing a duration and sleeping on it. Straight to the broker
  // rather than over the messenger: this is the app speaking to a chat about
  // its OWN shell, not one chat to another, so there is no sender to admit.
  const terminalExitNotices = new TerminalExitNotices({
    onBackgroundEnd: (fn) => terminals.onBackgroundEnd?.(fn) ?? (() => {}),
    gate: noticeGate,
    isMidTurn: (chatId) => isChatWorking(broker.getStatus(chatId)),
    send: async (chatId, text, parts) => {
      await ensureSession(chatId);
      // `steer`, NOT `queue` — it used to be `queue`, and that is what made a
      // quarter of these wakes pointless. A command that ends while its chat is
      // mid-turn (the dev server the agent just stopped, the install it kicked
      // off and moved past) was held until the turn ENDED and then opened a
      // whole new turn to report it, after the agent had already written its
      // summary; 266 of 1013 in a week, nearly every reply "that's the one I
      // stopped myself". Steered, the agent hears it inside the turn that is
      // still running, the way it hears its own tool results. On an idle chat
      // the modes are identical: it starts a turn.
      //
      // `keepPendingQuestions`: a send normally declines an open question card
      // as an implicit "the human answered with a message instead". This is
      // not the human, and must not dismiss a question still waiting on them.
      await broker.sendMessage(chatId, text, { parts, sendMode: "steer", keepPendingQuestions: true });
    },
  });
  // The nesting walk needs BOTH parent edges, and the reviewer one is a PR
  // record rather than a chat field — so it is assigned here, where the store
  // is, for the same reason `spawnChat` below is.
  broker.chatNestingDepth = (chatId) =>
    chatNestingDepth(chatId, {
      getChat: (id) => store.chatOrNull(id),
      prAuthorChatId: (key) =>
        store
          .getPrRecord(key)
          .then((row) => row?.chatId ?? null)
          .catch(readFault("PR record", { pr: key })),
    });
  broker.spawnChat = (input) =>
    spawnChat({ store, broker, chatCompletionNotices, createChat, ensureSession }, input);
  return { chatCompletionNotices, terminalExitNotices };
}
