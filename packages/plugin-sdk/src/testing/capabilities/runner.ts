/** `ctx.runner`: this machine's processes and reserved ports, as the test says they are. */
import type { PluginReservedPort, PluginRunnerProcess } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";

export function fakeRunner() {
  const runnerProcesses: PluginRunnerProcess[] = [];
  // A real host always reserves these (server `dispatchPorts`), so a plugin's
  // test sees the same floor it will meet in production.
  const reservedPorts: PluginReservedPort[] = [
    { port: 4318, owner: "dispatch", reason: "the installed Dispatch instance's default port" },
    { port: 4319, owner: "dispatch", reason: "the development Dispatch instance's default port" },
    { port: 24678, owner: "dispatch", reason: "a development Dispatch instance's live-reload socket" },
  ];

  const api: NonNullable<PluginContext["runner"]> = {
    list: async () => runnerProcesses.map((p) => ({ ...p, ports: [...p.ports] })),
    reservedPorts: async () => [...reservedPorts].sort((a, b) => a.port - b.port).map((p) => ({ ...p })),
  };

  return { api, runnerProcesses, reservedPorts };
}
