/**
 * Where shells run: the terminals, the plugin backends that can host them on
 * another machine, the MCP servers placed there with them, and the SSH keys a
 * shell is handed. Two subscriptions drop a deleted chat's share of each.
 */
import type { OwnerEnvFor } from "../owner-tags.js";
import { PluginCleanupQueue } from "../../plugins/cleanup.js";
import { logger } from "../../log.js";
import type { ServiceOverrides, Services } from "../container.js";
import { McpPlacementService } from "../mcp/placement.js";
import { SshKeysService } from "../ssh-keys/service.js";
import { TerminalBackendRegistry, stateDbBackendMemory } from "../terminal-backends.js";
import { TerminalService } from "../terminal.js";

const log = logger("services");

export type TerminalWiringDeps = Pick<Services, "config" | "store" | "bus"> & {
  overrides: Pick<ServiceOverrides, "terminalBackends" | "sshKeys" | "terminals">;
  // Built after the terminals, and only read once a chat opens a shell.
  projectConfig: () => Services["projectConfig"];
  git: () => Services["git"];
  plugins: () => Services["plugins"];
  ownerEnv: OwnerEnvFor;
};

export type TerminalWiring = Pick<Services, "sshKeys" | "terminals" | "terminalBackends"> & {
  pluginCleanups: PluginCleanupQueue;
  mcpPlacement: McpPlacementService;
};

export function wireTerminals(
  { config, store, bus, overrides, projectConfig, git, plugins, ownerEnv }: TerminalWiringDeps,
): TerminalWiring {
  // Persistent named shells exposed to sessions as `mcp__dispatch-workspace__terminal`.
  // The store makes them durable: the roster and each shell's transcript survive
  // a restart, so "what did that build print?" outlives the process that ran it.
  //
  // Where they run is the `terminals` plugin capability's business: with no
  // backend registered the registry is empty and every shell is local, exactly
  // as before. The closures read `projectConfig` lazily — it is constructed
  // after these, and nothing calls them before a plugin has activated.
  // Plugin cleanups that failed — today a backend's `onChatDeleted` — kept in
  // state.db and retried until they succeed. Its executor names the registry
  // below lazily; nothing runs a row before `start()` arms the timer.
  const pluginCleanups = new PluginCleanupQueue({
    db: store.stateDb,
    run: (row) => terminalBackends.runChatDeleted(row.target, { chatId: row.chatId, projectId: row.projectId }),
    log: (message, err) => logger("plugins").warn(message, err === undefined ? undefined : { err }),
  });
  const terminalBackends: TerminalBackendRegistry =
    overrides.terminalBackends ??
    new TerminalBackendRegistry({
      cleanups: pluginCleanups,
      // Each backend's fallback policy outlives its plugin: a chat pinned to a
      // backend that refuses a local shell must still be refused one while
      // that plugin is off.
      memory: stateDbBackendMemory(store.stateDb),
      bus,
      chat: async (chatId) => {
        const chat = await store.getChat(chatId); // strict: a fault must refuse the shell, not pick local
        return chat
          ? { terminalBackend: chat.terminalBackend, projectId: chat.projectId, worktreePath: chat.worktrees[0] }
          : null;
      },
      projectDefault: (projectId) => projectConfig().getDefaults(projectId)?.terminalBackend,
      // Both layers raw; `resolveTerminalLocations` decides which one speaks.
      allowedLocations: async (projectId) => {
        const loaded = projectId ? projectConfig().get(projectId) : undefined;
        const app = await store.settingsOrNull();
        return {
          project: loaded?.config?.defaults?.terminalLocations,
          app: app?.terminalLocations,
          // A file that is there and cannot be read may hold a list.
          unreadable: !app || Boolean(loaded && !loaded.config && loaded.errors.length),
        };
      },
      repoPath: async (projectId) => (await store.projectOrNull(projectId))?.repoPath,
      // `git` is built later; only called once a backend shell opens.
      branchOf: async (dir) => git().currentBranch(dir),
      log: (message, err) => logger("terminals").warn(message, err === undefined ? undefined : { err }),
      // `plugins` is built later; only called once a chat opens a shell.
      settled: () => plugins().activationSettled(),
    });
  // App-level SSH keys sit in the CONFIG root (shared with the other
  // instance, like secrets); each chat's agent socket and the PowerShell shims
  // are per-instance, under data/. Built before terminals, whose local shells
  // get the chat's SSH_AUTH_SOCK.
  const sshKeys =
    overrides.sshKeys ??
    new SshKeysService({
      configDir: config.configDir ?? config.dataDir,
      dataDir: config.dataDir,
      onChange: () => bus.publish({ type: "ssh-keys-changed" }),
    });
  bus.on("chat-deleted", (e) => void sshKeys.chatDeleted(e.chatId)
    .catch(log.swallow("SSH cleanup for a deleted chat failed", { chatId: e.chatId })));
  const terminals =
    overrides.terminals ??
    new TerminalService({
      bus,
      store,
      backends: terminalBackends,
      envFor: (chatId, projectId, name) => ({
        ...sshKeys.cachedEnv(chatId, projectId),
        ...ownerEnv(chatId, `terminal:${name}`),
      }),
    });
  // A backend whose plugin goes away takes the transport its shells ride on
  // with it; end them now so the next command re-resolves instead of writing
  // into a dead channel.
  terminalBackends.onDetach((id) => terminals.detachBackend(id));
  // A rename relabels the shells on it in place; going offline cuts short a
  // spawn still waiting on it. Neither ends a running shell.
  terminalBackends.onChange((id, change) => terminals.backendChanged(id, change));
  // MCP servers placed on another machine (E7): relayed to the backend that
  // hosts them. A backend going away ends its processes (their transport went
  // with it), and so does deleting the chat; ending a SESSION does not, so a
  // restart inside the grace keeps the browser and its pages.
  const mcpPlacement = new McpPlacementService({
    host: {
      spawnProcess: (id, info) => terminalBackends.spawnProcess(id, info),
      labelOf: (id) => terminalBackends.labelOf(id) ?? terminalBackends.recall(id)?.label,
    },
    log: (message, err) => logger("mcp-placement").warn(message, err === undefined ? undefined : { err }),
  });
  terminalBackends.onDetach((id) => mcpPlacement.backendDetached(id));
  bus.on("chat-deleted", (e) => mcpPlacement.chatDeleted(e.chatId));
  return { pluginCleanups, terminalBackends, sshKeys, terminals, mcpPlacement };
}
