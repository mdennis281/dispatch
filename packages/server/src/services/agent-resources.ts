/**
 * What `resource_usage` and `stop_processes` reach. The one thing of its own is
 * the family: which chats count as one chat's children is the sidebar's answer.
 */
import os from "node:os";
import type { ProcessOwnershipReading, StopProcessesResult, UsageQuery, UsageReport } from "@dispatch/shared";
import { chatTree, type ChatTreeDeps, type ChatTreeNode } from "./chat-tree.js";
import type { Services } from "./container.js";

/** The whole machine, whoever is using it. */
export interface MachineUse {
  /** Over the same stretch as the reading's figures. Null until there are two sweeps. */
  busyCores: number | null;
  cores: number;
  usedBytes: number;
  totalBytes: number;
}

export interface AgentResources {
  reading(): Promise<ProcessOwnershipReading>;
  machine(): MachineUse;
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
  { store, processTracker, resources, resourceHistory, chatProcesses }: Pick<
    Services, "store" | "processTracker" | "resources" | "resourceHistory" | "chatProcesses"
  >,
): AgentResources {
  const tree: ChatTreeDeps = {
    getChat: (chatId) => store.chatOrNull(chatId),
    listChats: (projectId) => store.listChats(projectId),
    getPrRecord: (key) => store.getPrRecord(key),
  };
  return {
    // Fresh: the last sweep can be ten seconds old, and an agent asks about what it
    // has just started. It was told "no processes".
    reading: () => resources.processes(true),
    // Not `resources.system()`, which measures since whoever asked last: with no
    // page open that was hours ago, and asking would move the header's own window.
    machine: () => {
      const { unseenCpuPct: unseen = null, cpuByPid } = processTracker.latest() ?? {};
      const cores = os.cpus().length;
      const seen = [...(cpuByPid?.values() ?? [])].reduce((n, pct) => n + pct, 0);
      const totalBytes = os.totalmem();
      return {
        busyCores: unseen === null ? null : Math.min(cores, (seen + unseen) / 100),
        cores, totalBytes, usedBytes: totalBytes - os.freemem(),
      };
    },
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
