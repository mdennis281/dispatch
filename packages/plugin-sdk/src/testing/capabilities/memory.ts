/** `ctx.memory`: memories by project, then name. */
import type { PluginMemoryInput } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";

export function fakeMemory() {
  const memory = new Map<string, Map<string, PluginMemoryInput>>();

  const api: NonNullable<PluginContext["memory"]> = {
    recall: async (projectId, query) => {
      const rows = [...(memory.get(projectId)?.values() ?? [])].filter((m) =>
        query ? `${m.name} ${m.description} ${m.body}`.toLowerCase().includes(query.toLowerCase()) : true,
      );
      return rows.map((m) => `## ${m.name}\n${m.description}\n\n${m.body}`).join("\n\n---\n\n");
    },
    remember: async (projectId, m) => {
      if (!memory.has(projectId)) memory.set(projectId, new Map());
      memory.get(projectId)!.set(m.name, m);
    },
    forget: async (projectId, name) => {
      memory.get(projectId)?.delete(name);
    },
  };

  return { api, store: memory };
}
