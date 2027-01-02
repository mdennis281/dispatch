/**
 * The MCP catalog of one project: every server its agents can call, Dispatch's
 * own included, with who decided that each is on or off.
 *
 * The external probe SPAWNS a subprocess / opens a socket per server, so the
 * assembled catalog is remembered for a short while — repeatedly opening the
 * view doesn't re-spawn every configured server. `fresh` goes past that, and a
 * pin forgets it, since the whole point of the write is that the next read says
 * something different.
 *
 * What is on or off is WRITTEN in mcp-pins.ts; how one server is described is
 * mcp-catalog.ts.
 */
import {
  BROWSER_MCP_SERVERS,
  BrowserMcpConfigSchema,
  browserPreviewEnabled,
  harnessEnablementLayers,
  resolveWorkflow,
  type McpCatalog,
  type McpEnablementLayers,
  type McpServerConfig,
  type Project,
  type SubApp,
} from "@dispatch/shared";
import { projectOr404 } from "../../http/lookups.js";
import { selectPluginMcpServers } from "../../plugins/contributions.js";
import type { Services } from "../container.js";
import { resolveMcpServers } from "../mcp-session.js";
import { expandSecretsInMcpServers } from "../secrets.js";
import {
  buildBrowserMcpServers,
  browserServerDefault,
  browserServerDefaultReason,
  effectiveSubApps,
} from "./browser-mcp.js";
import type { ManagerToolBinding } from "./manager-mcp.js";
import { buildProjectMcpCatalog, type BundledCatalogServer, type PluginCatalogServer } from "./mcp-catalog.js";
import { pinMcpServer, type McpPin } from "./mcp-pins.js";

/** How long an assembled catalog is reused before a re-probe. */
const CACHE_TTL_MS = 15_000;

/** The runtime a catalog is asked about: "what would a goose chat on qwen get?" */
export interface McpRuntime {
  harness: string;
  model?: string;
}

export type McpCatalogDeps = Pick<
  Services,
  | "store" | "projectConfig" | "secrets" | "broker" | "plugins" | "github" | "sshKeys" | "issues" | "artifacts"
  | "terminals" | "memory" | "runner" | "worktrees" | "inspect" | "chatMessenger" | "authored"
>;

export class ProjectMcpCatalog {
  private readonly cache = new Map<string, { at: number; catalog: McpCatalog }>();

  constructor(private readonly services: McpCatalogDeps) {}

  /** The catalog, remembered or not, as `runtime` sees it when one is named. */
  async read(projectId: string, runtime?: McpRuntime, fresh = false): Promise<McpCatalog> {
    const now = Date.now();
    // The cache key carries the runtime. Without it the first request to ask
    // "what would goose get?" would answer every later plain one from the same
    // entry, and the project view would show a surface trimmed for a runtime
    // nobody selected.
    const key = this.keyOf(projectId, runtime);
    const hit = this.cache.get(key);
    if (!fresh && hit && now - hit.at < CACHE_TTL_MS) return hit.catalog;

    const catalog = await assembleCatalog(this.services, projectId, runtime);
    this.cache.set(key, { at: now, catalog });
    return catalog;
  }

  /** Pin one server on or off, or clear its pin, and answer with the catalog that makes. */
  async pin(projectId: string, name: string, pin: McpPin): Promise<McpCatalog> {
    await pinMcpServer(this.services, await projectOr404(this.services.store, projectId), name, pin);
    this.forget(projectId);
    // Rebuilt AS THE RUNTIME THAT WAS JUST PINNED, not unscoped. The client
    // stores this response straight into its catalog, so an unscoped rebuild
    // would come back with the runtime layers absent and the switch the user
    // just flipped would visibly snap back to "inherited" until the next load.
    const runtime = "harness" in pin ? { harness: pin.harness, ...(pin.model ? { model: pin.model } : {}) } : undefined;
    const catalog = await assembleCatalog(this.services, projectId, runtime);
    this.cache.set(this.keyOf(projectId, runtime), { at: Date.now(), catalog });
    return catalog;
  }

  /**
   * The cache key for one project, optionally AS a runtime sees it.
   *
   * A plain project id for the unscoped view, so the common case stays a bare
   * string; a JSON tuple once a runtime is named, because a model id may
   * contain anything and a hand-rolled separator would let two different pairs
   * collide on one entry.
   */
  private keyOf(projectId: string, runtime?: McpRuntime): string {
    return runtime
      ? JSON.stringify(["mcp", projectId, runtime.harness, runtime.model ?? null])
      : projectId;
  }

  /**
   * Drop EVERY cached catalog for a project — the plain one and every
   * runtime-keyed one.
   *
   * A write at any scope can change what a runtime-scoped view resolves to (an
   * app pin is a layer under the runtime ones), so invalidating only the plain
   * key left every runtime view serving the pre-write answer for the rest of
   * the TTL.
   */
  private forget(projectId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key === projectId || key.startsWith(`["mcp",${JSON.stringify(projectId)},`)) {
        this.cache.delete(key);
      }
    }
  }
}

