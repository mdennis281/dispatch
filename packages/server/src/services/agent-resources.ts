/**
 * What `resource_usage` and `stop_processes` reach. The one thing of its own is
 * the family: which chats count as one chat's children is the sidebar's answer.
 */
import type {
  ProcessOwnershipReading, StopProcessesResult, SystemResources, UsageQuery, UsageReport,
} from "@dispatch/shared";
import { chatTree, type ChatTreeDeps, type ChatTreeNode } from "./chat-tree.js";
import type { Services } from "./container.js";

export interface AgentResources {
  reading(): Promise<ProcessOwnershipReading>;
  system(): SystemResources;
  history(query: UsageQuery, signal?: AbortSignal): Promise<UsageReport>;
  chats(): Promise<{ id: string; title: string; projectId: string }[]>;
  projects(): Promise<{ id: string; name: string }[]>;
  /** A chat and every chat below it. Null for an unknown one. */
  family(chatId: string): Promise<string[] | null>;
  /** Stop what `chatId` holds, and nothing that is not its own. */
  stop(ids: readonly string[], chatId: string): Promise<StopProcessesResult>;
}

/** Deeper than chats nest. */
const ALL_LEVELS = 16;

export function createAgentResources(
  { store, resources, resourceHistory, chatProcesses }: Pick<Services, "store" | "resources" | "resourceHistory" | "chatProcesses">,
): AgentResources {
  const tree: ChatTreeDeps = {
    getChat: (chatId) => store.chatOrNull(chatId),
    listChats: (projectId) => store.listChats(projectId),
    getPrRecord: (key) => store.getPrRecord(key),
  };
  return {
    reading: () => resources.processes(),
    system: () => resources.system(),
    history: (query, signal) => resourceHistory.report(query, signal),
    chats: () => store.listChats(),
    projects: () => store.listProjects(),
    family: async (chatId) => {
      const found = await chatTree(chatId, tree, ALL_LEVELS);
      if (!found) return null;
      const ids = (node: ChatTreeNode): string[] => [node.id, ...(node.children ?? []).flatMap(ids)];
      return ids(found.chat);
    },
    stop: (ids, chatId) => chatProcesses.stopProcesses(ids, chatId),
  };
}
