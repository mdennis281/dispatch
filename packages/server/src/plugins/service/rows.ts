/** What `GET /api/plugins` says about a plugin: the owner's view of one record. */
import { clientUrl } from "./client-files.js";
import { basename } from "node:path";
import {
  DEFAULT_PLUGIN_AUTO_UPDATE,
  grantedPluginCapabilities,
  ignoredOptionalCapabilitiesNote,
  optionalPluginCapabilities,
  type PluginInfo,
} from "@dispatch/shared";
import type { PluginCleanupQueue } from "../cleanup.js";
import type { PluginContextDeps } from "../context.js";
import { withoutCredentials } from "../manifest.js";
import { pluginOAuthManifestView } from "../oauth.js";
import type { PluginDependencies } from "./dependencies.js";
import { originOf, statusOf, type PluginRecord } from "./record.js";

export interface PluginRowsDeps {
  ctxDeps: Pick<PluginContextDeps, "pluginOAuth" | "tools">;
  dependencies: Pick<PluginDependencies, "dependencyInfo" | "resolution">;
  cleanups: Pick<PluginCleanupQueue, "summary"> | undefined;
}

/**
 * The row of a plugin whose files are gone and whose uninstall has yet to finish.
 * It offers nothing: no capability a key could be granted for, no source an update
 * could be fetched from. It reads nothing either, because a locked database is one
 * of the reasons to be here, and the row has to be there while it is locked.
 */
function uninstalledRow(rec: PluginRecord, error: string): PluginInfo {
  const m = rec.manifest;
  return {
    id: rec.id,
    name: m?.name ?? rec.id,
    ...(m?.version ? { version: m.version } : {}),
    ...(m?.description ? { description: m.description } : {}),
    dir: rec.dir,
    status: "uninstalled",
    error,
    enabled: false,
    capabilities: [],
    hasServer: false,
    settings: {},
    origin: "unknown",
  };
}

export class PluginRows {
  constructor(private readonly deps: PluginRowsDeps) {}

  info(rec: PluginRecord): PluginInfo {
    if (rec.uninstallFailed?.folderGone) return uninstalledRow(rec, rec.uninstallFailed.error);
    const m = rec.manifest;
    const error =
      rec.uninstallFailed?.error ??
      (rec.phase === "error" ? rec.activationError : rec.phase === "blocked" ? rec.blockedReason : rec.error);
    const oauthView = m ? pluginOAuthManifestView(m) : undefined;
    const oauth = oauthView && this.deps.ctxDeps.pluginOAuth ? this.deps.ctxDeps.pluginOAuth.status(rec.id, oauthView) : undefined;
    const pendingCleanups = this.deps.cleanups?.summary(rec.id);
    const check = rec.settingsCheck;
    const settingsErrors = check?.ok ? check.check(rec.settings).map((e) => e.message) : [];
    const optional = optionalPluginCapabilities(m);
    const ignoredNote = ignoredOptionalCapabilitiesNote(optional.ignored);
    const dependencies = this.deps.dependencies.dependencyInfo(rec);
    const dependents = this.deps.dependencies.resolution.dependents.get(rec.id) ?? [];
    const provides = Object.entries(m?.provides ?? {}).flatMap(([name, majors]) => majors.map((n) => `${name}@${n}`));
    const warnings = [
      ...(ignoredNote ? [ignoredNote] : []),
      ...rec.contributions.warnings,
      // Said on the row, because the alternative is a schema that looks enforced and is not.
      ...(check && !check.ok ? [`settings schema is not enforced (${check.reason}) — saves are stored unchecked`] : []),
    ];
    return {
      id: rec.id,
      name: m?.name ?? rec.id,
      ...(m?.version ? { version: m.version } : {}),
      ...(m?.description ? { description: m.description } : {}),
      dir: rec.dir,
      ...(rec.builtin ? { builtin: true } : {}),
      status: statusOf(rec),
      ...(error ? { error } : {}),
      enabled: rec.enabled,
      ...(rec.needsRestart ? { needsRestart: true } : {}),
      ...(rec.filesReplaced && rec.phase === "active"
        ? { updateReady: { ...(rec.installedManifest?.version ? { version: rec.installedManifest.version } : {}) } }
        : {}),
      ...(rec.updateError ? { updateError: rec.updateError } : {}),
      ...(rec.updateErrorSha ? { updateErrorSha: rec.updateErrorSha } : {}),
      capabilities: grantedPluginCapabilities(m),
      ...(optional.granted.length ? { optionalCapabilities: optional.granted } : {}),
      hasServer: !!m?.server, tools: this.deps.ctxDeps.tools?.list(rec.id),
      // The ENTRY MODULE's URL, not the directory's: the SPA `import()`s this
      // string as-is, and the file's name is the manifest's to choose
      // (`client/main.js` is as valid as `client/index.js`).
      // Not advertised while the files on disk are newer than the loaded code
      // (see `filesReplaced`): the loader would import a bundle that 404s.
      ...(m?.client && !rec.filesReplaced ? { clientUrl: clientUrl(rec.id, basename(m.client), rec.clientVersion) } : {}),
      ...(rec.settingsSchema !== undefined ? { settingsSchema: rec.settingsSchema } : {}),
      settings: rec.settings,
      ...(settingsErrors.length ? { settingsErrors } : {}),
      ...(m?.secrets ? { secrets: m.secrets } : {}),
      ...(oauth?.length ? { oauth } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(pendingCleanups ? { pendingCleanups } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      ...(dependents.length ? { dependents } : {}),
      ...(provides.length ? { provides } : {}),
      origin: originOf(rec),
      // Served to every signed-in user and drawn on the row, so a token
      // someone put in a clone URL (the CLI strips it; a hand-edited config
      // may not) never leaves the server.
      ...(rec.source && !rec.linked
        ? {
            source:
              rec.source.type === "git"
                ? { ...rec.source, url: withoutCredentials(rec.source.url), cloneUrl: withoutCredentials(rec.source.cloneUrl) }
                : rec.source,
          }
        : {}),
      ...(originOf(rec) === "url" ? { autoUpdate: rec.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE } : {}),
    };
  }
}
