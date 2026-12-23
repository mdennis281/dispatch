/**
 * MCP catalog endpoint — visualize every MCP tool a project's agents can call,
 * and switch any of them off.
 *
 *   GET /api/projects/:projectId/mcp[?fresh=1]        → McpCatalog
 *   PUT /api/projects/:projectId/mcp/:name/enabled    → McpCatalog
 *
 * The catalog returns the in-process "manager" server (its tools enumerated from
 * the same definitions the SDK registers), the BUNDLED servers Dispatch injects
 * on the project's behalf (the browser pair), and every external server on the
 * project's `mcpServers` config — each spawnable one probed over a short-timeout
 * `tools/list`. A bad server is reported `status:"error"`, never failing the
 * endpoint.
 *
 * The external probe SPAWNS a subprocess / opens a socket per server, so the
 * assembled catalog is cached per-project with a short TTL — repeatedly opening
 * the view doesn't re-spawn every configured server. `?fresh=1` bypasses the
 * cache (the UI's Refresh button), and a toggle write invalidates it, since the
 * whole point of the write is that the next read says something different.
 */
import type { FastifyInstance } from "fastify";
import { setServerEnabled } from "@dispatch/cli/core";
import type {
  McpCatalog,
  McpEnablementLayers,
  McpServerConfig,
  SubApp,
} from "@dispatch/shared";
import {
  BROWSER_MCP_SERVERS,
  BrowserMcpConfigSchema,
  browserPreviewEnabled,
  harnessEnablementLayers,
  isAlwaysOnMcpServer,
  isGlobalProject,
  mcpEnablementKeys,
  resolveWorkflow,
} from "@dispatch/shared";
import {
  buildProjectMcpCatalog,
  type BundledCatalogServer,
  type PluginCatalogServer,
} from "../services/mcp/mcp-catalog.js";
import { selectPluginMcpServers } from "../plugins/contributions.js";
import type { ManagerToolBinding } from "../services/mcp/manager-mcp.js";
import {
  buildBrowserMcpServers,
  browserServerDefault,
  browserServerDefaultReason,
  effectiveSubApps,
} from "../services/mcp/browser-mcp.js";

import { resolveMcpServers } from "../services/mcp-session.js";
import { expandSecretsInMcpServers } from "../services/secrets.js";
import { configPathsFor } from "../services/config-location.js";

/** How long an assembled catalog is reused before a re-probe. */
const CACHE_TTL_MS = 15_000;

