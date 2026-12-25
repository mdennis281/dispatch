/**
 * What `spawn_chat` does once the human has said yes: work out what the child
 * runs as, create it, arm the notice that reports back, and send the brief.
 */
import { findSubscription, pinnedIdOf, spawnedPurposeLabel, type Chat } from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";
import type { ChatCompletionNotices } from "./chat-completion-notice.js";
import type { CreateChatInput } from "./chat-creation.js";
import { chatNestingDepth } from "./chat-nesting.js";
import type { SessionBroker } from "./session-broker.js";
import type { SpawnedChat } from "./mcp/spawn-chat-tool.js";
import { chatSubscription } from "./subscriptions.js";
import { logger } from "../log.js";

const log = logger("services");

export interface SpawnChatDeps {
  store: Pick<Store, "getChat" | "settingsOrNull" | "patchChat">;
  broker: Pick<SessionBroker, "sendMessage" | "getSession">;
  chatCompletionNotices: Pick<ChatCompletionNotices, "arm" | "disarm">;
  createChat: (input: CreateChatInput) => Promise<Chat>;
  ensureSession: (chatId: string) => Promise<unknown>;
}

/** The request the human approved, where it goes, and who asked. */
export type SpawnChatInput = Parameters<NonNullable<SessionBroker["spawnChat"]>>[0];

// The nesting walk needs BOTH parent edges, and the reviewer one is a PR
// record rather than a chat field — so both are looked up in the store.
export function nestingDepthOf(store: Pick<Store, "chatOrNull" | "getPrRecord">, chatId: string): Promise<number> {
  return chatNestingDepth(chatId, {
    getChat: (id) => store.chatOrNull(id),
    prAuthorChatId: (key) =>
      store
        .getPrRecord(key)
        .then((row) => row?.chatId ?? null)
        .catch(readFault("PR record", { pr: key })),
  });
}

