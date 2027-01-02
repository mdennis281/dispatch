/**
 * The plugin host and what surrounds it: the OAuth flow it hands out, the store
 * its plugins share, and installing, updating and browsing plugins.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginCleanupQueue } from "../../plugins/cleanup.js";
import { PluginCatalogService } from "../../plugins/inspect/catalogs.js";
import { PluginInspector } from "../../plugins/inspect/index.js";
import { PluginUpdateWatcher, pluginUpdateHours } from "../../plugins/inspect/watcher.js";
import { PluginOAuthService } from "../../plugins/oauth.js";
import { dispatchPorts } from "../../plugins/runner-view.js";
import { PluginService } from "../../plugins/service.js";
import { PluginSharedStore, pluginSharedDbPath } from "../../plugins/shared-state.js";
import { findShippedPluginsRoot } from "../../plugins/shipped.js";
import type { PluginToolRegistry } from "../../plugins/tools.js";
import { logger } from "../../log.js";
import { PluginApply } from "../plugin-apply.js";
import type { ServiceOverrides, Services } from "../container.js";
import { installedRootPaths } from "../inspect.js";
import { resolveInstance } from "../instance.js";
import { providerHost } from "./provider-host.js";

const log = logger("services");

type Built = "plugins" | "pluginApply" | "pluginInspector" | "pluginUpdates" | "pluginCatalogs" | "pluginOAuth";
type Needed =
  | "config" | "store" | "bus" | "broker" | "harnesses" | "logins" | "secrets" | "sshKeys" | "terminals"
  | "terminalBackends" | "authored" | "inspect" | "memory" | "attention" | "chatMessenger" | "runner" | "pause";

export type PluginWiringDeps = Pick<Services, Needed> & {
  /** Started by `pnpm dev`. */
  instance: ReturnType<typeof lazyInstance>;
  overrides: Pick<ServiceOverrides, Built>;
  pluginTools: PluginToolRegistry;
  pluginCleanups: PluginCleanupQueue;
  secretRefresher: () => Services["secretRefresher"];
};

export type PluginWiring = Pick<Services, Built> & {
  /** Absent when the config has no directory to keep it in. */
  pluginShared: PluginSharedStore | undefined;
};

// `ctx.instance`. Read once, on first use rather than at construction, so a
// test container that never activates a plugin writes no instance.json. A
// failure leaves `ctx.instance` absent rather than failing the activation.
export function lazyInstance(dataDir: string, dev?: boolean): () => ReturnType<typeof resolveInstance> | undefined {
  let instance: ReturnType<typeof resolveInstance> | null | undefined;
  return () => {
    if (instance === undefined) {
      try {
        instance = resolveInstance({ dataDir, ...(dev ? { dev: true } : {}) });
      } catch (err) {
        log.error("instance identity unavailable; plugins get no ctx.instance", { err });
        instance = null;
      }
    }
    return instance ?? undefined;
  };
}

// `ctx.runner.reservedPorts()`: this instance's port, and the installed
// one's as its launcher wrote it — it scans up from 4318 when that is
// taken, so the default alone can name the wrong port. Read per call:
// the other instance comes and goes.
export async function reservedDispatchPorts(ownPort: number): Promise<ReturnType<typeof dispatchPorts>> {
  const runtime = join(dirname(installedRootPaths().dataDir), "runtime.json");
  const stablePort = await readFile(runtime, "utf8")
    .then((raw) => (JSON.parse(raw) as { port?: unknown }).port)
    .catch(() => undefined);
  return dispatchPorts({
    ownPort,
    ...(typeof stablePort === "number" ? { stablePort } : {}),
  });
}

