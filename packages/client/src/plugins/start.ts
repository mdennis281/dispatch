/**
 * `ClientPlugins` against the real app. Split from loader.ts so the
 * loader's logic stays importable in the node test environment: this module
 * pulls in the host, which pulls in the kit, the API client and the socket.
 */
import { api } from "../lib/api.js";
import { useNotices } from "../stores/notices.js";
import { onServerEvent } from "../lib/eventTap.js";
import { createClientHost } from "./host.js";
import { ClientPlugins } from "./loader.js";
import { replacingPages } from "./pages.js";
import { newVersion } from "./slots.js";
import { unloadable } from "./unload.js";

let started = false;

/** Idempotent: `startLiveApp` may be reached twice (boot, then sign-in). */
export function startClientPlugins(): void {
  if (started) return;
  started = true;
  const plugins = new ClientPlugins({
    list: () => api.plugins.list(),
    instance: () => api.plugins.instance(),
    importModule: (url) => import(/* @vite-ignore */ url),
    installDeps: async () => {
      const { installPluginDeps } = await import("./deps.js");
      installPluginDeps();
    },
    toast: (text, detail) => useNotices.getState().push({ level: "error", text, detail }),
    makeHost: (id, settings, instance) => unloadable(createClientHost(id, settings, instance)),
    replacing: (id) => {
      newVersion(id);
      return replacingPages();
    },
  });
  const sync = (): void => void plugins.sync();
  sync();
  onServerEvent("plugins-changed", sync);
  // The socket is back: what happened meanwhile was not heard, a restart of the server included.
  onServerEvent("hello", sync);
}