// `mcp__dispatch-chat__spawn_chat`: an agent starting ANOTHER chat, after the human
// approved it (the broker asks; this only runs once they said yes). Deliberately
// the SAME `createChat` → `ensureSession` → `sendMessage` path a human's "New
// chat" takes, so a spawned chat is an ordinary chat in every respect — same
// project defaults, worktree isolation, workflow profile and guards. The purpose
// tag is the only difference, and it exists so the sidebar can say where the
// chat came from.
export async function spawnChat(
  { store, broker, chatCompletionNotices, createChat, ensureSession }: SpawnChatDeps,
  { request, project, parentChatId }: SpawnChatInput,
): Promise<SpawnedChat> {
  // A spawned chat is an extension of the chat that asked for it, so the
  // parent's posture is the least-surprising default: `resolveChatPosture`
  // puts the parent layer between the request and the project, for provider,
  // account, model, effort and mode alike. (Effort and mode used to be left
  // out and fell straight to the app defaults, so a child of a `plan`/`max`
  // parent came up `auto`/`medium`.) Project/app defaults are for chats
  // started from the UI, not for a child silently changing runtimes
  // underneath its parent.
  const parent = await store.getChat(parentChatId); // strict: unread, a `plan` parent's child came up `auto`
  // A parent that names no provider hands none down; the child then needs
  // the request, the project or the app to name one, and `createChat` says
  // so clearly when none does.
  const parentProvider = parent?.harness;
  const settings = await store.settingsOrNull();
  const named = findSubscription(settings, request.subscription);
  if (request.subscription && !named) {
    throw new Error(`No subscription "${request.subscription}".`);
  }
  if (named && request.provider && named.provider !== request.provider) {
    throw new Error(
      `Subscription "${named.id}" is a ${named.provider} account, not ${request.provider}.`,
    );
  }
  const chat = await createChat({
    projectId: project.id,
    title: request.title,
    modeId: request.modeId,
    harness: request.provider,
    subscriptionId: named?.id,
    agentId: request.agentId,
    personaId: request.personaId,
    effort: request.effort,
    model: request.model,
    // The parent's account is RESOLVED rather than copied, so a legacy parent
    // with no pin hands down the account it actually runs under. The resolver
    // drops it — and the parent's model — when the child lands on another
    // provider, since both belong to one provider's catalogue.
    parent:
      parent && parentProvider
        ? {
            harness: parentProvider,
            subscriptionId: pinnedIdOf(
              chatSubscription(settings, {
                harness: parentProvider,
                subscriptionId: parent.subscriptionId,
              }),
            ),
            modeId: parent.modeId,
            effort: parent.effort,
            // An unpinned parent's record names no model, and a child in another
            // project would come up on THAT project's default instead.
            model: parent.model ?? broker.getSession(parentChatId)?.model,
          }
        : undefined,
    // Built in shared, beside the parser that reads it back — the detached form
    // deliberately does NOT match that parser, and two prose literals in two
    // packages would only agree by luck. See `spawnedPurposeLabel`.
    purpose: { kind: "spawned", label: spawnedPurposeLabel(parentChatId, request.detached) },
    // The DURABLE parent edge, which the purpose label above is not: that
    // label is a display sentence, and the sidebar reading a parent id back
    // out of prose is a legacy path, not a design. Omitted when the agent
    // asked to detach — see `SpawnChatRequest.detached`.
    ...(request.detached ? {} : { parentChatId }),
    // Persisted so EVERY run reports back, not only the first and not only
    // the ones this process happens to see. Detached spawns get it too:
    // `detached` is about the sidebar, not about whether the caller wanted
    // to hear back.
    ...(request.notifyWhenComplete ? { notifyChatId: parentChatId } : {}),
  });
  await ensureSession(chat.id);
  // ARMED BEFORE THE BRIEF GOES OUT, and that order is load-bearing: the
  // persisted `notifyChatId` above would be found by a store lookup on the
  // child's first status, but a short turn can finish before that lookup
  // lands, and its working edge is what the first notice is gated on.
  if (request.notifyWhenComplete) {
    chatCompletionNotices.arm({
      chatId: chat.id,
      parentChatId,
      // Only the FALLBACK title: the notice re-reads the live one when it
      // fires, because at this instant an auto-titled chat is still called
      // whatever `createChat` named it.
      title: chat.title,
    });
  }
  // Stamped `peer`, exactly like a `chat_send`, because that is what it is: an
  // AGENT wrote this prompt via `spawn_chat` and the human only approved the
  // spawn. Unstamped it landed as the new chat's opening speech bubble — the
  // most prominent row in the transcript, attributed to a person who never
  // typed a word of it — and the model was told nothing either, so a spawned
  // chat would answer its briefing as though the human were sitting there
  // waiting. The `peer` stamp fixes both halves: the row renders as a card
  // naming the sender, and `peerReminder` tells the model who it heard from.
  //
  // Denormalised title, per PeerSenderSchema: the parent may be renamed or
  // deleted long before anyone reads this row, and a transcript can't be
  // rewritten. Best-effort — a missing parent must not fail the spawn.
  try {
    await broker.sendMessage(chat.id, request.prompt, {
      peer: { chatId: parentChatId, title: parent?.title, projectId: parent?.projectId },
    });
  } catch (err) {
    // The brief never landed, so this chat was never given the work the notice
    // would be reporting on — and the tool is about to tell the caller the
    // spawn failed. Left armed, the next turn somebody starts in this blank
    // chat is reported to the caller as its delegated work completing. The
    // persisted field goes too, or a restart would re-arm it.
    chatCompletionNotices.disarm(chat.id);
    if (request.notifyWhenComplete) {
      await store.patchChat(chat.id, { notifyChatId: undefined }).catch(log.swallow("a failed spawn may still report to its parent", { chatId: chat.id }));
    }
    throw err;
  }
  return {
    chatId: chat.id,
    title: chat.title,
    projectId: chat.projectId,
    projectName: project.name,
    // `createChat` refuses a chat with no provider, so this is always set.
    provider: chat.harness!,
    model: chat.model,
  };
}
