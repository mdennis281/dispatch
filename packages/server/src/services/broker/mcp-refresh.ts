/** Swapping changed MCP server definitions into chats that are already running. */
import {
  applyMcpEnablement,
  harnessEnablementLayers,
  type McpEnablementLayers,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import { mergeDeclaredMcpServers } from "../../plugins/contributions.js";
import type { Store } from "../../store/index.js";
import type { McpPortLeaseService } from "../mcp-session.js";
import { expandSecretsInMcpServers } from "../secrets.js";
import type { LiveSession } from "./live-session.js";
import { pluginMcpServersFor, resolveAndPlaceMcpServers, serversForMode } from "./mcp-servers.js";
import type { BrokerPluginContributions, SessionServices } from "./options.js";

const log = logger("broker");

/**
 * How long a secret save waits on one chat's MCP reconnect before answering
 * anyway. Chats and projects are refreshed in parallel (`refreshMcpServers`,
 * `SecretRefresher.refresh`), so this is roughly the whole save's worst case —
 * well under a reverse proxy's gateway timeout.
 */
export const MCP_REFRESH_WAIT_MS = 10_000;

type RefreshServices = Pick<
  SessionServices,
  "store" | "projectConfig" | "secrets" | "mcpPlacement" | "terminalBackends"
>;

export interface McpRefreshDeps {
  store: Pick<Store, "projectOrNull" | "settingsOrNull">;
  /** Every live session. */
  sessions: { values(): Iterable<LiveSession> };
  mcpPorts: McpPortLeaseService;
  services: () => RefreshServices;
  /** Assigned to the broker after it is built, so asked for at each refresh. */
  plugins: () => BrokerPluginContributions | undefined;
}

export class McpRefresh {
  private readonly store: McpRefreshDeps["store"];
  private readonly sessions: McpRefreshDeps["sessions"];
  private readonly mcpPorts: McpRefreshDeps["mcpPorts"];
  private readonly services: McpRefreshDeps["services"];
  private readonly pluginsNow: McpRefreshDeps["plugins"];

  constructor(deps: McpRefreshDeps) {
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.mcpPorts = deps.mcpPorts;
    this.services = deps.services;
    this.pluginsNow = deps.plugins;
  }

  private get plugins(): BrokerPluginContributions | undefined {
    return this.pluginsNow();
  }
  private get projectConfig(): RefreshServices["projectConfig"] {
    return this.services().projectConfig;
  }
  private get secrets(): RefreshServices["secrets"] {
    return this.services().secrets;
  }

  /**
   * Projects that have a live session right now. A plugin MCP server is not
   * any project's config, so a change to the secret it expands is routed to
   * these — the only places it can currently be held.
   */
  liveProjectIds(): string[] {
    return [...new Set([...this.sessions.values()].map((s) => s.projectId))];
  }

  /**
   * Swap freshly loaded definitions of some external MCP servers into every
   * live chat of a project — how a changed `${secret:…}` reaches a chat that is
   * already running, instead of waiting for its next session.
   *
   * Only the named servers are recomputed, and through the same enablement,
   * per-session resolution and placement `buildOptions` applies at start, so a
   * refreshed server lands with this chat's cwd and ports, on the machine it is
   * set to run on, rather than in the primary checkout. A chat whose runtime
   * can't swap servers mid-session is reported rather than restarted:
   * interrupting someone's turn to rotate a key is not a trade to make on their
   * behalf.
   */
  async refreshMcpServers(
    projectId: string,
    serverNames: string[],
  ): Promise<{ refreshed: string[]; nextSession: string[] }> {
    const out = { refreshed: [] as string[], nextSession: [] as string[] };
    if (!serverNames.length || !this.projectConfig) return out;
    const project = await this.store.projectOrNull(projectId);
    const appSettings = await this.store.settingsOrNull();
    const fresh = this.projectConfig.getMcpServers(projectId);
    const pick = <T>(all: Record<string, T>): Record<string, T> =>
      Object.fromEntries(serverNames.filter((n) => all[n]).map((n) => [n, all[n]!]));
    // Every live chat at once, and none waited on past MCP_REFRESH_WAIT_MS.
    // `PUT /api/secrets` answers only after this returns, and it used to walk the
    // chats one by one awaiting each `setMcpServers` — which waits for the
    // reconnect. A server that can't connect yet (an ssh-mcp whose host was just
    // saved but whose user/password cards are still open) stalled every chat
    // behind it until the reverse proxy gave up with a 504, the card never got
    // answered, and the agent sat on its `secret_request` forever.
    const swaps: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (session.projectId !== projectId) continue;
      const layers: McpEnablementLayers = {
        app: appSettings?.mcpEnabled,
        project: this.projectConfig.getMcpEnabled?.(projectId),
        // Also on the LIVE-RELOAD path, or a manifest edit would hand a
        // running session back a server its model pin had switched off.
        // The PICKED model, as in `buildOptions`: `session.model` is the id the
        // runtime resolved it to, which a pin on "opus" does not match.
        ...harnessEnablementLayers(appSettings?.mcpEnabledFor, session.harnessKind, session.modelOverride ?? session.model),
      };
      // The SAME merge as `buildOptions`, restricted to the names that changed:
      // a plugin server whose secret rotated is refreshed too, and a project
      // server still shadows a plugin one of the same name on the way back in.
      const enabled = serversForMode(session, applyMcpEnablement(
        mergeDeclaredMcpServers({
          plugin: pick(pluginMcpServersFor(this.plugins, this.secrets, layers)),
          project: expandSecretsInMcpServers(pick(project?.mcpServers ?? {}), this.secrets?.resolverFor(projectId)),
          config: expandSecretsInMcpServers(pick(fresh), this.secrets?.resolverFor(projectId)),
        }),
        layers,
      ));
      if (!Object.keys(enabled).length) continue;
      const harness = session.harnessSession;
      if (!harness?.updateMcpServers) {
        out.nextSession.push(session.chatId);
        continue;
      }
      const cwd = session.worktreeCwd ?? project?.repoPath;
      swaps.push(
        (async () => {
          const { servers } = await resolveAndPlaceMcpServers({
            session,
            project,
            cwd,
            ports: this.mcpPorts,
            services: this.services(),
            declared: enabled,
            bundled: new Set(), // never merged above, so never refreshed
            browserConfig: this.projectConfig?.getBrowserConfig?.(projectId),
          });
          const swap = harness.updateMcpServers!(servers);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const outcome = await Promise.race([
            swap.then(() => "done" as const),
            new Promise<"slow">((r) => {
              timer = setTimeout(() => r("slow"), MCP_REFRESH_WAIT_MS);
            }),
          ]).finally(() => clearTimeout(timer));
          // Slow is still refreshed: the new definition is already handed to the
          // runtime, which keeps reconnecting after we stop waiting. Only a swap
          // that actually FAILED leaves the chat on the old value.
          if (outcome === "slow") {
            swap.catch(log.swallow("MCP refresh failed after the save returned", { chatId: session.chatId }));
          }
          out.refreshed.push(session.chatId);
        })().catch((err) => {
          log.warn("could not refresh MCP servers", { chatId: session.chatId, err });
          out.nextSession.push(session.chatId);
        }),
      );
    }
    await Promise.all(swaps);
    return out;
  }
}
