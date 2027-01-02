/**
 * The declared MCP servers one session is handed: bundled, plugin, stored and
 * project ones merged, switched, filled in and placed. Dispatch's own servers
 * are not here — see `manager-mcp.ts`.
 */
import { basename } from "node:path";
import {
  applyMcpEnablement,
  BrowserMcpConfigSchema,
  browserPreviewEnabled,
  harnessEnablementLayers,
  type BrowserMcpConfig,
  type BrowserMcpServer,
  type McpEnablementLayers,
  type McpServerConfig,
  type Project,
  type SentContextMcpServer,
  isServerAllowed,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import { mergeDeclaredMcpServers, selectPluginMcpServers } from "../../plugins/contributions.js";
import type { AppSettings } from "../../store/index.js";
import { resolveMcpServers, type McpPortLeaseService } from "../mcp-session.js";
import { buildBrowserMcpServers, effectiveSubApps, isBrowserMcpServer } from "../mcp/browser-mcp.js";
import { placeSessionMcpServers, type PlacedMcpServer } from "../mcp/placement-session.js";
import { expandSecretsInMcpServers, type SecretsService } from "../secrets.js";
import type { LiveSession } from "./live-session.js";
import type { BrokerPluginContributions, SessionServices } from "./options.js";
import { mcpTransportOf } from "./session-policy.js";

const log = logger("broker");

export interface SessionMcpInput {
  session: LiveSession;
  project: Project | null;
  cwd: string | undefined;
  /** The model the session will ask for — what a per-model pin is matched against. */
  model: string | undefined;
  settings: AppSettings | null | undefined;
  ports: McpPortLeaseService;
  plugins: BrokerPluginContributions | undefined;
  services: Pick<
    SessionServices,
    "store" | "projectConfig" | "harnesses" | "secrets" | "mcpPlacement" | "terminalBackends"
  >;
}

export interface SessionMcp {
  /** What the project's config declares, before anything is merged or switched off. */
  configMcp: Record<string, McpServerConfig>;
  /** The bundled browser servers this session was offered. */
  browserMcp: Record<string, McpServerConfig>;
  /** Names whose entry is a plugin's, not shadowed by the project's own of that name. */
  pluginMcp: ReadonlySet<string>;
  /** Everything the runtime is handed. */
  externalMcp: Record<string, McpServerConfig>;
  /** The bundled browsers a human can be handed (see `request_browser_takeover`). */
  takeoverServers: BrowserMcpServer[];
  /** The servers running on another machine. */
  placed: PlacedMcpServer[];
}

/**
 * The servers this chat's mode leaves it any use for. The rest are never handed
 * over, at start or on a refresh, so they aren't spawned or described either.
 * Switching to a mode with other tool rules restarts the runtime, which brings
 * them back.
 */
export function serversForMode<T>(session: Pick<LiveSession, "allowedTools" | "deniedTools">, servers: Record<string, T>): Record<string, T> {
  const policy = { allowedTools: session.allowedTools, disallowedTools: session.deniedTools };
  return Object.fromEntries(Object.entries(servers).filter(([name]) => isServerAllowed(name, policy)));
}

/** Also stamps `session.contextWindow`, when the provider can say what it will serve. */
export async function assembleMcpServers(input: SessionMcpInput): Promise<SessionMcp> {
  const { session, project, cwd, model, settings, ports, plugins, services } = input;
  const { projectConfig } = services;
  const { projectId } = session;
  // The managed repo's `.dispatch/` config is the SOURCE OF TRUTH for
  // external MCP servers: layer the config-sourced servers OVER the `.data`
  // record (config wins per-name, a `.data`-only server survives), then apply
  // the `dispatch-*` category servers LAST so they're never clobbered.
  // Consulting the config directly (not just the store-synced copy)
  // keeps a live watcher edit effective for this session.
  const configMcp =
    projectConfig && projectId ? projectConfig.getMcpServers(projectId) : {};
  // Resolve for THIS session before handing anything to the SDK: stamp each
  // stdio server's cwd to the chat's own directory and expand `{mcpPort}` &
  // friends. Without this every worktree's server runs in the primary
  // checkout on one shared port — and a server that adopts a healthy dev
  // server on that port then reports on the WRONG tree's code.
  // The bundled browser servers (playwright / chrome-devtools) go UNDERNEATH
  // everything: they are Dispatch's defaults, so a project that declares a
  // server of the same name under `mcpServers` overrides them outright. Read
  // subApps from config first for the same reason `configMcp` is — so a live
  // manifest edit takes effect on the next session rather than the next sync.
  // The two `mcpEnabled` layers — this install's pins under this repo's. A
  // server switched off at either is never handed to the SDK, so it is not
  // spawned and its tools cost nothing; the `dispatch-*` servers are exempt by
  // rule, which is why enablement is applied to the merged record BEFORE they
  // are added below.
  const mcpEnablement: McpEnablementLayers = {
    app: settings?.mcpEnabled,
    project: projectId ? projectConfig?.getMcpEnabled?.(projectId) : undefined,
    // And the runtime layers on top — "not on goose", or "not on this model".
    // `session.harnessKind` is the kind the human picked, and therefore what
    // they pinned against.
    ...harnessEnablementLayers(
      settings?.mcpEnabledFor,
      session.harnessKind,
      model,
    ),
  };
  // What this model will actually be served, when the provider can find out
  // (only the local-model one can). Resolved BEFORE the MCP surface is built
  // because it decides part of it: on a 32k window the bundled browser
  // servers are ~11k of tool schema, and a goose chat was rejected outright
  // at 36,191 tokens before the model read a word of the task.
  //
  // The configured kind IS the kind that runs: there is no fallback provider
  // any more (#426), and `startQuery` refused the turn before this was built
  // if that provider could not run it.
  const contextWindow = await (services.harnesses
    ?.find(session.harnessKind)
    ?.contextWindow?.({
      model,
      account: session.account,
    })
    .catch(() => undefined) ?? Promise.resolve(undefined));
  // Seeds the SAME field the composer meter divides by. For Claude that is
  // refreshed from the SDK after init; for a local model nothing upstream
  // ever supplies a true one, so this is it.
  if (contextWindow !== undefined) session.contextWindow = contextWindow;
  // The browser pair is attached to a global chat like any other, and that
  // is a deliberate call rather than an oversight.
  //
  // Review raised that `browser_click` could drive github.com's merge
  // button and so route around "never land". True in principle, and
  // declined: the posture exists to stop an agent CASUALLY damaging a repo
  // — the one-command `sed -i`, the reflexive `approve_pr`, the write into
  // the wrong worktree. Driving a browser to a merge button is not a thing
  // a model does by accident, and withholding browser automation costs a
  // chat whose entire job is looking at things the ability to look at
  // things. Michael's call; recording it so nobody re-derives the ban.
  const browserConfig = projectId ? projectConfig?.getBrowserConfig?.(projectId) : undefined;
  const browserMcp = buildBrowserMcpServers({
    contextWindow,
    config: browserConfig,
    // Config-first, but see `effectiveSubApps` for why this can't be a `??`
    // chain: a cold config cache answers `[]`, and the session would come up
    // with no browser tools in a repo that declares three web sub-apps.
    subApps: effectiveSubApps(
      projectId ? projectConfig?.getSubApps?.(projectId) : undefined,
      project?.subApps,
    ),
    enablement: mcpEnablement,
    chatId: session.chatId,
    onUnavailable: (name, pkg) =>
      log.warn("browser MCP configured but its package could not be resolved; its tools are missing",
        { chatId: session.chatId, server: name, package: pkg }),
  });
  // Plugin servers go between the bundled pair and the project's own: an
  // installed plugin outranks a default Dispatch picks, and a project shadows
  // either by name. Selected against THEIR default (the plugin's toggle) here,
  // before the merged record is run through the same layers again with the
  // "declared ⇒ on" default — idempotent for anything that survived.
  const pluginServers = pluginMcpServersFor(plugins, services.secrets, mcpEnablement);
  const mergedMcp = mergeDeclaredMcpServers({
    bundled: browserMcp,
    plugin: pluginServers,
    project: project?.mcpServers ?? {},
    config: configMcp,
  });
  // By identity, before anything copies the entries: a project that declares
  // its own `playwright` has shadowed the bundled one, and its `location`
  // (not `browser.location`) is the one that applies.
  const bundledMcp = new Set(Object.keys(browserMcp).filter((n) => mergedMcp[n] === browserMcp[n]));
  const pluginMcp = new Set(Object.keys(pluginServers).filter((n) => mergedMcp[n] === pluginServers[n]));
  const declaredMcp = expandSecretsInMcpServers(
    serversForMode(session, applyMcpEnablement(mergedMcp, mcpEnablement)),
    // Filled in HERE, at the hand-off to the runtime, and nowhere upstream:
    // the config and project record carry the placeholder because they are
    // persisted and broadcast.
    projectId ? services.secrets?.resolverFor(projectId) : undefined,
  );
  const { servers: externalMcp, placed } = await resolveAndPlaceMcpServers({
    session,
    project,
    cwd,
    ports,
    services,
    declared: declaredMcp,
    bundled: bundledMcp,
    browserConfig,
  });
  // The bundled browsers a human could actually be handed: still Dispatch's
  // own (not shadowed by a project server of the same name), switched on,
  // given a preview port (`browser.preview`, a CDP engine), and running on
  // THIS machine — a placed one's browser is out of the preview's reach.
  // Empty -> `request_browser_takeover` is not offered, so a backend-only
  // project pays no context for it.
  const placedNames = new Set(placed.map((p) => p.name));
  const browserCfg = browserConfig ?? BrowserMcpConfigSchema.parse({});
  const takeoverServers = [...bundledMcp].filter(
    (name) =>
      isBrowserMcpServer(name) &&
      name in declaredMcp &&
      !placedNames.has(name) &&
      browserPreviewEnabled(name, browserCfg),
  ) as BrowserMcpServer[];
  return { configMcp, browserMcp, pluginMcp, externalMcp, takeoverServers, placed };
}

/**
 * Enabled servers as the runtime is handed them: filled in for this chat's
 * directory and ports, then replaced by the relay shim where they run on
 * another machine.
 *
 * One function for session start and `refreshMcpServers`. The refresh used to
 * resolve on its own and skip placement, so rotating a secret handed the
 * runtime a relayed server's bare command and it started on THIS machine.
 */
export async function resolveAndPlaceMcpServers(input: {
  session: LiveSession;
  project: Project | null;
  cwd: string | undefined;
  ports: McpPortLeaseService;
  services: Pick<SessionServices, "store" | "mcpPlacement" | "terminalBackends" | "ownerEnv">;
  declared: Record<string, McpServerConfig>;
  /** Names in `declared` whose entry is still Dispatch's own browser server. */
  bundled: ReadonlySet<string>;
  browserConfig: BrowserMcpConfig | undefined;
}): Promise<{ servers: Record<string, McpServerConfig>; placed: PlacedMcpServer[] }> {
  const { session, project, cwd, ports, services, declared, bundled, browserConfig } = input;
  const { projectId } = session;
  const resolved =
    projectId && cwd
      ? await resolveMcpServers(
          declared,
          {
            projectId,
            cwd,
            repoRoot: project?.repoPath ?? cwd,
            chatId: session.chatId,
            branch: session.worktreeCwd ? basename(session.worktreeCwd) : undefined,
          },
          ports,
        )
      : declared;
  // Placement (E7): a stdio server set to run on another machine is handed
  // to the runtime as the relay shim instead. Decided per session, like the
  // rest of `mcpServers`: a changed location applies to the next session, or
  // when that server's definition is refreshed.
  const placement =
    services.mcpPlacement && cwd
      ? await placeMcpServers(services, session, { cwd, servers: resolved, declared, bundled, browserConfig })
      : undefined;
  // After placement, so a tag goes on the process that runs here (the relay
  // shim) and is never sent to another machine.
  const servers = Object.fromEntries(
    Object.entries(placement?.servers ?? resolved).map(([name, config]) => [
      name,
      tagged(config, services.ownerEnv?.(session.chatId, `mcp:${name}`)),
    ]),
  );
  return { servers, placed: placement?.placed ?? [] };
}

/** A stdio server with its owner tag. The others have no process of their own here. */
function tagged(config: McpServerConfig, tag: Record<string, string> | undefined): McpServerConfig {
  if (!tag || !Object.keys(tag).length || !("command" in config) || !config.command) return config;
  return { ...config, env: { ...config.env, ...tag } };
}

/** Every server a session is handed, as "show sent context" lists them. */
export function sentMcpServers(
  mcp: Pick<SessionMcp, "browserMcp" | "pluginMcp" | "externalMcp">,
  /** Names the project itself declared (see `leadWithToolMap`). */
  configuredNames: ReadonlySet<string>,
  /** Dispatch's own servers, by name. */
  managerServers: readonly string[],
): SentContextMcpServer[] {
  return [
    ...Object.entries(mcp.externalMcp).map(
      ([name, cfg]): SentContextMcpServer => ({
        name,
        // The plugin first: one may bring its own `playwright` over the bundled one.
        origin: mcp.pluginMcp.has(name)
          ? "plugin"
          : name in mcp.browserMcp && !configuredNames.has(name) ? "bundled" : "project",
        // The transport only. Command lines, URLs and headers carry expanded
        // secrets by this point, and the row is persisted and broadcast.
        transport: mcpTransportOf(cfg),
      }),
    ),
    // In-process as built; `startHarnessSession` rewrites these to what the
    // runtime was actually handed (HTTP, or nothing without a grant).
    ...managerServers.map(
      (name): SentContextMcpServer => ({ name, origin: "dispatch", transport: "in-process" }),
    ),
  ];
}

/**
 * The plugin MCP servers ONE session gets, with secrets filled in — the
 * hand-off moment, as for project servers. `${secret:NAME}` resolves through
 * the GLOBAL store only (plugins are global; a project secret is a project's)
 * and only for names the plugin's manifest lists; a refused name is logged
 * once per server so the gap is findable.
 */
export function pluginMcpServersFor(
  plugins: BrokerPluginContributions | undefined,
  secrets: SecretsService | undefined,
  layers: McpEnablementLayers,
): Record<string, McpServerConfig> {
  const declarations = plugins?.mcpServers() ?? [];
  if (!declarations.length) return {};
  return selectPluginMcpServers(
    declarations,
    layers,
    secrets?.resolverFor(undefined),
    (plugin, server, name) =>
      log.warn("a plugin MCP server references a secret its manifest does not list; expanded to empty",
        { plugin, server, name }),
  );
}

/** See `placeSessionMcpServers`. Never throws: a failure leaves every server local, and says so in the log. */
async function placeMcpServers(
  services: Pick<SessionServices, "store" | "mcpPlacement" | "terminalBackends">,
  session: LiveSession,
  mcp: Pick<
    Parameters<typeof placeSessionMcpServers>[0],
    "cwd" | "servers" | "declared" | "bundled" | "browserConfig"
  >,
): Promise<ReturnType<typeof placeSessionMcpServers> | undefined> {
  const placement = services.mcpPlacement;
  const backends = services.terminalBackends;
  if (!placement) return undefined;
  try {
    const chat = await services.store.chatOrNull(session.chatId);
    return placeSessionMcpServers({
      ...mcp,
      chatId: session.chatId,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      ...(session.worktreeCwd ? { worktreePath: session.worktreeCwd } : {}),
      chatOverrides: chat?.mcpLocations,
      terminalDefault:
        backends?.defaultBackendOf?.({
          terminalBackend: chat?.terminalBackend,
          projectId: session.projectId,
        }) ?? "local",
      canHostProcesses: (id) => backends?.canHostProcesses?.(id) ?? false,
      place: (id, spec) => placement.place(id, spec),
      socketPath: placement.socketPath,
      labelOf: (id) => backends?.labelOf?.(id),
      onUnplaceable: (name, reason) =>
        log.warn("MCP server stays local", { chatId: session.chatId, server: name, reason }),
    });
  } catch (err) {
    log.warn("MCP placement failed; every server stays local", { chatId: session.chatId, err });
    return undefined;
  }
}