/**
 * The bundled browser servers as catalog inputs — ALL of them, switched off or
 * not, because a toggle you can't see is a toggle you can't undo. Their
 * enablement is resolved downstream; what's computed here is the DEFAULT each
 * would have with neither layer pinning it, i.e. what `browser:` alone says.
 */
function bundledServers(
  services: McpCatalogDeps,
  projectId: string,
  apps: readonly SubApp[],
): BundledCatalogServer[] {
  const browserConfig = services.projectConfig?.getBrowserConfig?.(projectId);
  const unavailable = new Map<string, string>();
  const built = buildBrowserMcpServers({
    config: browserConfig,
    // Every one of them: the catalog describes what COULD run here, and the
    // toggle beside a disabled row is how it starts running.
    servers: BROWSER_MCP_SERVERS,
    // Unfronted, because this config is shown and probed rather than run. A
    // catalog row describing the lazy shim's argv would be describing the
    // shim, and a probe answered from its cached manifest would be reporting
    // what the server said last time rather than what it says now.
    eager: true,
    onUnavailable: (name, pkg) =>
      unavailable.set(name, `${pkg} is not installed — reinstall Dispatch's dependencies.`),
  });
  return BROWSER_MCP_SERVERS.map((name) => ({
    name,
    config: (built[name] ?? {}) as McpServerConfig,
    byDefault: browserServerDefault(name, browserConfig, apps),
    defaultReason: browserServerDefaultReason(browserConfig, apps),
    ...(unavailable.has(name) ? { unavailable: unavailable.get(name)! } : {}),
  }));
}

/**
 * The enablement layers for one project, optionally AS A GIVEN RUNTIME sees
 * them.
 *
 * The catalog is project-scoped and a project has no single provider, so the
 * runtime layers only apply when the caller names one — that is how the view
 * answers "what would a goose chat on qwen3-coder actually get?" without
 * inventing a runtime for the plain project view.
 */
async function enablementLayers(
  services: McpCatalogDeps,
  projectId: string,
  runtime?: McpRuntime,
): Promise<McpEnablementLayers> {
  const settings = await services.store.settingsOrNull();
  return {
    app: settings?.mcpEnabled,
    project: services.projectConfig?.getMcpEnabled?.(projectId),
    ...(runtime?.harness
      ? harnessEnablementLayers(settings?.mcpEnabledFor, runtime.harness, runtime.model)
      : {}),
  };
}

/**
 * Which of Dispatch's own tools the project gets.
 *
 * terminal/memory/github are all wired in production, so their manager
 * tools show as available; a missing binding flips the tool to unavailable.
 *
 * Typed as the COMPLETE record rather than the partial the builder takes:
 * an omitted key reads as `false`, so a gate added to `MANAGER_TOOL_GATE`
 * without a line here would silently report a working tool as unavailable
 * — which is exactly how `worktree`/`chat_find`/`chat_read`/`project_info`
 * came to show an "unavailable" chip while every session could call them.
 * Spelling the record out makes that a compile error instead.
 */
