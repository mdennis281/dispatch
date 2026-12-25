/** `ctx.terminals`: the plugin's backends, and core's side that calls them. */
import type {
  TerminalAfterRunResult,
  TerminalBackend,
  TerminalBackendStatusInput,
  TerminalBackendUpdate,
  TerminalBeforeRunResult,
  TerminalPortForward,
} from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import { testMcpProcess, testRemoteUrl } from "../terminals.js";
import { fakeTerminalRuns } from "./terminal-runs.js";

/** What the plugin registers and publishes, with the host's refusals. */
function fakeBackends(id: string) {
  const terminalBackends = new Map<string, TerminalBackend>();
  const terminalPorts: TerminalPortForward[] = [];
  const terminalStatus = new Map<string, TerminalBackendStatusInput>();
  const terminalUpdates = new Map<string, TerminalBackendUpdate>();

  const api: NonNullable<PluginContext["terminals"]> = {
    // The host's refusals, so a plugin's test sees them before a real host does.
    registerBackend: (backend) => {
      // Mirrors TERMINAL_BACKEND_ID_PATTERN (the SDK takes no values from
      // shared): a bare name, or one qualified by this plugin's own id.
      if (!/^(?:[a-z0-9][a-z0-9-]{0,39}\/)?[a-z0-9][a-z0-9-]{0,47}$/.test(backend.id) || backend.id === "local") {
        throw new Error(`terminal backend id "${backend.id}" is invalid or reserved`);
      }
      const slash = backend.id.indexOf("/");
      if (slash > 0 && backend.id.slice(0, slash) !== id) {
        throw new Error(
          `terminal backend id "${backend.id}": a qualified id must start with the registering plugin's id ("${id}/…")`,
        );
      }
      if (terminalBackends.has(backend.id)) {
        throw new Error(`terminal backend "${backend.id}" is already registered`);
      }
      if (backend.fallback !== undefined && backend.fallback !== "local" && backend.fallback !== "refuse") {
        throw new Error(`terminal backend "${backend.id}": fallback must be "local" or "refuse"`);
      }
      terminalBackends.set(backend.id, backend);
    },
    publishPort: (backendId, port) => {
      if (!terminalBackends.has(backendId)) {
        throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
      }
      if (port.remoteUrl !== undefined && !/^https?:\/\//.test(String(port.remoteUrl))) {
        throw new Error("publishPort: remoteUrl must be an http(s) URL");
      }
      // As the host fills it: the forwarded url with host → localhost and
      // port → the remote one. Duplicated, because the SDK takes no values
      // from shared (`defaultForwardRemoteUrl` there).
      const forward: TerminalPortForward = {
        ...port,
        backend: backendId,
        remoteUrl: port.remoteUrl ?? testRemoteUrl(port.url, port.remotePort),
      };
      const at = terminalPorts.findIndex((p) => p.chatId === port.chatId && p.remotePort === port.remotePort);
      if (at >= 0) terminalPorts.splice(at, 1, forward);
      else terminalPorts.push(forward);
      return () => {
        const i = terminalPorts.indexOf(forward);
        if (i >= 0) terminalPorts.splice(i, 1);
      };
    },
    ports: (chatId) => terminalPorts.filter((p) => p.chatId === chatId),
    setStatus: (backendId, status) => {
      if (!terminalBackends.has(backendId)) {
        throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
      }
      if (!status || !["online", "offline", "degraded"].includes(status.state)) {
        throw new Error(`terminal backend "${backendId}": status.state must be "online", "offline" or "degraded"`);
      }
      terminalStatus.set(backendId, { ...status });
    },
    updateBackend: (backendId, update) => {
      if (!terminalBackends.has(backendId)) {
        throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
      }
      if ("label" in update && (typeof update.label !== "string" || !update.label.trim())) {
        throw new Error(`terminal backend "${backendId}": label must be a non-empty string`);
      }
      terminalUpdates.set(backendId, { ...terminalUpdates.get(backendId), ...update });
    },
    // Throws (not rejects) for a foreign id, as the host does.
    unregisterBackend: (backendId) => {
      const b = terminalBackends.get(backendId);
      if (!b) throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
      terminalBackends.delete(backendId);
      terminalStatus.delete(backendId);
      terminalUpdates.delete(backendId);
      for (const f of terminalPorts.filter((p) => p.backend === backendId)) {
        terminalPorts.splice(terminalPorts.indexOf(f), 1);
      }
      return Promise.resolve(b.dispose?.()).then(() => undefined);
    },
  };

  return { api, terminalBackends, terminalPorts, terminalStatus, terminalUpdates };
}

export function fakeTerminals(id: string) {
  const registered = fakeBackends(id);
  const { terminalBackends, terminalPorts } = registered;
  const runs = fakeTerminalRuns(registered.api, terminalBackends);

  // A fresh `runId` per call, as core gives each run its own. A test pairing a
  // `beforeRun` with its `afterRun` passes the same `runId` to both.
  const runDefaults = () => ({
    runId: runs.nextRunId(),
    terminal: "main",
    cwd: "/repo",
    background: false,
    signal: new AbortController().signal,
  });

  const backendOf = (backendId: string): TerminalBackend => {
    const b = terminalBackends.get(backendId);
    if (!b) throw new Error(`no terminal backend "${backendId}" registered — have: ${[...terminalBackends.keys()].join(", ") || "(none)"}`);
    return b;
  };

  const test: TestContext["terminals"] = {
    startRun: runs.test.startRun,
    endRun: runs.test.endRun,
    spawn: (backendId, info) =>
      backendOf(backendId).spawn({
        name: "main",
        cwd: "/repo",
        signal: new AbortController().signal,
        ...info,
      }),
    chatIdle: async (chatId, projectId) => {
      for (const b of terminalBackends.values()) await b.onChatIdle?.({ chatId, projectId });
    },
    chatDeleted: async (chatId, projectId) => {
      for (const p of terminalPorts.filter((f) => f.chatId === chatId)) terminalPorts.splice(terminalPorts.indexOf(p), 1);
      for (const b of terminalBackends.values()) await b.onChatDeleted?.({ chatId, projectId });
    },
    spawnProcess: async (backendId, info) => {
      const b = backendOf(backendId);
      if (typeof b.spawnProcess !== "function") {
        throw new Error(`terminal backend "${backendId}" has no spawnProcess, so core never places a process on it`);
      }
      const handle = await b.spawnProcess({
        purpose: "mcp",
        name: "test",
        cwd: "/repo",
        signal: new AbortController().signal,
        ...info,
      });
      return testMcpProcess(handle);
    },
    beforeRun: async (backendId, info) => {
      const b = backendOf(backendId);
      if (!b.beforeRun) return { ran: true, notices: [] };
      let verdict: TerminalBeforeRunResult | void;
      try {
        verdict = await b.beforeRun({ ...runDefaults(), ...info });
      } catch (err) {
        return { ran: false, refusal: err instanceof Error ? err.message : String(err), notices: [] };
      }
      const notices = verdict?.notices ?? [];
      return typeof verdict?.refuse === "string"
        ? { ran: false, refusal: verdict.refuse, notices }
        : { ran: true, notices };
    },
    afterRun: async (backendId, info) => {
      const b = backendOf(backendId);
      const r: TerminalAfterRunResult | void = await b.afterRun?.({
        ...runDefaults(),
        exitCode: 0,
        durationMs: 0,
        outcome: "finished",
        ...info,
      });
      return { notices: r?.notices ?? [] };
    },
  };

  return { ...registered, test };
}
