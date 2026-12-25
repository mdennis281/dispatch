/** `ctx.processes`: starting and stopping flips a status. */
import type { PluginContext } from "../../index.js";

export function fakeProcess() {
  const processes = new Map<string, { id: string; status: string; ports?: number[]; url?: string }>();

  const api: NonNullable<PluginContext["processes"]> = {
    start: async (pid) => {
      const p = processes.get(pid);
      if (!p) throw new Error(`no process "${pid}"`);
      p.status = "running";
    },
    stop: async (pid) => {
      const p = processes.get(pid);
      if (!p) throw new Error(`no process "${pid}"`);
      p.status = "stopped";
    },
    list: async () => [...processes.values()].map((p) => ({ ...p })),
  };

  return { api, processes };
}
