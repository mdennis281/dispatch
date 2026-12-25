/**
 * Follows the open chat and the open project, and loads what each of them shows.
 * Owns the two subscriptions.
 */
import { useProjects } from "./projects.js";
import { useChats } from "./chats.js";
import { loadProjectPanels } from "./projectLoads.js";
import { ensureChatMessages } from "./transcriptLoads.js";

let liveDisposers: (() => void)[] = [];

/**
 * Wire the data spine's reactive loads: when the active chat changes, lazy-load
 * its transcript; when the active project changes, refresh its panels. Idempotent
 * (restarts cleanly). Call once at boot; `ws.connect()` drives the actual hydrate
 * via the `hello` event.
 */
export function startLiveData(): void {
  stopLiveData();
  let lastChat = useChats.getState().activeChatId;
  liveDisposers.push(
    useChats.subscribe((s) => {
      // Track the CLEARED state too (a project switch closes the open chat):
      // otherwise `lastChat` stays pinned to the chat we just closed, and
      // re-opening it doesn't re-fetch a transcript the LRU may have evicted.
      if (s.activeChatId !== lastChat) {
        lastChat = s.activeChatId;
        if (s.activeChatId) void ensureChatMessages(s.activeChatId);
      }
    }),
  );
  let lastProject = useProjects.getState().activeProjectId;
  liveDisposers.push(
    useProjects.subscribe((s) => {
      if (s.activeProjectId && s.activeProjectId !== lastProject) {
        lastProject = s.activeProjectId;
        void loadProjectPanels(s.activeProjectId);
      }
    }),
  );
}

/** Tear down the live-data subscriptions. */
export function stopLiveData(): void {
  for (const d of liveDisposers) d();
  liveDisposers = [];
}
