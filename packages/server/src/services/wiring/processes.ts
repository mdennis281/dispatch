/**
 * What is running on this machine and which chat it belongs to: one swept
 * process table, and the counts, costs and kills read off it.
 */
import type { ChatStatus } from "@dispatch/shared";
import { logger } from "../../log.js";
import { ChatProcessService } from "../chat-processes.js";
import type { ServiceOverrides, Services } from "../container.js";
import { execHostPid } from "../exec-host.js";
import { reapIdleShells } from "../idle-shell-reaper.js";
import { createProcTableReader, type ProcTableReader } from "../proc-table-reader.js";
import { ProcessTracker } from "../process-tracker.js";
import { ResourceLedger } from "../resource-history/ledger.js";
import { RECORDING_INTERVAL_MS, ResourceHistory } from "../resource-history/service.js";
import { ResourceService } from "../resources.js";

const log = logger("services");

/** A turn is under way, if only waiting for a tool or a person. `queued` is not: its turn has not begun. */
const TURN_STATUS: ReadonlySet<ChatStatus | undefined> = new Set<ChatStatus>(["running", "waiting", "awaiting-input"]);

export type ProcessWiringDeps = Pick<Services, "store" | "bus" | "broker" | "terminals" | "processes" | "runner" | "metricsReader"> & {
  instanceId: () => string | undefined;
  overrides: Pick<ServiceOverrides, "processTracker" | "chatProcesses" | "resources">;
};

export type ProcessWiring = Pick<Services, "processTracker" | "chatProcesses" | "resources" | "resourceHistory"> & {
  procTableReader: ProcTableReader;
  refreshKnownChats: () => Promise<void>;
};

export function wireProcesses(
  { store, bus, broker, terminals, processes, runner, metricsReader, instanceId, overrides }: ProcessWiringDeps,
): ProcessWiring {
  // ONE process table, swept in the background and shared by everything that
  // needs to know what is running: the sidebar's per-chat count, the Resources
  // page's CPU and memory, the Ports & processes panel's ancestry, the kill
  // button, and the idle-shell reaper. Each used to read (or cache) the table
  // separately and attribute it separately — see `ProcessTracker`.
  const procTableReader = createProcTableReader();
  // This instance's chats and the project of each, for the tracker's `ownsChat`. Refreshed after
  // every sweep (`listChats` is a cached readdir) — a chat created since is
  // still attributed through its live session pid in the meantime.
  let knownChats: ReadonlyMap<string, string> | undefined;
  const refreshKnownChats = (): Promise<void> =>
    store
      .listChats()
      .then((chats) => {
        knownChats = new Map(chats.map((c) => [c.id, c.projectId]));
      })
      .catch(log.swallow("chat list read failed", { for: "process ownership" }, { every: 10 * 60_000 }));
  const resourceHistory = new ResourceHistory({
    ledger: new ResourceLedger(store.stateDb),
    reader: metricsReader,
    store,
    projectOf: (chatId) => knownChats?.get(chatId),
    turnRunning: (chatId) => TURN_STATUS.has(broker.getStatus(chatId)),
  });
  bus.on("chat-status", ({ chatId, status }) => {
    if (TURN_STATUS.has(status)) resourceHistory.sawTurn(chatId);
  });
  const processTracker =
    overrides.processTracker ??
    new ProcessTracker({
      read: procTableReader.read,
      sessionPids: () => broker.sessionPids(),
      mcpCommands: (chatId) => broker.mcpCommands(chatId),
      terminals,
      subApps: runner,
      instanceId,
      infraPids: () => [procTableReader.workerPid(), execHostPid()],
      ownsChat: (chatId) => knownChats?.has(chatId) ?? false,
      // Same window as the session sweep, so "idle" means one thing. Detached
      // inside the tracker, so a slow kill never delays the next sweep.
      onSweep: async (snap) => {
        const retired = reapIdleShells(snap, terminals, broker.idleTimeoutMinutes, Date.now());
        if (retired.length) {
          log.info("retired idle shells", { count: retired.length, terminals: retired });
        }
        // First, so a chat created since the last sweep is recorded under its project.
        await refreshKnownChats();
        resourceHistory.record(snap);
      },
      // One cadence, watched or not: what nobody was looking at is what history is for.
      intervalMs: RECORDING_INTERVAL_MS,
      idleIntervalMs: RECORDING_INTERVAL_MS,
    });

  // What each chat is holding in OS processes, for the count on its sidebar
  // row — and the ONE reap path every "kill this chat's processes" goes through.
  const chatProcesses =
    overrides.chatProcesses ??
    new ChatProcessService({
      tracker: processTracker,
      killShells: (chatId, killTreeFor) => terminals.killChat(chatId, killTreeFor),
      stopSubApps: (chatId, killTreeFor) => runner.stopChat(chatId, killTreeFor),
      killPids: (pids) => processes.killPids(pids),
      stopping: (stopped) => terminals.stopping(stopped),
    });

  // What each chat is COSTING, as opposed to how many processes it holds.
  const resources =
    overrides.resources ??
    new ResourceService({ tracker: processTracker });
  return { procTableReader, refreshKnownChats, processTracker, chatProcesses, resources, resourceHistory };
}