export function registerMcpRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const services = app.services;
  const cache = new Map<string, { at: number; catalog: McpCatalog }>();

  /**
   * The cache key for one project, optionally AS a runtime sees it.
   *
   * A plain project id for the unscoped view, so the common case stays a bare
   * string; a JSON tuple once a runtime is named, because a model id may
   * contain anything and a hand-rolled separator would let two different pairs
   * collide on one entry.
   */
  function cacheKey(projectId: string, runtime?: { harness?: string; model?: string }): string {
    return runtime?.harness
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
  function dropCached(projectId: string): void {
    for (const key of [...cache.keys()]) {
      if (key === projectId || key.startsWith(`["mcp",${JSON.stringify(projectId)},`)) {
        cache.delete(key);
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
    projectId: string,
    runtime?: { harness?: string; model?: string },
  ): Promise<McpEnablementLayers> {
    const settings = await store.getSettings().catch(() => undefined);
    return {
      app: settings?.mcpEnabled,
      project: services.projectConfig?.getMcpEnabled?.(projectId),
      ...(runtime?.harness
        ? harnessEnablementLayers(settings?.mcpEnabledFor, runtime.harness, runtime.model)
        : {}),
    };
  }

  async function buildCatalog(
    projectId: string,
    runtime?: { harness?: string; model?: string },
  ): Promise<McpCatalog | null> {
    const project = await store.getProject(projectId).catch(() => null);
    if (!project) return null;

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
    const browserConfig = services.projectConfig?.getBrowserConfig?.(project.id);
    // terminal/memory/github are all wired in production, so their manager
    // tools show as available; a missing binding flips the tool to unavailable.
    //
    // Typed as the COMPLETE record rather than the partial the builder takes:
    // an omitted key reads as `false`, so a gate added to `MANAGER_TOOL_GATE`
    // without a line here would silently report a working tool as unavailable
    // — which is exactly how `worktree`/`chat_find`/`chat_read`/`project_info`
    // came to show an "unavailable" chip while every session could call them.
    // Spelling the record out makes that a compile error instead.
    const bindings: Record<ManagerToolBinding, boolean> = {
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
      bindings,
      mcpServers,
      bundled: bundledServers(project.id, subApps),
      plugins,
      enablement: await enablementLayers(project.id, runtime),
    });
  }

  app.get<{
    Params: { projectId: string };
    Querystring: { fresh?: string; harness?: string; model?: string };
  }>("/api/projects/:projectId/mcp", async (req, reply) => {
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    const now = Date.now();
    const { harness, model } = req.query;
    // The cache key carries the runtime. Without it the first request to ask
    // "what would goose get?" would answer every later plain one from the same
    // entry, and the project view would show a surface trimmed for a runtime
    // nobody selected.
    const key = cacheKey(req.params.projectId, harness ? { harness, model } : undefined);
    const hit = cache.get(key);
    if (!fresh && hit && now - hit.at < CACHE_TTL_MS) return hit.catalog;

    const catalog = await buildCatalog(
      req.params.projectId,
      harness ? { harness, ...(model ? { model } : {}) } : undefined,
    );
    if (!catalog) return reply.code(404).send({ error: "project not found" });
    cache.set(key, { at: now, catalog });
    return catalog;
  });

  /**
   * Pin one server on or off, at one of the two scopes.
   *
   *   { scope: "app",     enabled: false }  → this install, every project
   *   { scope: "project", enabled: true  }  → committed to `.dispatch/project.yaml`
   *   { scope: …,         enabled: null  }  → clear the pin, inherit again
   *
   * Returns the freshly rebuilt catalog rather than an ack: the write changes
   * which servers get probed, so the client would have to re-fetch immediately
   * anyway — and a toggle that flips back on the next poll because the two
   * round-trips raced is exactly the bug this avoids.
   */
  app.put<{
    Params: { projectId: string; name: string };
    Body: { scope?: string; enabled?: boolean | null; harness?: string; model?: string };
  }>("/api/projects/:projectId/mcp/:name/enabled", async (req, reply) => {
    const { projectId, name } = req.params;
    const project = await store.getProject(projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: "project not found" });

    const scope = req.body?.scope;
    // The reserved pseudo-project has no committed config and must not acquire
    // one. `scope: "project"` writes `.dispatch/project.yaml` under
    // `projectConfigDir(projectId)`, so for this id it would create
    // `projects/__global__/project.yaml` — whose MCP servers the broker then
    // attaches to global sessions, under tool names no fixed denylist covers.
    //
    // The `/config` routes are guarded by a hook keyed on their shared route
    // PATTERN; this route is `:projectId`, not `:id`, so the pattern did not
    // reach it. Review found that, and it is worth naming: a guard keyed on a
    // path only covers the paths someone remembered to spell the same way.
    //
    // Only the PROJECT scope. `app`/`harness`/`model` write install settings,
    // not this project's config dir, and a global chat looking at the MCP
    // catalogue is reading — the hazard is specifically creating the manifest.
    if (scope === "project" && isGlobalProject(projectId)) {
      return reply
        .code(400)
        .send({ error: `"${projectId}" is the global chat and has no project config` });
    }
    if (scope !== "app" && scope !== "project" && scope !== "harness" && scope !== "model") {
      return reply
        .code(400)
        .send({ error: 'scope must be "app", "project", "harness" or "model"' });
    }
    // A runtime scope is meaningless without the runtime it pins, and a `model`
    // scope needs both halves — `goose/` would key a record nothing reads.
    const harness = req.body?.harness;
    const model = req.body?.model;
    if ((scope === "harness" || scope === "model") && !harness) {
      return reply.code(400).send({ error: `scope "${scope}" requires a harness` });
    }
    if (scope === "model" && !model) {
      return reply.code(400).send({ error: 'scope "model" requires a model' });
    }
    const enabled = req.body?.enabled ?? null;
    if (enabled !== null && typeof enabled !== "boolean") {
      return reply.code(400).send({ error: "enabled must be true, false or null" });
    }
    // Refused rather than silently ignored: `manager` is how an agent writes this
    // very setting, and a request to switch it off is a misunderstanding worth
    // reporting back instead of a no-op the caller reads as success.
    if (isAlwaysOnMcpServer(name)) {
      return reply.code(400).send({ error: `"${name}" cannot be disabled` });
    }

    try {
      if (scope === "harness" || scope === "model") {
        // Keyed the same way the resolver reads them, through the same helper,
        // so a pin written here cannot end up under a key nothing consults.
        const [harnessKey, modelKey] = mcpEnablementKeys(harness!, model);
        const key = scope === "model" ? modelKey! : harnessKey!;
        const settings = await store.getSettings();
        const all = { ...(settings.mcpEnabledFor ?? {}) };
        const next = { ...(all[key] ?? {}) };
        if (enabled === null) delete next[name];
        else next[name] = enabled;
        // Drop the whole record when its last pin goes, so clearing a toggle
        // leaves no empty object behind for the next reader to interpret.
        if (Object.keys(next).length) all[key] = next;
        else delete all[key];
        await store.saveSettings({
          ...settings,
          ...(Object.keys(all).length ? { mcpEnabledFor: all } : { mcpEnabledFor: undefined }),
        });
      } else if (scope === "app") {
        const settings = await store.getSettings();
        const next = { ...(settings.mcpEnabled ?? {}) };
        if (enabled === null) delete next[name];
        else next[name] = enabled;
        // Targeted patch, NOT the full-replace PUT /api/settings takes: this
        // caller holds one toggle, not a complete settings draft, and sending a
        // partial one there would clear every field it didn't know about.
        await store.saveSettings({
          ...settings,
          ...(Object.keys(next).length ? { mcpEnabled: next } : { mcpEnabled: undefined }),
        });
      } else {
        // The project's RESOLVED config dir — its committed `.dispatch/`, or the
        // external one. Resolved rather than walked up from `repoPath` because
        // the walk can only find the former: an external project would get a
        // `.dispatch/` created in the working tree it asked to keep clean. When
        // it IS the repo's, it is the PRIMARY checkout's — committed config
        // edited in a throwaway worktree is discarded with it.
        const paths = configPathsFor(project, store.projectConfigDir(project.id));
        // Null means there is nowhere safe to write (a `repo` pin whose checkout
        // is missing). Refusing beats writing a manifest under the server's cwd.
        if (!paths) {
          return reply.code(400).send({
            error: `this project has no writable config dir (repoPath: ${
              project.repoPath || "unset"
            })`,
          });
        }
        await setServerEnabled(paths, name, enabled);
        // The config watcher would pick this up on its own, but only after
        // a debounce — and the catalog rebuilt below reads through the config
        // cache. Without this the response would report the value we just
        // replaced, and the switch would visibly snap back.
        await services.projectConfig.reload(projectId).catch(() => {});
      }
    } catch (err) {
      return reply
        .code(400)
        .send({ error: err instanceof Error ? err.message : String(err) });
    }

    dropCached(projectId);
    // Rebuilt AS THE RUNTIME THAT WAS JUST PINNED, not unscoped. The client
    // stores this response straight into its catalog, so an unscoped rebuild
    // would come back with the runtime layers absent and the switch the user
    // just flipped would visibly snap back to "inherited" until the next load.
    const runtime =
      scope === "harness" || scope === "model"
        ? { harness: harness!, ...(model ? { model } : {}) }
        : undefined;
    const catalog = await buildCatalog(projectId, runtime);
    if (!catalog) return reply.code(404).send({ error: "project not found" });
    cache.set(cacheKey(projectId, runtime), { at: Date.now(), catalog });
    return catalog;
  });
}
