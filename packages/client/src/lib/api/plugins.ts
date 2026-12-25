/** Plugins, the catalogs they come from, and MCP servers. */
import type {
  PluginInfo,
  PluginInstance,
  PluginCatalog,
  PluginCatalogsStatus,
  PluginInspectResult,
  PluginInspection,
  PluginAutoUpdate,
  PluginUpdateStatus,
  PluginInstallResult,
  PluginOAuthConnectResult,
  PluginUninstallPreview,
  PluginUninstallResult,
  PluginUpdateCheck,
  PluginUpdateResult,
  McpCatalog,
  McpEnablementScope,
} from "@dispatch/shared";
import { get, post, put, patch, del, qs } from "./http.js";

/* plugins — Settings → Plugins. Targeted patches; never a settings-draft write. */
export const plugins = {
  list: () => get<PluginInfo[]>("/api/plugins"),
  /** Which instance this is, the one `ctx.instance` describes. */
  instance: () => get<PluginInstance>("/api/plugins/instance"),
  setEnabled: (id: string, enabled: boolean) =>
    put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/enabled`, { enabled }),
  setSettings: (id: string, settings: Record<string, unknown>) =>
    put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/settings`, { settings }),
  /**
   * Merge-patch: only these keys move; `null` (or `undefined`, which JSON
   * cannot carry, so it is sent as `null`) removes one. What the form saves
   * with, so a key the plugin wrote while the form was open survives.
   */
  patchSettings: (id: string, changes: Record<string, unknown>) =>
    patch<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/settings`, {
      patch: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v === undefined ? null : v])),
    }),
  /** Open the plugin's directory in the file manager of the machine Dispatch runs on. */
  reveal: (id: string) => post<{ ok: boolean; dir: string }>(`/api/plugins/${encodeURIComponent(id)}/reveal`),
  retryCleanups: (id: string) => post<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/cleanups/retry`),
  discardCleanups: (id: string) => del<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/cleanups`),
  /** Start the host-run OAuth round trip for one of the plugin's declared clients; navigate to the URL. */
  oauthConnect: (id: string, name: string) =>
    post<PluginOAuthConnectResult>(`/api/plugins/${encodeURIComponent(id)}/oauth/${encodeURIComponent(name)}/connect`),
  /** Forget the stored tokens for one client. Returns the refreshed row. */
  oauthDisconnect: (id: string, name: string) =>
    del<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/oauth/${encodeURIComponent(name)}`),
  /** Read a plugin at a git URL — manifest, README, static scan — without running any of it. Owner only. */
  /** Or, when the URL holds several plugins, a collection report with one full report per plugin. */
  inspect: (url: string) => post<PluginInspectResult>("/api/plugins/inspect", { url }),
  /**
   * Install exactly the inspected `sha`. `replace` confirms overwriting an installed copy; `subdir`
   * picks one plugin of a collection (its report's `source.subdir`). `allowBreaking` is the owner's
   * typed confirmation that a replace may break the installed plugins its report's `breaks` names.
   * Owner only.
   */
  install: (url: string, sha: string, replace = false, subdir?: string, allowBreaking = false) =>
    post<PluginInstallResult & { plugin?: PluginInfo }>("/api/plugins/install", {
      url,
      sha,
      replace,
      ...(subdir !== undefined ? { subdir } : {}),
      ...(allowBreaking ? { allowBreaking: true } : {}),
    }),
  /** Resolve the recorded source against its remote; when newer, the target's report and its diff. Owner only. */
  checkUpdate: (id: string) => post<PluginUpdateCheck>(`/api/plugins/${encodeURIComponent(id)}/check-update`),
  /**
   * Install the target `checkUpdate` showed. Refused (409) if the ref moved since, or if it breaks
   * an installed plugin using it and `allowBreaking` (the typed confirmation) is not set. Owner only.
   */
  update: (id: string, sha: string, allowBreaking = false) =>
    post<PluginUpdateResult>(`/api/plugins/${encodeURIComponent(id)}/update`, { sha, ...(allowBreaking ? { allowBreaking: true } : {}) }),
  /** What the background update check does with this plugin: off, notify, or auto (safe updates only). Owner only. */
  setAutoUpdate: (id: string, policy: PluginAutoUpdate) =>
    put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/auto-update`, { policy }),
  /** The background check's latest answers and what it auto-installed since boot. Owner only. */
  updates: () => get<PluginUpdateStatus>("/api/plugins/updates"),
  /** Exactly what Uninstall would remove — for the confirm dialog. Owner only. */
  uninstallPreview: (id: string) => get<PluginUninstallPreview>(`/api/plugins/${encodeURIComponent(id)}/uninstall`),
  /** Remove it; `purge` also deletes its settings, kv, secrets and OAuth tokens. Owner only. */
  uninstall: (id: string, purge: boolean) =>
    post<PluginUninstallResult>(`/api/plugins/${encodeURIComponent(id)}/uninstall`, { purge }),
};

/*
 * pluginCatalogs — repositories Settings → Plugins lists plugins from, the
 * built-in one included. Served from the server's cache; Refresh re-reads.
 * Owner only.
 */
export const pluginCatalogs = {
  list: () => get<PluginCatalogsStatus>("/api/plugin-catalogs"),
  /** Refused unless the URL holds at least one plugin — the server reads it before saving. */
  add: (url: string, label?: string) =>
    post<PluginCatalog>("/api/plugin-catalogs", { url, ...(label ? { label } : {}) }),
  remove: (id: string) => del<{ ok: boolean }>(`/api/plugin-catalogs/${encodeURIComponent(id)}`),
  setEnabled: (id: string, enabled: boolean) =>
    put<PluginCatalog>(`/api/plugin-catalogs/${encodeURIComponent(id)}/enabled`, { enabled }),
  refresh: (id: string) => post<PluginCatalog>(`/api/plugin-catalogs/${encodeURIComponent(id)}/refresh`),
  refreshAll: () => post<PluginCatalogsStatus>("/api/plugin-catalogs/refresh"),
  /** One listed plugin's full report — what Install installs, with its installed state as of now. */
  plugin: (id: string, subdir: string) =>
    get<PluginInspection>(`/api/plugin-catalogs/${encodeURIComponent(id)}/plugin?subdir=${encodeURIComponent(subdir)}`),
};

/* MCP catalog — every tool endpoint (custom manager + external) per project */
export const mcp = {
  catalog: (
    projectId: string,
    opts?: { fresh?: boolean; harness?: string; model?: string },
  ) =>
    get<McpCatalog>(
      `/api/projects/${projectId}/mcp${qs({
        fresh: opts?.fresh ? 1 : undefined,
        // Naming a runtime asks what THAT runtime would actually be handed —
        // the project view omits both and sees the surface with no runtime pin
        // applied.
        harness: opts?.harness,
        model: opts?.model,
      })}`,
    ),
  /**
   * Pin one server on/off at a scope, or `null` to clear the pin and inherit.
   * Returns the rebuilt catalog, so the switch settles on what the server
   * actually resolved rather than on what the click optimistically assumed.
   */
  setEnabled: (
    projectId: string,
    name: string,
    scope: McpEnablementScope,
    enabled: boolean | null,
    /** Required by the `harness` and `model` scopes; ignored by the others. */
    runtime?: { harness?: string; model?: string },
  ) =>
    put<McpCatalog>(`/api/projects/${projectId}/mcp/${encodeURIComponent(name)}/enabled`, {
      scope,
      enabled,
      ...(runtime?.harness ? { harness: runtime.harness } : {}),
      ...(runtime?.model ? { model: runtime.model } : {}),
    }),
};
