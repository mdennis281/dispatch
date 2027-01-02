/**
 * Chats talking to chats, and integrations talking to chats: the messenger
 * behind `chat_send` and friends, the chats an integration starts, and the
 * toolbox its MCP mount serves.
 */
import type { Chat } from "@dispatch/shared";
import { ChannelChatService } from "../channel-chats.js";
import type { CreateChatInput } from "../chat-creation.js";
import { ChatMessenger } from "../chat-messenger.js";
import { ChatSummaryService } from "../chat-summary.js";
import { chatFamily, chatTree, memoizedChatLister, type ChatTreeDeps } from "../chat-tree.js";
import type { ServiceOverrides, Services } from "../container.js";
import { createIntegrationContext } from "../mcp/integration-context.js";
import { personasFor } from "../personas.js";

type Needed =
  | "store" | "bus" | "broker" | "harnesses" | "managerMcp" | "inspect" | "memory" | "memoryHistory" | "issues"
  | "authored" | "eventFeed" | "attention" | "chatProcesses";

export type MessagingWiringDeps = Pick<Services, Needed> & {
  overrides: Pick<ServiceOverrides, "chatMessenger">;
  createChat: (input: CreateChatInput) => Promise<Chat>;
  ensureSession: (chatId: string) => Promise<Chat>;
};

/** Also gives the manager bridge the context it serves integrations from. */
export function wireMessaging(
  {
    store, bus, broker, harnesses, managerMcp, inspect, memory, memoryHistory, issues, authored, eventFeed,
    attention, chatProcesses, overrides, createChat, ensureSession,
  }: MessagingWiringDeps,
): Pick<Services, "chatMessenger" | "channelChats" | "chatSummaries"> {
  // Chat-to-chat messaging (`chat_send`/`chat_ask`/`chat_reply`/`chat_state`),
  // and the substrate the Mission layer is meant to be built on. Constructed
  // here rather than inside the broker for the same reason `spawnChat` is
  // attached later: reaching a chat that has FINISHED means rebuilding its
  // session through `ensureSession`, which needs the whole container.
  // The sidebar's two parent edges, as data — chat_tree and chat_state's family.
  const chatTreeDeps: ChatTreeDeps = {
    getChat: (chatId) => store.chatOrNull(chatId),
    // Memoized: chat_state is polled, and every call needs the project's listing.
    listChats: memoizedChatLister((projectId) => store.listChats(projectId)),
    getPrRecord: (key) => store.getPrRecord(key),
  };
  const chatMessenger =
    overrides.chatMessenger ??
    new ChatMessenger({
      bus,
      getChat: (chatId) => store.chatOrNull(chatId),
      ensureSession: async (chatId) => {
        await ensureSession(chatId);
      },
      getStatus: (chatId) => broker.getStatus(chatId),
      // The broker's OWN send path, so a peer message is an ordinary turn in
      // every respect but its attribution — same row, same outbox, same
      // steering semantics as anything the human types.
      send: (chatId, text, { peer, channel }) => broker.sendMessage(chatId, text, { peer, channel }),
      // Raw usage, not a pre-rounded percentage: the messenger derives one
      // itself for the harnesses that report only totals.
      getContextUsage: (chatId) => broker.getContextUsage(chatId),
      // `awaiting-input` is the status a chat sits in while a permission card or
      // a question is open in front of the human — the one thing a project
      // manager most needs to know it cannot fix by waiting.
      isBlockedOnHuman: (chatId) => broker.getStatus(chatId) === "awaiting-input",
      getPrRecord: (key) => store.getPrRecord(key),
      family: (chat) => chatFamily(chat, chatTreeDeps),
    });
  // The external MCP mount: a category server per integration request, built
  // from a context with no self chat. Wired here rather than in the bridge's
  // constructor because it closes over services constructed after it.
  // `createChat` and `ensureSession` arrive already bound, as for
  // `broker.spawnChat`: they need the whole container.
  const channelChats = new ChannelChatService({
    getProject: (id) => store.projectOrNull(id),
    createChat,
    ensureSession,
    permissionModeOf: (modeId, projectId) => broker.permissionModeOf(modeId, projectId),
    send: (input) => chatMessenger.send(input),
    getChat: (id) => store.chatOrNull(id),
    interrupt: (chatId) => broker.interrupt(chatId),
    // The sidebar reap (`POST /api/chats/processes/kill`): `broker.stop` owns
    // only the provider's subtree — shells are separate roots, and Codex
    // launches MCPs from its shared app-server. `release` covers all three.
    // Not sub-apps or detached processes: archiving is not somebody asking for
    // those to stop.
    release: async (chatId) => {
      await chatProcesses.release([chatId], (id) => broker.stop(id));
    },
    archive: async (chatId, archived = true) => {
      const saved = await store.patchChat(chatId, { archived });
      if (saved) bus.publish({ type: "chat-update", chat: saved });
    },
  });
  const chatSummaries = new ChatSummaryService({ store, harnesses });
  managerMcp.setIntegrationContext((identity) =>
    createIntegrationContext(
      {
        bus,
        store,
        broker,
        inspect,
        messenger: chatMessenger,
        memory,
        memoryHistory,
        issues,
        authored,
        channelChats,
        summaries: chatSummaries,
        getProject: (id) => store.projectOrNull(id),
        listProjects: () => store.listProjects(),
        listPersonas: (projectId) => personasFor(store, authored, projectId),
        events: eventFeed,
        chatTree: (chatId, depth) => chatTree(chatId, chatTreeDeps, depth),
        attention,
        questions: broker,
      },
      identity,
    ),
  );
  return { chatMessenger, channelChats, chatSummaries };
}