function toolBindings(
  services: McpCatalogDeps,
  project: Project,
  subApps: readonly SubApp[],
): Record<ManagerToolBinding, boolean> {
  const browserConfig = services.projectConfig?.getBrowserConfig?.(project.id);
  return {
    github: !!services.github,
    secrets: !!services.secrets,
    // Bound per chat only when the chat has a project (see the broker's mount).
    ssh: !!services.sshKeys,
    issues: !!services.issues,
    artifacts: !!services.artifacts,
    terminals: !!services.terminals,
    memory: !!services.memory,
    runner: !!services.runner,
    // Worktrees and cross-chat inspection are constructed unconditionally by
    // the container, and the broker binds both for every session — so they
    // are available wherever this catalog is viewable at all.
    worktrees: !!services.worktrees,
    inspect: !!services.inspect,
    // `project_create` is bound by the broker for every session — the
    // container always hands it the route's own create.
    projects: true,
    // All attached by the container, for every session in a project.
    wakes: true,
    schedules: true,
    resources: true,
    // `chat_summarize` is bound on the integration mount only — a session
    // reads another chat with chat_read and summarizes it itself.
    summary: false,
    // `chat_stop` likewise: a session interrupts a peer with chat_send.
    control: false,
    // `persona_list` likewise: a session reads personas with config_list,
    // and its own project's config dir is already in reach.
    personas: false,
    // `events_poll` likewise: a session hears about its own children through
    // completion notices, and a cursor would not survive its compaction.
    events: false,
    // `chat_tree` likewise: a session's sidebar already draws the nesting.
    chatTree: false,
    // `chat_archive` likewise: a session has its human and the sidebar.
    archive: false,
    // The attention tools likewise: a session's human sees the queue itself.
    attention: false,
    // Same story for cross-chat messaging: one messenger, constructed by the
    // container and bound by the broker for every session.
    messaging: !!services.chatMessenger,
    // `approve_pr` exists only where the project opted into auto-merge —
    // the same condition the broker binds on, so the catalog shows the
    // tool as unavailable on every project that hasn't turned it on.
    prApproval: !!services.github && resolveWorkflow(project).autoMerge === "on-green",
    // …and `create_pr` exists wherever change ships through a PR, which is
    // the same condition the broker binds on AND the same one under which
    // the trunk guard refuses a raw `gh pr create`.
    prCreate: !!services.github && resolveWorkflow(project).requirePr,
    // `spawn_chat` is wired for every session in production (the container
    // sets the broker's spawn hook unconditionally) — what varies is
    // whether the human is ASKED, not whether the tool exists.
    chats: !!services.broker.spawnChat,
    // The MCP-config tools only need the project's repo path, which every
    // project has — so they're offered wherever the catalog is viewable.
    mcpConfig: !!project.repoPath,
    // Authoring instructions/skills. Bound for every session the container
    // built the service for — the `global` scope exists with or without a
    // project, so unlike `mcpConfig` this doesn't need a repo path.
    authoring: !!services.authored,
    // Prewarm exists wherever the broker could build one, which needs the
    // project config that names each server's `prewarm` command.
    prewarm: !!services.broker.mcpPrewarm,
    // `request_exemption` exists only where a guard actually REFUSES
    // things — the same condition the broker binds on. On `warn`/`off`
    // nothing is blocked, so there is nothing to ask to have lifted.
    exemptions: resolveWorkflow(project).guard === "deny",
    // `request_browser_takeover`: a bundled browser this project gets by
    // default that also has a preview port. The session binds on the
    // servers it actually got; this is the project-level approximation.
    browser: BROWSER_MCP_SERVERS.some(
      (name) =>
        browserServerDefault(name, browserConfig, subApps) &&
        browserPreviewEnabled(name, browserConfig ?? BrowserMcpConfigSchema.parse({})),
    ),
  };
}

async function assembleCatalog(
  services: McpCatalogDeps,
  projectId: string,
  runtime?: McpRuntime,
): Promise<McpCatalog> {
  const project = await projectOr404(services.store, projectId);

  // The effective set a session gets: the `.data` record layered with the
  // repo's `.dispatch/` config-sourced servers (config wins per-name),
  // mirroring the broker's `buildOptions` merge — so a config-declared server
  // shows up here with its live probe status.
  // Resolved the same way a session resolves them, against the PRIMARY
  // checkout — this catalog is project-scoped, so the primary is the only
  // checkout it can honestly describe. Without resolving, a server whose
  // port is written `{mcpPort}` would be probed with the placeholder still
  // in its env and report a startup failure that no session would ever hit.
  // Secrets filled in for the PROBE only — the catalog strips env/headers from
  // what it returns, and the config it reads keeps the placeholders.
  const mcpServers = await resolveMcpServers(
    expandSecretsInMcpServers(
      {
        ...(project.mcpServers ?? {}),
        ...services.projectConfig.getMcpServers(project.id),
      },
      services.secrets?.resolverFor(project.id),
    ),
    {
      projectId: project.id,
      cwd: project.repoPath,
      repoRoot: project.repoPath,
      branch: project.defaultBranch ?? "main",
    },
    services.broker.mcpPorts,
  );
  // Config-first for the same reason the broker is: a live manifest edit that
  // added a sub-app should move the browser auto-gate on the next READ, not
  // only after the store re-syncs. See `effectiveSubApps` for why the fallback
  // is on empty rather than on nullish.
  const subApps = effectiveSubApps(
    services.projectConfig?.getSubApps?.(project.id),
    project.subApps,
  );
  // Plugin servers, secrets filled in for the PROBE only (as above) and only
  // for the names each plugin's manifest lists — the same selector the
  // broker hands a session through, minus the enablement filter: the catalog
  // lists a switched-off server, so every declaration is passed and
  // `buildSpawnableEntry` resolves its toggle like any other row.
  const pluginLookup = services.secrets?.resolverFor(undefined);
  const plugins = (services.plugins?.mcpServers() ?? []).map(
    (decl): PluginCatalogServer => ({
      name: decl.name,
      pluginId: decl.pluginId,
      config: selectPluginMcpServers([{ ...decl, byDefault: true }], undefined, pluginLookup)[decl.name]!,
      byDefault: decl.byDefault,
      defaultReason: decl.defaultReason,
    }),
  );
  return buildProjectMcpCatalog(project, {
    bindings: toolBindings(services, project, subApps),
    mcpServers,
    bundled: bundledServers(services, project.id, subApps),
    plugins,
    enablement: await enablementLayers(services, project.id, runtime),
  });
}
