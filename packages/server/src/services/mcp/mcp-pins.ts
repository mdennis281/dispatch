/**
 * Switching an MCP server on or off, at one of the four places that is kept:
 *
 *   { scope: "app",     enabled: false }  → this install, every project
 *   { scope: "project", enabled: true  }  → committed to `.dispatch/project.yaml`
 *   { scope: "harness" | "model", … }     → this install, for one runtime
 *   { scope: …,         enabled: null  }  → clear the pin, inherit again
 *
 * Which pin wins is `resolveMcpEnablement` in `@dispatch/shared`.
 */
import { setServerEnabled } from "@dispatch/cli/core";
import { isAlwaysOnMcpServer, isGlobalProject, mcpEnablementKeys, type Project } from "@dispatch/shared";
import { ValidationError } from "../../http/validate.js";
import { configPathsFor } from "../config-location.js";
import type { Services } from "../container.js";
import { manifestFault, ProjectConfigError } from "../project-config-errors.js";

export type McpPin = { enabled: boolean | null } & (
  | { scope: "app" | "project" }
  | { scope: "harness"; harness: string; model?: string }
  | { scope: "model"; harness: string; model: string }
);

export async function pinMcpServer(
  { store, projectConfig }: Pick<Services, "store" | "projectConfig">,
  project: Project,
  name: string,
  pin: McpPin,
): Promise<void> {
  const { scope, enabled } = pin;
  // The reserved pseudo-project has no committed config and must not acquire
  // one. `scope: "project"` writes `.dispatch/project.yaml` under
  // `projectConfigDir(projectId)`, so for this id it would create
  // `projects/__global__/project.yaml` — whose MCP servers the broker then
  // attaches to global sessions, under tool names no fixed denylist covers.
  //
  // The `/config` routes are guarded by a hook keyed on their shared route
  // PATTERN; the pin route says `:projectId`, not `:id`, so the pattern did not
  // reach it. Review found that, and it is worth naming: a guard keyed on a
  // path only covers the paths someone remembered to spell the same way.
  //
  // Only the PROJECT scope. `app`/`harness`/`model` write install settings,
  // not this project's config dir, and a global chat looking at the MCP
  // catalogue is reading — the hazard is specifically creating the manifest.
  if (scope === "project" && isGlobalProject(project.id)) {
    throw new ValidationError(`"${project.id}" is the global chat and has no project config`);
  }
  // Refused rather than silently ignored: `manager` is how an agent writes this
  // very setting, and a request to switch it off is a misunderstanding worth
  // reporting back instead of a no-op the caller reads as success.
  if (isAlwaysOnMcpServer(name)) {
    throw new ValidationError(`"${name}" cannot be disabled`);
  }

  if (pin.scope === "harness" || pin.scope === "model") {
    // Keyed the same way the resolver reads them, through the same helper,
    // so a pin written here cannot end up under a key nothing consults.
    const [harnessKey, modelKey] = mcpEnablementKeys(pin.harness, pin.model);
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
      throw new ProjectConfigError(`this project has no writable config dir (repoPath: ${project.repoPath || "unset"})`);
    }
    await setServerEnabled(paths, name, enabled).catch((err: unknown) => { throw manifestFault("save", err); });
    // The config watcher would pick this up on its own, but only after
    // a debounce — and the catalog rebuilt below reads through the config
    // cache. Without this the response would report the value we just
    // replaced, and the switch would visibly snap back.
    await projectConfig.reload(project.id).catch(() => {});
  }
}