/** Also makes the plugins a source of guidance for `authored`. */
export function wirePlugins(
  {
    config, store, bus, broker, harnesses, logins, secrets, sshKeys, terminals, terminalBackends, authored,
    inspect, memory, attention, chatMessenger, runner, pause, instance, overrides, pluginTools, pluginCleanups, secretRefresher,
  }: PluginWiringDeps,
): PluginWiring {
  // The plugin host. Plugins live in the CONFIG root (shared by both instances,
  // never replaced by an upgrade); their kv rows live in this instance's state
  // database. Everything a plugin can reach goes through the services above —
  // the messenger for sends (never the broker), the queue for attention — so
  // it is constructed after all of them.
  // The OAuth client flow for plugins. Built before the plugin service because
  // the context hands it out as `ctx.oauth`; it looks manifests up through the
  // plugin service lazily (per request), which is why the closure below may
  // name a `const` that is assigned a few lines further down.
  const pluginOAuth: PluginOAuthService =
    overrides.pluginOAuth ??
    new PluginOAuthService({
      store,
      secrets,
      resolve: (id) => plugins.oauthView(id),
      canonicalUrl: async () => (await store.getSettings()).auth?.canonicalUrl,
    });
  // `ctx.shared`: one database in the CONFIG root, shared with the other
  // instance on this machine. Opened lazily on first use. A config with no
  // directory at all (the container tests' bare `{ maxActiveSessions }`) has
  // nowhere to put the file, so its plugins get no `ctx.shared`.
  const sharedRoot = config.configDir ?? config.dataDir;
  const pluginShared = sharedRoot ? new PluginSharedStore(pluginSharedDbPath(sharedRoot)) : undefined;
  const plugins: PluginService =
    overrides.plugins ??
    new PluginService({
      configDir: config.configDir ?? config.dataDir,
      // Codex and goose. Resolved from this module, so a test container that
      // builds its own `PluginService` override never loads them by accident.
      shippedRoot: findShippedPluginsRoot(),
      store,
      // Per instance: what runs in this one can be older than what runs in the other.
      ...(config.dataDir ? { previousDir: join(config.dataDir, "plugin-previous") } : {}),
      context: {
        bus,
        secrets,
        // A plugin's `ctx.secrets.set/delete` refreshes consumers exactly as a
        // save from the Secrets pane does. A thunk: the refresher is built
        // later, once the runner and broker it drives exist.
        refreshSecrets: (keys) => secretRefresher().refresh(keys),
        instance,
        dispatchPorts: () => reservedDispatchPorts(config.port),
        inspect,
        memory,
        attention,
        messenger: chatMessenger,
        broker,
        approvals: broker,
        tools: pluginTools,
        sharedState: pluginShared,
        pluginOAuth,
        providers: providerHost({ bus, broker, harnesses, logins, goingDown: () => plugins.goingDown }),
        terminals: terminalBackends,
        terminalRuns: terminals,
        ssh: sshKeys,
      },
      // Plugin processes run through the SAME runner as sub-apps — port
      // allocation, log ring, env quarantine, `stopAll()` at shutdown.
      runner,
      cleanups: pluginCleanups,
      // What `reconcile` is told: every chat, with the backend its terminals
      // go to by default, so a terminal plugin can tell its own chats apart.
      liveChats: async () =>
        (await store.listChats()).map((c) => {
          const backend = terminalBackends.defaultBackendOf(c);
          return {
            id: c.id,
            projectId: c.projectId,
            ...(c.archived ? { archived: true } : {}),
            ...(backend ? { terminalBackend: backend } : {}),
          };
        }),
    });
  // The `plugin` scope. Wired after the fact because its consumer was
  // constructed before the host existed; until this line it behaves as if no
  // plugin were installed. The broker, for the plugin mode/MCP homes, is the
  // other one (see broker.ts).
  authored.setPluginSource(plugins);
  const pluginApply =
    overrides.pluginApply ??
    new PluginApply({
      plugins,
      pause,
      sessions: () => broker.list(),
      terminals: () => terminals.list(),
      backends: () => terminalBackends.list(),
      toolCallers: (id) => pluginTools.callersOf(id),
      chats: () => store.listChats(),
    });
  // An update of a plugin that nobody is using needs no button. It is installed whatever comes
  // of this (a plugin on top of it may still be starting), so a refusal leaves it to be applied later.
  const applyWhenIdle = async (id: string) =>
    (await pluginApply.whenIdle(id).catch(log.swallow("plugin update not applied yet", { plugin: id })))?.plugin;
  const pluginInspector: PluginInspector =
    overrides.pluginInspector ??
    new PluginInspector({
      configDir: config.configDir ?? config.dataDir,
      hostInfo: (id) => plugins.get(id),
      prepareInstall: (id, over) => plugins.prepareInstall(id, over),
      noteInstalled: async (id) => {
        const info = await plugins.noteInstalled(id);
        return info?.updateReady ? ((await applyWhenIdle(id)) ?? info) : info;
      },
      recordSource: (id, source) => plugins.recordSource(id, source),
      dependencyNodes: () => plugins.dependencyNodes(),
    });
  const pluginUpdates: PluginUpdateWatcher =
    overrides.pluginUpdates ??
    new PluginUpdateWatcher({
      inspector: pluginInspector,
      list: () => plugins.list(),
      applyWhenIdle,
      notice: (level, text) => bus.publish({ type: "notice", level, text }),
      intervalHours: pluginUpdateHours(),
    });
  const pluginCatalogs: PluginCatalogService =
    overrides.pluginCatalogs ??
    new PluginCatalogService({
      inspector: pluginInspector,
      settings: { get: () => store.getSettings(), update: (fn) => store.updateSettings(fn) },
      // Per-instance: a cache, and the data dir is the one that is ours alone.
      // Memory-only when there is none (container.test boots without one).
      ...(config.dataDir ? { cacheFile: join(config.dataDir, "plugin-catalogs.json") } : {}),
      // Same cadence as update checks — one knob for "how often may Dispatch
      // fetch from plugin hosts".
      intervalHours: pluginUpdateHours(),
    });
  return { pluginOAuth, pluginShared, plugins, pluginApply, pluginInspector, pluginUpdates, pluginCatalogs };
}
