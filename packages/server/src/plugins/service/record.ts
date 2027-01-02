/** One plugin as the host tracks it, from discovery to uninstall. */
import type {
  CompiledSettingsSchema,
  PluginAutoUpdate,
  PluginExportFactory,
  PluginManifest,
  PluginModule,
  PluginOrigin,
  PluginSource,
  PluginStatus,
} from "@dispatch/shared";
import type { OwnedResources } from "../context.js";
import type { PluginContributions } from "../contributions.js";
import type { DiscoveredPlugin } from "../manifest.js";

/** Where a plugin is in its life, as the host tracks it. */
export type Phase =
  /** Valid and enabled, and about to be activated. */
  | "pending"
  | "activating"
  | "active"
  | "error"
  /** Deactivated, or never eligible (disabled / invalid / incompatible). */
  | "inactive"
  /**
   * Valid and enabled, but a REQUIRED dependency is not usable (missing, off,
   * failed, out of range, on a cycle) — never activated this process, or
   * deactivated because the plugin it needs went down. Its own phase, not a
   * flavour of `pending`: `activateAll` activates every `pending` record it
   * meets, and a blocked one must be skipped by construction, not by a check
   * someone can forget.
   */
  | "blocked";

export interface PluginRecord extends DiscoveredPlugin {
  enabled: boolean;
  /** Loaded from the shipped root, not `<configDir>/plugins/`. */
  builtin: boolean;
  phase: Phase;
  /** The `activate` failure, when `phase` is `error`. */
  activationError?: string;
  /** Why it is `blocked` — the dependency that is not there to use. */
  blockedReason?: string;
  /**
   * What is on disk is not what runs, and only a restart changes that: its files
   * were replaced while it ran, or an uninstall stopped it and could not delete them.
   */
  needsRestart: boolean;
  /**
   * An uninstall failed half way, and can be run again. The plugin is down.
   * It is still installed, unless `folderGone`: then its files are deleted, and
   * only something it left behind is not. `error` is what the row tells the
   * owner. `wasRunning` is for the answer of the run that finishes: that one
   * finds the plugin stopped, and yet it is what took it down.
   * `purge`: it was asked to delete the data too, so the next run does as well.
   */
  uninstallFailed?: { error: string; wasRunning: boolean; folderGone?: boolean; purge?: boolean };
  /**
   * Its directory was replaced under it by an install while its old code is
   * still loaded. The client bundle is NOT served from then on: the files on
   * disk are the new version, and a new client talking to the old in-memory
   * server half (old routes, old `ctx` behaviour) is a skew nobody tested.
   */
  filesReplaced?: boolean;
  settings: Record<string, unknown>;
  /** The manifest's settings schema, compiled once at discovery; absent when it declares none. */
  settingsCheck?: CompiledSettingsSchema;
  /** `AppSettings.plugins[id].source` — what install recorded; absent for hand-installed plugins. */
  source?: PluginSource;
  /** `AppSettings.plugins[id].autoUpdate`, as stored (unset = the default). */
  autoUpdate?: PluginAutoUpdate;
  module?: PluginModule;
  owned?: OwnedResources;
  /** `onShutdown` already ran for this activation — a later deactivate must not run it again. */
  shutDown?: boolean;
  /** Aborts the `reconcile` in flight when the plugin goes down under it. */
  reconcileAbort?: AbortController;
  /** The post-activation reconcile + cleanup retry, so tests (and nothing else) can wait for it. */
  reconciling?: Promise<void>;
  /** Of its browser files as they were when it was read. In their URL, see client-files.ts. */
  clientVersion?: string;
  /** Snapshot of the plugin's static contributions, read once at `load()`. */
  contributions: PluginContributions;
  /**
   * The manifest of the files an install put on disk while this one's old
   * code is still loaded (`filesReplaced`) — what {@link PluginService.dependencyNodes}
   * judges the next install against. The running code keeps `manifest`.
   */
  installedManifest?: PluginManifest;
  /** Why an update did not start, on the record of the version that was put back. */
  updateError?: string;
  /** It is being taken down for an update, and comes straight back. */
  goingForUpdate?: boolean;
  /** The commit that was. */
  updateErrorSha?: string;
  /** What it serves (`ctx.provides.serve`), by `name@major`. Accepted only while its `activate` runs. */
  exports?: Map<string, PluginExportFactory>;
  /** Its `activate` resolved: `exports` is final, and a declared export missing from it reads `not-served`. */
  exportsSealed?: boolean;
  /**
   * It is going down and its optional dependents have been told (`onLost`):
   * `ctx.dependencies.get` of it hands out nothing new from here on, though
   * the links already open stay open until its teardown is done.
   */
  withdrawing?: boolean;
  /** This activation's `ctx.dependencies.onLost` listeners, by provider id. */
  lostListeners?: Map<string, Set<() => unknown>>;
}

/** Nothing of it runs, and nothing is about to: it can be started, or started anew. */
export function isDown(rec: PluginRecord): boolean {
  return rec.phase === "inactive" || rec.phase === "error" || rec.phase === "blocked";
}

export function statusOf(rec: PluginRecord): PluginStatus {
  if (!rec.manifest) return "invalid";
  if (rec.incompatible) return "incompatible";
  if (!rec.enabled) return "disabled";
  if (rec.phase === "error") return "error";
  if (rec.phase === "blocked") return "blocked";
  if (rec.phase === "active") return "active";
  // `pending` is a window of milliseconds at boot. Down with its switch on is
  // what a failed uninstall leaves, and `needsRestart` says so.
  return rec.needsRestart ? "disabled" : "active";
}

/** See `PluginOriginSchema`. A link wins over a recorded source: what is on disk is the author's working tree. */
export function originOf(rec: PluginRecord): PluginOrigin {
  if (rec.builtin) return "builtin";
  if (rec.linked) return "linked";
  if (rec.source?.type === "git") return "url";
  if (rec.source?.type === "local") return "local";
  return "unknown";
}
