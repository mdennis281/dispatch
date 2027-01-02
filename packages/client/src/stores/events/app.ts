/**
 * The server and this install: connecting, stopping, updates, providers, SSH
 * keys, usage, the scheduler, and what plugins send.
 */
import { refreshHarnesses } from "../../lib/providerAvailability.js";
import { planStaleReload, runStaleReload } from "../../lib/staleReload.js";
import { useConnection } from "../connection.js";
import { useUsage } from "../usage.js";
import { useSubscriptions } from "../subscriptions.js";
import { useSshKeys } from "../sshKeys.js";
import { useUpdate } from "../update.js";
import { useRestartResume } from "../restartResume.js";
import { useScheduler } from "../scheduler.js";
import { hydrateUntilLanded } from "../hydrate.js";
import type { Handlers } from "./handlers.js";

export const appEvents = {
  hello: (evt) => {
    useConnection.getState().onHello(evt.serverTime, evt.version);
    // A tab that didn't launch the upgrade has nobody to reload it, and a
    // stale bundle never recovers on its own. An in-flight update is left to
    // UpdatingScreen, which owns that reload and its loop guard.
    if (!useUpdate.getState().flight) {
      const plan = planStaleReload(
        typeof __BUILD_VERSION__ === "string" ? __BUILD_VERSION__ : "dev",
        evt.version,
        typeof sessionStorage === "undefined" ? undefined : sessionStorage,
      );
      if (plan !== "none") {
        void runStaleReload(plan);
        return;
      }
    }
    // (Re)hydrate the authoritative REST snapshot on every connect — the very
    // first one primes the app; a reconnect resyncs after a server restart.
    void hydrateUntilLanded();
  },

  "server-shutdown": (evt) => {
    // Deliberate stop, not a dropped link. Recording it is what tells the WS
    // client to stop reconnecting and the shell to show the stopped screen.
    useConnection.getState().onServerShutdown(evt.reason, evt.restarting);
  },

  // A provider plugin was enabled or disabled. Re-read the list: a chat's
  // "provider unavailable" state is derived from it, so this is what lets a
  // chat on a re-enabled plugin recover without a reload (#426).
  "providers-changed": () => {
    void refreshHarnesses();
    // Each account's login rides on the account list, and a login flip is
    // one of the things this event announces (#428).
    if (useSubscriptions.getState().loaded) void useSubscriptions.getState().load();
  },

  "ssh-keys-changed": () => {
    if (useSshKeys.getState().loaded) void useSshKeys.getState().load();
  },

  "usage-update": (evt) => {
    // Server polled subscription usage (5h + weekly) — refresh the header meter.
    useUsage.getState().set(evt.usage);
  },

  "update-available": (evt) => {
    // The poller found a newer release. Pushed rather than polled by the
    // client because the check runs on an hours-long interval, and a tab left
    // open would otherwise never learn about it.
    useUpdate.getState().set(evt.status);
  },

  "restart-resume": (evt) => {
    // The boot pass finished (or its banner was undone elsewhere). Pushed
    // because a tab that was open across the restart reconnects BEFORE the
    // resumes land — polling for it would mean either a wasted timer or a
    // banner that never appears in the tab most likely to be watching.
    useRestartResume.getState().set(evt.status);
  },

  scheduler: (evt) => {
    // Running/queued membership or the pause changed. Pushed (coalesced
    // server-side) so the panel is live without a poll.
    useScheduler.getState().set(evt.snapshot);
  },

  // Consumed by `WsClient` before it ever gets here — it is about one socket's
  // liveness, not about any store. Listed because every event type has to be.
  pong: () => {},

  // A plugin's own event for its client half. No store reads it: the client
  // plugin host receives it through the event tap and routes it by `plugin`
  // (plugins/host.ts).
  "plugin-event": () => {},

  // Same route: `plugins/settings.ts` (host.settings) and the Settings pane
  // each tap it; no store holds plugin settings.
  "plugin-settings": () => {},

  // Same route: `plugins/start.ts` loads and unloads browser halves by it, and
  // the Settings pane reads its rows again.
  "plugins-changed": () => {},
} satisfies Partial<Handlers>;
