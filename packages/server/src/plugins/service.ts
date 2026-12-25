/**
 * PluginService — the plugin host's lifecycle: discover, resolve enablement,
 * activate, run, deactivate. See docs/plugins.md → "Lifecycle".
 *
 * Three decisions here are the ones a later change is most likely to undo by
 * accident, so they get their reasons up front:
 *
 *   ACTIVATION RUNS FROM `warm()`, AFTER LISTEN, AND NOTHING AWAITS IT. A
 *   plugin's `activate` is arbitrary code with a 30 s budget. Awaiting it
 *   before the port opened would hold the health check shut long enough for
 *   `install.mjs` to roll a healthy update back — the exact failure that split
 *   `start()` from `warm()` in the first place. So the port is open before the
 *   first plugin runs, `warm()` fires `activateAll` and moves on, and a hung
 *   `activate` delays only the plugins queued behind it — not the runner
 *   reconcile, and not a shutdown (`dispose` does not join it either).
 *
 *   A THROWING PLUGIN IS A ROW, NOT A CRASH. Every failure path marks the plugin
 *   `error` with its message, files it through the crash log, and moves on.
 *   Boot never fails because of a plugin; the Settings pane is where the owner
 *   finds out.
 *
 *   BUILT-IN PLUGINS ACTIVATE IN `start()`, BEFORE LISTEN. Codex and goose
 *   ship in the app payload (`packages/plugins/`) and register providers. Left
 *   to `warm()`, a chat resumed in the gap between listen and activation would
 *   find its provider unknown, fall back to Claude and have `harness` rewritten
 *   on its row — so first-party code that is cheap to activate goes first, and
 *   the budget argument above applies only to what a user installed.
 *
 *   ROUTES ARE A TABLE. Fastify can neither add nor remove a route on a
 *   listening instance, and plugins activate after listen and deactivate on a
 *   toggle. So `buildApp` registers one wildcard per prefix and the handler
 *   consults the plugin's own find-my-way table (`OwnedResources.routes`),
 *   which deactivate empties. See `routes/plugins.ts` for the wildcard.
 */
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { realpath } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, resolve, sep } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  HttpError,
  PLUGIN_API_VERSION,
  PLUGIN_RECONCILE_BUDGET_MS,
  PLUGIN_SHUTDOWN_BUDGET_MS,
  applySettingsPatch,
  checkPluginSettings,
  compilePluginSettingsSchema,
  manifestPathDir,
  sameSettingsValue,
  type CompiledSettingsSchema,
  pluginSecretAllowed,
  type ModeConfig,
  type PluginInfo,
  type PluginInstance,
  type PluginLiveChat,
  type PluginLog,
  type PluginModule,
  type PluginOrigin,
  type PluginShutdownReason,
  type PluginSource,
  type PluginAutoUpdate,
  DEFAULT_PLUGIN_AUTO_UPDATE,
  type PluginStatus,
  type PluginUninstallPreview,
  type PluginUninstallResult,
  type SkillConfig,
  grantedPluginCapabilities,
  optionalPluginCapabilities,
  ignoredOptionalCapabilitiesNote,
  blockedReason,
  liveDependencyState,
  resolvePluginDependencies,
  type PluginDependencyInfo,
  type PluginDependencyResolution,
  type PluginDependencyNode,
  type PluginManifest,
  openPluginLink,
  pluginLinkClosedReason,
  PluginRevokedError,
  type PluginDependent,
  type PluginExportFactory,
  type PluginMembrane,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { PluginContext } from "@dispatch/shared";
import { createRunnerView, dispatchPorts } from "./runner-view.js";
import { KeyedMutex } from "../store/fsq.js";
import { recordFault } from "../crash-log.js";
import type { InstructionFile, PluginContributionSource } from "../services/authored-config.js";
import {
  buildPluginContext,
  newOwnedResources,
  type OwnedResources,
  type PluginContextDeps,
  type ServerPluginRouteHandler,
} from "./context.js";
import {
  discoverPlugins,
  discoverPluginsAt,
  pluginsRoot,
  removePlugin,
  withoutCredentials,
  type DiscoveredPlugin,
} from "./manifest.js";
import { pluginOAuthManifestView, type PluginOAuthManifestView } from "./oauth.js";
import {
  EMPTY_CONTRIBUTIONS,
  readPluginContributions,
  type PluginContributions,
  type PluginMcpDeclaration,
} from "./contributions.js";
import { PluginProcessHost, type PluginProcessRunner } from "./processes.js";
import type { PluginCleanupQueue } from "./cleanup.js";
import { logger } from "../log.js";

const pluginLog = logger("plugins");
/** The wording `PluginService`'s own problem lines use — see the `this.log` default. */
const PROBLEM_LINE = /\b(?:warning|failed|blocked|stopped|overran|ignored|error)\b/i;

/** The host is running its TypeScript sources (tsx in `pnpm dev`), not `dist/`. */
const RUNNING_FROM_SOURCE = fileURLToPath(import.meta.url).endsWith(".ts");

/** Spec budget for one `activate` (docs/plugins.md → "Lifecycle"). */
export const ACTIVATE_BUDGET_MS = 30_000;
/** Shorter on the way down: a deactivate that hangs must not hold a shutdown. */
export const DEACTIVATE_BUDGET_MS = 10_000;

/** Where a plugin is in its life, as the host tracks it. */
type Phase =
  /** Valid and enabled, not yet activated this process (boot, or toggled on). */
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

interface PluginRecord extends DiscoveredPlugin {
  enabled: boolean;
  /** Loaded from the shipped root, not `<configDir>/plugins/`. */
  builtin: boolean;
  phase: Phase;
  /** The `activate` failure, when `phase` is `error`. */
  activationError?: string;
  /** Why it is `blocked` — the dependency that is not there to use. */
  blockedReason?: string;
  /** Toggled on in this process: the pane says "restart to apply". */
  needsRestart: boolean;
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
  /** Snapshot of the plugin's static contributions, read once at `load()`. */
  contributions: PluginContributions;
  /**
   * The manifest of the files an install put on disk while this one's old
   * code is still loaded (`filesReplaced`) — what {@link PluginService.dependencyNodes}
   * judges the next install against. The running code keeps `manifest`.
   */
  installedManifest?: PluginManifest;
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

/** One consumer's link to one export of one provider. */
interface PluginLink {
  provider: string;
  caller: string;
  use: string;
  membrane: PluginMembrane;
  /** The provider's API as the consumer holds it — the same object for every `get` until the link closes. */
  api: unknown;
  /** `caller.signal`. */
  abort: AbortController;
}

/** A provider that came up serving nothing. */
const NOTHING_SERVED: ReadonlySet<string> = new Set();

export interface PluginServiceOptions {
  /** The config root — plugins live under `<configDir>/plugins/`. */
  configDir: string;
  /**
   * Where the BUILT-IN plugins live — `packages/plugins/` in the app payload.
   * Absent in tests that want only installed plugins.
   */
  shippedRoot?: string;
  store: Store;
  /** Everything the context adapts over, minus what the service supplies itself. */
  context: Omit<PluginContextDeps, "log" | "settings" | "store" | "processes" | "runner">;
  /**
   * The sub-app runner, which plugin processes run through. Optional so the
   * host still comes up without one (tests, a stripped container); then
   * `contributes.processes` is declared but nothing starts, and `ctx.processes`
   * is absent.
   */
  runner?: PluginProcessRunner;
  /** Port probe for singleton adoption — injected by tests. */
  portFree?: (port: number) => Promise<boolean>;
  activateBudgetMs?: number;
  deactivateBudgetMs?: number;
  /** Override of {@link PLUGIN_SHUTDOWN_BUDGET_MS}, for tests. */
  shutdownBudgetMs?: number;
  /** Override of {@link PLUGIN_RECONCILE_BUDGET_MS}, for tests. */
  reconcileBudgetMs?: number;
  /**
   * Failed per-chat cleanups (`plugin_cleanup`). Retried after each plugin's
   * reconcile, dropped on uninstall, summarised on its row. Optional so a
   * host built without one behaves as before.
   */
  cleanups?: PluginCleanupQueue;
  /**
   * Every chat that exists, as `reconcile` is told. Defaults to the store's
   * list with no terminal-backend resolution; the container supplies one that
   * resolves each chat's default backend.
   */
  liveChats?: () => Promise<PluginLiveChat[]>;
  /** Injected for tests so a module can be faked without a file on disk. */
  importModule?: (url: string) => Promise<unknown>;
  fault?: (kind: string, err: unknown) => void;
  log?: (line: string) => void;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A settings write refused by the plugin's schema — every reason, for the 400 and for `ctx.settings.set`'s throw. */
export class PluginSettingsInvalid extends HttpError {
  constructor(
    readonly pluginId: string,
    readonly errors: string[],
  ) {
    super(400, `settings for "${pluginId}" do not match its schema — ${errors.join("; ")}`, { detail: { errors } });
  }
}

/** How often the shared config.json is polled for the other instance's writes — the secrets watcher's interval. */
const SETTINGS_WATCH_MS = 2_000;

/** What {@link withBudget} rejects with on a timeout — so a caller can tell "too slow" from "threw". */
class BudgetExceeded extends Error {}

/** Await `p` for at most `ms`; a timeout rejects with a message naming the budget. */
function withBudget<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BudgetExceeded(`${what} did not finish within ${ms / 1000}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** `activate` from a module namespace, a default export, or a `plugin` export — whichever the author reached for. */
function moduleOf(ns: unknown): PluginModule | undefined {
  const candidates = [ns, (ns as { default?: unknown })?.default, (ns as { plugin?: unknown })?.plugin];
  for (const c of candidates) {
    if (c && typeof c === "object" && typeof (c as { activate?: unknown }).activate === "function") {
      return c as PluginModule;
    }
  }
  return undefined;
}

export class PluginService implements PluginContributionSource {
  private readonly records = new Map<string, PluginRecord>();
  private readonly configDir: string;
  private readonly shippedRoot: string | undefined;
  private readonly store: Store;
  private readonly ctxDeps: PluginServiceOptions["context"];
  /** Present when the container handed over a runner; see {@link PluginServiceOptions.runner}. */
  private readonly processHost: PluginProcessHost | undefined;
  /** `ctx.runner`, one view shared by every plugin that declares `runner`. */
  private readonly runnerView: PluginContext["runner"];
  private readonly activateBudgetMs: number;
  private readonly deactivateBudgetMs: number;
  private readonly shutdownBudgetMs: number;
  private readonly reconcileBudgetMs: number;
  private readonly cleanups: PluginCleanupQueue | undefined;
  private readonly liveChats: () => Promise<PluginLiveChat[]>;
  /** The server-wide `onShutdown` pass, memoised: `installShutdown` starts it, `dispose()` joins it. */
  private shuttingDown: Promise<void> | undefined;
  private readonly importModule: (url: string) => Promise<unknown>;
  private readonly fault: (kind: string, err: unknown) => void;
  private readonly log: (line: string) => void;
  private loaded = false;
  /** Memoised `activateAll`, so a second call joins the first instead of re-running it. */
  private activating: Promise<void> | undefined;
  /** `activateAll` has walked every record — after this, `pending` means "never reached", not "about to be". */
  private activationDone = false;
  /**
   * Every plugin's dependencies, resolved against the others (shared
   * `resolvePluginDependencies`). Recomputed after every change to the set or
   * a toggle, so a row always says where its dependencies stand; the
   * activation ORDER is taken from the one computed at `load()`.
   */
  private resolution: PluginDependencyResolution = { order: [], dependencies: new Map(), blocked: new Map(), dependents: new Map() };
  /** Open consumer → provider links, by provider, caller and `name@major`. */
  private readonly links = new Map<string, PluginLink>();
  /**
   * Settles once no plugin that could still register a PROVIDER is waiting to
   * activate. Created up front rather than derived from `activating`, which
   * does not exist until `warm()` reaches `activateAll` — and `warm()` runs
   * `resume.restore()` before that, which can restart exactly the chat this
   * exists to hold. "Not started" must never read as "settled".
   */
  private readonly providersSettled: { promise: Promise<void>; resolve: () => void };
  private disposed = false;
  /**
   * Serialises every plugin-settings write AND the on-disk reconcile, so the
   * watcher can never adopt a file read from before a write that is landing.
   */
  private readonly settingsLock = new KeyedMutex();
  private stopSettingsWatch: (() => void) | undefined;

  constructor(opts: PluginServiceOptions) {
    let settle!: () => void;
    this.providersSettled = { promise: new Promise<void>((r) => (settle = r)), resolve: () => settle() };
    this.configDir = opts.configDir;
    this.shippedRoot = opts.shippedRoot;
    this.store = opts.store;
    this.ctxDeps = opts.context;
    this.activateBudgetMs = opts.activateBudgetMs ?? ACTIVATE_BUDGET_MS;
    this.deactivateBudgetMs = opts.deactivateBudgetMs ?? DEACTIVATE_BUDGET_MS;
    this.shutdownBudgetMs = opts.shutdownBudgetMs ?? PLUGIN_SHUTDOWN_BUDGET_MS;
    this.reconcileBudgetMs = opts.reconcileBudgetMs ?? PLUGIN_RECONCILE_BUDGET_MS;
    this.cleanups = opts.cleanups;
    this.liveChats =
      opts.liveChats ??
      (async () =>
        (await this.store.listChats()).map((c) => ({
          id: c.id,
          projectId: c.projectId,
          ...(c.archived ? { archived: true } : {}),
        })));
    this.importModule = opts.importModule ?? ((url) => import(url));
    this.fault = opts.fault ?? recordFault;
    // A plain-line interface shared with plugin code's own `ctx.log`; the lines
    // that report a problem say so in words, and go out at warn.
    this.log = opts.log ??
      ((line) => (PROBLEM_LINE.test(line) ? pluginLog.warn(line) : pluginLog.info(line)));
    this.processHost = opts.runner
      ? new PluginProcessHost({ runner: opts.runner, portFree: opts.portFree, log: this.log })
      : undefined;
    const processHost = this.processHost;
    this.runnerView =
      opts.runner && processHost
        ? createRunnerView({
            runner: opts.runner,
            declared: () => processHost.allDeclared(),
            dispatchPorts: async () => (await this.ctxDeps.dispatchPorts?.()) ?? dispatchPorts({}),
          })
        : undefined;
  }

  /** `<configDir>/plugins` — what "open folder" and the CLI both point at. */
  get root(): string {
    return pluginsRoot(this.configDir);
  }

  /**
   * Discover + resolve enablement. Bounded (a readdir and a YAML parse per
   * plugin), so it belongs in `start()`; nothing a plugin wrote runs here.
   */
  async load(): Promise<void> {
    try {
      await this.discover();
    } finally {
      // Nothing left that could register a provider — or discovery itself
      // failed, which leaves nothing that could: settle now, so a chat on an
      // unknown provider falls back at once instead of waiting on a warm-up
      // that will never bring it in. Re-checked after the built-ins activate.
      this.settleProvidersIfNoneWaiting();
    }
  }

  private async discover(): Promise<void> {
    const settings = await this.store.settingsOrNull();
    this.records.clear();
    const shipped = this.shippedRoot ? await discoverPluginsAt(this.shippedRoot) : [];
    const builtinIds = new Set(shipped.map((p) => p.id));
    const installed = (await discoverPlugins(this.configDir)).filter((found) => {
      if (!builtinIds.has(found.id)) return true;
      // A built-in owns its id. An installed copy under the same name is not
      // loaded: two providers registering `codex` would make the second throw,
      // and which one won would depend on discovery order.
      this.log(`[dispatch] plugin "${found.id}" in ${found.dir} is ignored — "${found.id}" is a built-in plugin`);
      return false;
    });
    for (const [builtin, found] of [
      ...shipped.map((p) => [true, p] as const),
      ...installed.map((p) => [false, p] as const),
    ]) {
      const entry = settings?.plugins?.[found.id];
      // On by default, but not when the switch is unreadable: that ran plugins the owner had turned off.
      const enabled = entry?.enabled ?? (builtin || settings !== null);
      const eligible = !!found.manifest && !found.incompatible && enabled;
      // Contributions are read for every VALID plugin, enabled or not: a
      // disabled plugin's MCP servers still appear in the catalog (switched
      // off, with the reason) so the layered toggles have something to point
      // at. Everything else a disabled plugin contributes is filtered out at
      // the query methods below.
      const contributions =
        found.manifest && !found.incompatible
          ? await readPluginContributions(found.id, found.dir, found.manifest).catch(() => EMPTY_CONTRIBUTIONS)
          : EMPTY_CONTRIBUTIONS;
      this.records.set(found.id, {
        ...found,
        builtin,
        enabled,
        phase: eligible ? "pending" : "inactive",
        needsRestart: false,
        settings: entry?.settings ?? {},
        ...(found.settingsSchema !== undefined ? { settingsCheck: compilePluginSettingsSchema(found.settingsSchema) } : {}),
        ...(entry?.source ? { source: entry.source } : {}),
        ...(entry?.autoUpdate ? { autoUpdate: entry.autoUpdate } : {}),
        contributions,
      });
      if (contributions.processes.length) {
        this.processHost?.register(found.id, found.dir, contributions.processes);
      }
    }
    this.resolve();
    // A plugin whose required dependency is not there is decided before
    // anything runs: it is never activated, and its row says which and why.
    for (const [id, reason] of this.resolution.blocked) {
      const rec = this.records.get(id);
      if (rec?.phase !== "pending") continue;
      rec.phase = "blocked";
      rec.blockedReason = reason;
    }
    this.loaded = true;
  }

  /** Re-resolve every plugin's dependencies against what is installed and switched on now. */
  private resolve(): void {
    this.resolution = resolvePluginDependencies([...this.records.values()].map((r) => this.nodeOf(r, r.manifest)));
  }

  private nodeOf(r: PluginRecord, manifest: PluginManifest | undefined): PluginDependencyNode & { name?: string } {
    return {
      id: r.id,
      ...(manifest?.name ? { name: manifest.name } : {}),
      ...(manifest?.version ? { version: manifest.version } : {}),
      valid: !!manifest && !r.incompatible,
      enabled: r.enabled,
      builtin: r.builtin,
      ...(manifest?.dependencies ? { dependencies: manifest.dependencies } : {}),
      ...(manifest?.provides ? { provides: manifest.provides } : {}),
    };
  }

  /**
   * Every installed plugin as the NEXT boot will read it — what an install
   * or update is judged against (inspect/dependencies.ts). The files on disk,
   * not the code still loaded: right after the pane replaces remote-host
   * 0.9.2 with 0.10.0, the proxmox-terminal it installs next needs ">=0.10"
   * and must find 0.10.0, though 0.9.2 runs until the restart.
   */
  dependencyNodes(): Array<PluginDependencyNode & { name?: string }> {
    return [...this.records.values()].map((r) => this.nodeOf(r, r.installedManifest ?? r.manifest));
  }

  /**
   * Records in activation order: each after everything it depends on,
   * required or optional (ties by id), from the resolution. A record the
   * resolution has not seen (installed since boot) goes last, by id.
   */
  private ordered(): PluginRecord[] {
    const out: PluginRecord[] = [];
    const seen = new Set<string>();
    for (const id of this.resolution.order) {
      const rec = this.records.get(id);
      if (!rec) continue;
      out.push(rec);
      seen.add(id);
    }
    const rest = [...this.records.values()].filter((r) => !seen.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
    return [...out, ...rest];
  }

  /** Each declared dependency of `rec`, the resolver's verdict folded with what is actually running. */
  private dependencyInfo(rec: PluginRecord): PluginDependencyInfo[] {
    return (this.resolution.dependencies.get(rec.id) ?? []).map((d) => {
      const p = this.records.get(d.id);
      return liveDependencyState(
        d,
        p && { phase: p.phase, enabled: p.enabled, error: p.phase === "error" ? p.activationError : p.blockedReason },
        p?.exportsSealed ? (p.exports ?? NOTHING_SERVED) : undefined,
      );
    });
  }

  /**
   * The first REQUIRED dependency of `rec` that cannot be used right now, or
   * undefined. A provider that is not `active` yet (still pending — only
   * possible for a built-in waiting on `activateAll`) counts as unmet: the
   * consumer is left for a later pass rather than started early.
   */
  private unmetDependency(rec: PluginRecord): PluginDependencyInfo | undefined {
    for (const d of this.dependencyInfo(rec)) {
      if (d.optional) continue;
      if (d.state !== "ok") return d;
      if (this.records.get(d.id)?.phase !== "active") return { ...d, state: "failed", detail: `${d.id} has not started` };
    }
    return undefined;
  }

  /** Mark `rec` blocked by `dep` (it was not, or is no longer, activated). */
  private block(rec: PluginRecord, dep: PluginDependencyInfo): void {
    rec.phase = "blocked";
    rec.blockedReason = blockedReason(dep);
  }

  /**
   * Installed plugins that need `id` to run — a REQUIRED dependency on it,
   * directly or through another plugin that has one — deepest first, so a
   * cascade takes each one down before what it stands on.
   */
  private requiredDependentsOf(id: string): PluginRecord[] {
    const needs = new Set<string>();
    const walk = (provider: string): void => {
      for (const r of this.records.values()) {
        if (needs.has(r.id) || r.id === id) continue;
        const spec = r.manifest?.dependencies?.[provider];
        if (!spec || spec.optional) continue;
        needs.add(r.id);
        walk(r.id);
      }
    };
    walk(id);
    return this.ordered()
      .filter((r) => needs.has(r.id))
      .reverse();
  }

  /** Every installed plugin that declares a dependency on `id`, required or optional, by id. */
  private dependentsOf(id: string): PluginRecord[] {
    return [...this.records.values()]
      .filter((r) => r.id !== id && r.manifest?.dependencies && Object.hasOwn(r.manifest.dependencies, id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Still coming up at boot: activating now, or `pending` while `activateAll` has yet to reach it. */
  private starting(rec: PluginRecord): boolean {
    return rec.phase === "activating" || (rec.phase === "pending" && !!this.activating && !this.activationDone);
  }

  /**
   * Resolve {@link providersSettled} when no pending plugin declares
   * `providers` or `terminals` — the two capabilities whose registrations a
   * chat can be pinned to, and which a chat restored before `warm()` would
   * otherwise find missing (a provider falls back to Claude; a terminal comes
   * up local and warns that its backend "is not installed").
   */
  private settleProvidersIfNoneWaiting(): void {
    const waiting = [...this.records.values()].some(
      (r) =>
        r.phase === "pending" &&
        grantedPluginCapabilities(r.manifest).some((c) => c === "providers" || c === "terminals"),
    );
    if (!waiting) this.providersSettled.resolve();
  }

  /**
   * Activate the BUILT-IN plugins now — called from `start()`, before the port
   * opens (see the header for why). One that declares managed processes waits
   * for `activateAll`: the runner reconcile that must precede an autostart runs
   * in `warm()`.
   */
  async activateShipped(): Promise<void> {
    for (const rec of this.ordered()) {
      if (this.disposed) return;
      // A built-in whose dependency is not up yet waits for `activateAll`,
      // which walks the same order; it is not blocked for being early.
      if (rec.builtin && rec.phase === "pending" && !rec.contributions.processes.length && !this.unmetDependency(rec)) {
        await this.activateOne(rec);
      }
    }
    this.settleProvidersIfNoneWaiting();
  }

  /**
   * Resolves once every plugin that could register a provider or a terminal
   * backend has had its
   * `activate` (or its budget ran out) — immediately when none is installed.
   * Never rejects.
   */
  activationSettled(): Promise<void> {
    return this.providersSettled.promise;
  }

  /**
   * Activate every pending plugin, in id order, each on its own budget. Called
   * from `warm()`; memoised so `dispose()` can wait on it.
   */
  activateAll(): Promise<void> {
    if (!this.activating) {
      this.activating = (async () => {
        // Dependency order (a provider before whatever uses it), not id order:
        // `proxmox-terminal` sorts before the `remote-host` it calls.
        for (const rec of this.ordered()) {
          if (this.disposed) return;
          if (rec.phase !== "pending") continue;
          // Judged NOW, not from the boot-time resolution: a provider that
          // threw, overran its budget or was switched off a moment ago is not
          // there to use, and a consumer started against it would find nothing.
          const unmet = this.unmetDependency(rec);
          if (unmet) {
            this.block(rec, unmet);
            this.log(`[dispatch] plugin "${rec.id}" is blocked: ${rec.blockedReason}`);
          } else {
            await this.activateOne(rec);
          }
          // Chats waiting on a terminal backend or a provider need only the
          // plugins that can register one — not everything installed after them.
          this.settleProvidersIfNoneWaiting();
        }
      })().finally(() => {
        this.activationDone = true;
        this.providersSettled.resolve();
      });
    }
    return this.activating;
  }

  private async activateOne(rec: PluginRecord): Promise<void> {
    const manifest = rec.manifest!;
    rec.phase = "activating";
    rec.activationError = undefined;
    rec.exports = undefined;
    rec.exportsSealed = false;
    rec.withdrawing = false;
    rec.lostListeners = undefined;
    const log = this.loggerFor(rec.id);
    if (!manifest.server) {
      // Contributions-only or client-only: nothing to run on this side —
      // except the processes it declared, which start on activation whether
      // or not there is a module to call. Nothing to serve with, either: a
      // `provides` here reads `not-served` to whatever uses it.
      rec.exportsSealed = true;
      rec.phase = "active";
      await this.autostartProcesses(rec, log);
      return;
    }
    const owned = newOwnedResources();
    rec.owned = owned;
    rec.shutDown = false;
    try {
      const url = pathToFileURL(this.serverEntry(rec, manifest.server)).href;
      const ns = await withBudget(this.importModule(url), this.activateBudgetMs, "import");
      const mod = moduleOf(ns);
      if (!mod) throw new Error(`${manifest.server} does not export activate()`);
      rec.module = mod;
      const ctx = buildPluginContext(
        manifest,
        rec.dir,
        {
          ...this.ctxDeps,
          store: this.store,
          log,
          settings: () => rec.settings,
          setSettings: (patch) => this.writeSettings(rec, (stored) => applySettingsPatch(stored, patch)),
          processes: this.processHost?.for(rec.id),
          runner: this.runnerView,
          ...this.dependencyBindings(rec, owned),
        },
        owned,
      );
      // Autostart BEFORE `activate` runs, so a module that talks to its own
      // process from `activate` (health-check it, read its port from
      // `ctx.processes.list()`) finds it already up.
      await this.autostartProcesses(rec, log);
      await withBudget(Promise.resolve(mod.activate(ctx)), this.activateBudgetMs, "activate()");
      if (this.disposed) {
        // The host went away while this one was coming up. `dispose()` does not
        // wait for an activate in flight (a hung one would hold the shutdown
        // for its whole budget), so the late arrival tears itself down here.
        this.teardown(rec);
        this.closeLinks(rec);
        await this.stopProcesses(rec);
        rec.phase = "inactive";
        return;
      }
      // What it serves is fixed from here: its dependents start after this,
      // and "what remote-host offers" must be a fact by then, not a race.
      rec.exportsSealed = true;
      rec.phase = "active";
      log.info(`active (v${manifest.version})`);
      // Detached: a reconcile talks to whatever the plugin manages remotely and
      // may take a minute. Neither boot nor the next plugin in `activateAll`
      // should wait on it.
      rec.reconciling = this.reconcileOne(rec, mod);
    } catch (err) {
      rec.phase = "error";
      rec.activationError = describe(err);
      // A half-activated provider serves nothing: an export it registered
      // before throwing may close over state that never finished.
      rec.exports = undefined;
      this.fault(`plugin "${rec.id}" failed to activate`, err);
      // Whatever it registered before throwing is as dead as the plugin —
      // its processes included, and any link it opened to a dependency.
      this.teardown(rec);
      this.closeLinks(rec);
      await this.stopProcesses(rec);
    }
  }

  private async deactivateOne(rec: PluginRecord, reason?: PluginShutdownReason): Promise<void> {
    rec.reconcileAbort?.abort(new Error("the plugin is going down"));
    // Its optional dependents hear first, while everything still works: they
    // stop calling it and switch to whatever they do without it.
    if (rec.phase === "active") await this.notifyLost(rec);
    if (reason) await this.runShutdownHooks([rec], reason);
    if (rec.phase === "active" && rec.module?.deactivate) {
      try {
        await withBudget(Promise.resolve(rec.module.deactivate()), this.deactivateBudgetMs, "deactivate()");
      } catch (err) {
        // Reported, never fatal: the host tears down everything it owns next,
        // which is the half of deactivation the plugin cannot opt out of.
        this.fault(`plugin "${rec.id}" failed to deactivate`, err);
      }
    }
    this.teardown(rec);
    await this.settled(rec);
    // Only now: a backend's `dispose()`, or the shells its teardown ended
    // reporting their `exit`, may still have been talking over a link.
    this.closeLinks(rec);
    await this.stopProcesses(rec);
    rec.phase = "inactive";
  }

  /**
   * `ctx.dependencies` and `ctx.provides` for one activation of `rec`. Each
   * member checks it belongs to the CURRENT activation, so a context kept
   * past its plugin's teardown opens nothing.
   */
  private dependencyBindings(rec: PluginRecord, owned: OwnedResources): Pick<PluginContextDeps, "dependencies" | "provides"> {
    const manifest = rec.manifest!;
    const current = () => rec.owned === owned && !!rec.module;
    const out: Pick<PluginContextDeps, "dependencies" | "provides"> = {};
    const declared = manifest.dependencies ?? {};
    if (Object.keys(declared).length) {
      const spec = (id: string) => {
        if (!Object.hasOwn(declared, id)) {
          throw new Error(`"${rec.id}" does not declare a dependency on "${id}" in its plugin.yaml`);
        }
        return declared[id]!;
      };
      out.dependencies = {
        get: <T>(id: string, name: string, major: number): T | undefined => {
          const use = `${name}@${major}`;
          // The consent card listed these and nothing else.
          if (!spec(id).uses.includes(use)) {
            throw new Error(`"${rec.id}" does not list ${use} under dependencies.${id}.uses in its plugin.yaml`);
          }
          if (!current()) return undefined;
          return this.linkFor(rec, id, use) as T | undefined;
        },
        state: (id) => {
          spec(id);
          const d = this.dependencyInfo(rec).find((x) => x.id === id);
          return d && { ...d, uses: [...d.uses] };
        },
        onLost: (id, fn) => {
          spec(id);
          if (typeof fn !== "function") throw new TypeError("onLost needs a function");
          if (!current()) return () => {};
          const byProvider = (rec.lostListeners ??= new Map());
          const fns = byProvider.get(id) ?? new Set();
          byProvider.set(id, fns);
          fns.add(fn);
          return () => {
            fns.delete(fn);
          };
        },
      };
    }
    const provided = manifest.provides ?? {};
    if (Object.keys(provided).length) {
      out.provides = {
        serve: (name, major, factory) => {
          const use = `${name}@${major}`;
          if (!provided[name]?.includes(major)) {
            throw new Error(`"${rec.id}" does not declare provides.${name}: [${major}] in its plugin.yaml`);
          }
          if (typeof factory !== "function") throw new TypeError(`serve("${name}", ${major}) needs a factory function`);
          if (rec.owned !== owned || rec.phase !== "activating" || rec.exportsSealed) {
            throw new Error(`serve() is accepted only while activate() runs — ${use} was not served`);
          }
          const exports = (rec.exports ??= new Map());
          if (exports.has(use)) throw new Error(`${use} is already served`);
          exports.set(use, factory as PluginExportFactory);
        },
        dependents: () => this.dependentsView(rec.id),
      };
    }
    return out;
  }

  /**
   * The API `provider` serves as `use`, for `caller` — opened on first use
   * and the same object after that, until either side goes down. Undefined
   * whenever it cannot be used RIGHT NOW: judged live, never from the boot
   * picture, so a provider switched off a moment ago is never handed out.
   */
  private linkFor(caller: PluginRecord, providerId: string, use: string): unknown {
    const provider = this.records.get(providerId);
    // Not `shutDown`: a server stop sets that on every plugin before the first
    // hook runs, and a consumer's `onShutdown` — which runs BEFORE its
    // provider's — must still be able to reach it. `withdrawing` is set when
    // the provider's own turn to go down comes.
    if (!provider?.manifest || provider.phase !== "active" || provider.withdrawing) return undefined;
    if (this.dependencyInfo(caller).find((d) => d.id === providerId)?.state !== "ok") return undefined;
    const factory = provider.exports?.get(use);
    if (!factory) return undefined;
    const key = `${providerId}\0${caller.id}\0${use}`;
    const open = this.links.get(key);
    if (open && !open.membrane.revoked) return open.api;
    const abort = new AbortController();
    const { api, membrane } = openPluginLink({
      provider: { id: provider.id, name: provider.manifest.name },
      // From the consumer's VALIDATED manifest and its grant, never from
      // anything the consumer passes: a provider gates on this.
      caller: {
        id: caller.id,
        name: caller.manifest!.name,
        version: caller.manifest!.version,
        capabilities: grantedPluginCapabilities(caller.manifest),
      },
      export: use,
      factory,
      signal: abort.signal,
    });
    const link: PluginLink = { provider: provider.id, caller: caller.id, use, membrane, api, abort };
    this.links.set(key, link);
    return link.api;
  }

  /**
   * Close every link `rec` is in, as consumer or provider: the API's methods
   * start throwing `revoked`, everything else that crossed goes inert, and
   * the provider's `caller.signal` aborts so it can end what it made for
   * that caller. Never undone; a later `get` opens a fresh link if both are
   * up again (they cannot be in this process — there is no hot reload).
   */
  private closeLinks(rec: PluginRecord): void {
    rec.lostListeners = undefined;
    const party = (id: string) => ({ id, name: this.records.get(id)?.manifest?.name ?? id });
    for (const [key, link] of this.links) {
      if (link.provider !== rec.id && link.caller !== rec.id) continue;
      this.links.delete(key);
      const why = pluginLinkClosedReason(link.provider === rec.id ? "provider" : "caller", party(link.provider), party(link.caller));
      link.membrane.revoke(why);
      link.abort.abort(new PluginRevokedError(link.provider, why));
    }
  }

  /**
   * `provider` is going down: tell every running plugin that asked
   * (`ctx.dependencies.onLost`), and stop handing it out. Bounded like the
   * rest of a deactivation; a listener that throws or hangs is reported and
   * left behind.
   */
  private async notifyLost(provider: PluginRecord): Promise<void> {
    provider.withdrawing = true;
    const calls: Array<Promise<unknown>> = [];
    for (const r of this.records.values()) {
      if (r.id === provider.id || (r.phase !== "active" && r.phase !== "activating")) continue;
      for (const fn of r.lostListeners?.get(provider.id) ?? []) {
        calls.push(
          Promise.resolve()
            .then(() => fn())
            .catch((err: unknown) => this.fault(`plugin "${r.id}" onLost("${provider.id}") failed`, err)),
        );
      }
    }
    if (!calls.length) return;
    await withBudget(Promise.allSettled(calls), this.deactivateBudgetMs, "onLost").catch((err: unknown) => {
      this.fault(`plugin "${provider.id}" dependents' onLost did not finish`, err);
    });
  }

  /** `ctx.provides.dependents()` — installed, any state; an unreadable manifest is listed too, with no `uses`. */
  private dependentsView(id: string): PluginDependent[] {
    return [...this.records.values()]
      .filter((r) => r.id !== id && (!r.manifest || Object.hasOwn(r.manifest.dependencies ?? {}, id)))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => ({
        id: r.id,
        installed: true as const,
        status: this.statusOf(r),
        uses: [...(r.manifest?.dependencies?.[id]?.uses ?? [])],
      }));
  }

  /**
   * Wait (bounded) for what teardown started and could not finish at once —
   * a terminal backend's unregister, which ends its shells and runs its
   * `dispose()`. Without this the next step of a cascade (the plugin it
   * depends on going down) ran while that `dispose()` was still talking to it.
   */
  private async settled(rec: PluginRecord): Promise<void> {
    const pending = rec.owned?.settling.splice(0) ?? [];
    if (!pending.length) return;
    await withBudget(Promise.allSettled(pending), this.deactivateBudgetMs, "teardown").catch((err: unknown) => {
      this.fault(`plugin "${rec.id}" teardown did not finish`, err);
    });
  }

  /**
   * Run `onShutdown` for each record that is active, has one, and has not had
   * it this activation — on one shared budget, IN PARALLEL except where one
   * uses another: a plugin's hook waits for the hooks of every plugin that
   * depends on it (`shutdownWaves`). An overrun aborts the signal, is logged
   * by plugin, and is otherwise ignored: the caller (a Restart, a toggle)
   * carries on regardless. Never rejects.
   */
  private async runShutdownHooks(recs: PluginRecord[], reason: PluginShutdownReason): Promise<void> {
    const targets = recs.filter((r) => r.phase === "active" && !r.shutDown && r.module?.onShutdown);
    for (const r of recs) {
      if (r.phase !== "active") continue;
      r.shutDown = true;
      // A reconcile racing its own plugin's shutdown would rebuild what the
      // shutdown is tearing down.
      r.reconcileAbort?.abort(new Error("the plugin is going down"));
    }
    if (!targets.length) return;
    const budget = this.shutdownBudgetMs;
    const ac = new AbortController();
    const deadline = Date.now() + budget;
    const timer = setTimeout(() => ac.abort(new Error(`onShutdown budget of ${budget}ms exceeded`)), budget);
    timer.unref?.();
    try {
      for (const wave of this.shutdownWaves(targets)) {
        // This wave's plugins are going down; every plugin that uses them has
        // had its hook. From here they hand out no new links.
        for (const rec of wave) rec.withdrawing = true;
        await Promise.all(
          wave.map(async (rec) => {
            const mod = rec.module!;
            try {
              await withBudget(
                Promise.resolve().then(() => mod.onShutdown!({ reason, deadline, signal: ac.signal })),
                // What is LEFT of the shared budget: a later wave is not given
                // more time because an earlier one used some.
                Math.max(0, deadline - Date.now()),
                `onShutdown(${reason})`,
              );
            } catch (err) {
              if (err instanceof BudgetExceeded) {
                // Not a crash — a plugin that did not return in time. Named in
                // the log so the owner can tell whose hook made a restart slow.
                this.log(`[dispatch] plugin "${rec.id}" onShutdown(${reason}) overran its ${budget / 1000}s budget — moving on without it`);
              } else {
                this.fault(`plugin "${rec.id}" onShutdown(${reason}) failed`, err);
              }
            }
          }),
        );
      }
    } finally {
      clearTimeout(timer);
      // Anything still running past this point is told to stop.
      if (!ac.signal.aborted) ac.abort(new Error("shutdown pass finished"));
    }
  }

  /**
   * `recs` grouped for {@link runShutdownHooks}: each wave after every wave
   * holding a plugin that depends on it (required or optional), so a
   * consumer's hook — proxmox-terminal releasing its machines — still finds
   * the provider it calls on its feet. Plugins with no dependency between
   * them share a wave, so a shutdown is no slower than before for them.
   * Depth is measured over every RUNNING plugin, hook or not: in A → B → C
   * with no hook on B, A's hook may still reach C through B.
   */
  private shutdownWaves(recs: PluginRecord[]): PluginRecord[][] {
    const running = [...this.records.values()].filter((r) => r.phase === "active");
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    // How many running plugins stand on top of this one, at most.
    const depthOf = (rec: PluginRecord): number => {
      const known = depth.get(rec.id);
      if (known !== undefined) return known;
      // An optional use that closes a loop: count it once, never forever.
      if (visiting.has(rec.id)) return 0;
      visiting.add(rec.id);
      let d = 0;
      for (const r of running) {
        if (r.id !== rec.id && r.manifest?.dependencies && Object.hasOwn(r.manifest.dependencies, rec.id)) {
          d = Math.max(d, depthOf(r) + 1);
        }
      }
      visiting.delete(rec.id);
      depth.set(rec.id, d);
      return d;
    };
    const waves: PluginRecord[][] = [];
    for (const rec of recs) (waves[depthOf(rec)] ??= []).push(rec);
    return waves.filter((w) => w.length);
  }

  /**
   * The server is going down: every active plugin's `onShutdown`, with the
   * real reason. Called by `installShutdown` BEFORE `app.close()` — inside
   * `dispose()` there is no way to know a restart from a stop — and joined by
   * `dispose()`, which falls back to `stop` for a teardown that never came
   * through there (tests, an embedded server). Memoised: the first reason
   * wins. Never rejects.
   */
  shutdown(reason: Extract<PluginShutdownReason, "restart" | "stop">): Promise<void> {
    this.shuttingDown ??= this.runShutdownHooks([...this.records.values()], reason);
    return this.shuttingDown;
  }

  /**
   * After a successful activation: the plugin's `reconcile` against every chat
   * that exists, then a retry of its failed cleanups. In that order, so a
   * plugin that has just settled its state against reality answers the
   * retries from the settled state. Never rejects.
   */
  private async reconcileOne(rec: PluginRecord, mod: PluginModule): Promise<void> {
    if (mod.reconcile) {
      const ac = new AbortController();
      rec.reconcileAbort = ac;
      const budget = this.reconcileBudgetMs;
      const timer = setTimeout(() => ac.abort(new Error(`reconcile budget of ${budget}ms exceeded`)), budget);
      timer.unref?.();
      try {
        const chats = await this.liveChats();
        // Went down while the chat list was read: a reconcile now would run
        // against a plugin that has already had its `onShutdown`.
        if (ac.signal.aborted || rec.phase !== "active" || rec.shutDown) return;
        const deadline = Date.now() + budget;
        await withBudget(
          Promise.resolve().then(() => mod.reconcile!({ chats, deadline, signal: ac.signal })),
          budget,
          "reconcile()",
        );
      } catch (err) {
        // A reconcile cut short because the plugin went down is not a fault.
        if (rec.phase === "active" && !this.disposed) this.fault(`plugin "${rec.id}" reconcile failed`, err);
      } finally {
        clearTimeout(timer);
        if (rec.reconcileAbort === ac) rec.reconcileAbort = undefined;
      }
    }
    if (this.disposed || rec.phase !== "active") return;
    await this.cleanups?.retry({ plugin: rec.id }).catch((err: unknown) => {
      this.fault(`plugin "${rec.id}" cleanup retry failed`, err);
    });
  }

  /** Resolves once the plugin's post-activation reconcile (and cleanup retry) has run. */
  async whenReconciled(id: string): Promise<void> {
    await this.records.get(id)?.reconciling;
  }

  /**
   * Retry this plugin's failed cleanups now, ignoring backoff — Settings'
   * "Retry now". DETACHED: each row may take the full 60 s hook timeout, so
   * ten rows against a hypervisor that black-holes connections would hold
   * the request ten minutes and a proxy would cut it off first. The row's
   * `attempts` / `nextAt` report the outcome on the next read; `retrying`
   * lets a caller that can wait (tests) do so.
   */
  retryCleanups(id: string): { info: PluginInfo; retrying: Promise<void> } {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    const retrying = (this.cleanups?.retry({ plugin: id }) ?? Promise.resolve())
      .then(() => undefined)
      .catch((err: unknown) => this.fault(`plugin "${id}" cleanup retry failed`, err));
    return { info: this.info(rec), retrying };
  }

  /**
   * Forget this plugin's failed cleanups — the owner has dealt with them by
   * hand. Nothing is run: a row dropped here is never retried.
   */
  async discardCleanups(id: string): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    this.cleanups?.dropPlugin(id);
    return this.info(rec);
  }

  /**
   * The file to import for a plugin's server half.
   *
   * Always the manifest's path — except for a BUILT-IN whose compiled module is
   * missing while the host itself runs from TypeScript (`pnpm dev`, under tsx).
   * Then its `src/` twin is imported instead: tsx compiles it with the host's
   * dev path mapping, so the plugin sees the SAME `@dispatch/shared` module the
   * host does, and an edit to Codex hot-reloads like an edit to the server.
   * Without this, dev ran whatever the last `pnpm build` left in `server/` —
   * the stale-snapshot failure tsconfig.dev.json exists to prevent.
   */
  private serverEntry(rec: PluginRecord, server: string): string {
    const built = resolve(rec.dir, server);
    if (!rec.builtin || !RUNNING_FROM_SOURCE || existsSync(built)) return built;
    const source = resolve(rec.dir, "src", basename(server).replace(/\.js$/, ".ts"));
    return existsSync(source) ? source : built;
  }

  /** Start the plugin's `autostart` processes; a failure is a row warning, never an activation failure. */
  private async autostartProcesses(rec: PluginRecord, log: PluginLog): Promise<void> {
    if (!this.processHost || !rec.contributions.processes.length) return;
    await this.processHost.autostart(rec.id, (id, err) => {
      log.error(`process "${id}" failed to start: ${describe(err)}`, err);
    });
  }

  /** Stop every process the plugin has running. Best-effort, like the rest of teardown. */
  private async stopProcesses(rec: PluginRecord): Promise<void> {
    if (!this.processHost || !rec.contributions.processes.length) return;
    await this.processHost.stopAll(rec.id).catch((err: unknown) => {
      this.fault(`plugin "${rec.id}" processes failed to stop`, err);
    });
  }

  /** Drop everything the plugin registered. Idempotent. */
  private teardown(rec: PluginRecord): void {
    const owned = rec.owned;
    if (!owned) return;
    for (const off of owned.offs.splice(0)) {
      try {
        off();
      } catch {
        /* an unsubscribe that throws has nothing left to undo */
      }
    }
    owned.routes.reset();
    owned.settingsListeners.clear();
    rec.module = undefined;
  }

  /**
   * Deactivate every active plugin, reverse dependency order.
   *
   * Does NOT wait for an activation still in flight: that is third-party code
   * on a 30 s budget, and a shutdown held for it is exactly what the
   * activate-after-listen design was meant to spare the host. The loop in
   * `activateAll` stops at the next plugin, and the one in flight sees
   * `disposed` when it returns and tears itself down (see `activateOne`).
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopSettingsWatch?.();
    // Nothing more will activate; release anything still waiting on it.
    this.providersSettled.resolve();
    // Joins the pass `installShutdown` already started with the real reason;
    // a teardown that did not come through there is a stop.
    await this.shutdown("stop");
    // Reverse dependency order: a plugin goes down before the one it uses.
    const recs = this.ordered().reverse();
    for (const rec of recs) {
      if (rec.phase === "active" || rec.phase === "error") await this.deactivateOne(rec);
    }
  }

  /* ------------------------------------------------------------- queries */

  private statusOf(rec: PluginRecord): PluginStatus {
    if (!rec.manifest) return "invalid";
    if (rec.incompatible) return "incompatible";
    if (!rec.enabled) return "disabled";
    if (rec.phase === "error") return "error";
    if (rec.phase === "blocked") return "blocked";
    if (rec.phase === "active") return "active";
    // `pending` at boot is a window of milliseconds; `pending` after a toggle
    // is the restart-required state, and `needsRestart` says which.
    return rec.needsRestart ? "disabled" : "active";
  }

  /**
   * The declared `oauth.clients` of an enabled, valid plugin — what the OAuth
   * client flow resolves a Connect click or a `ctx.oauth` call against.
   * Undefined for a plugin that is off, broken, or declares no `oauth`
   * capability, so a token can be neither minted nor read for one.
   */
  oauthView(id: string): PluginOAuthManifestView | undefined {
    const rec = this.records.get(id);
    if (!rec?.manifest || !rec.enabled || rec.incompatible) return undefined;
    return pluginOAuthManifestView(rec.manifest);
  }

  /** See `PluginOriginSchema`. A link wins over a recorded source: what is on disk is the author's working tree. */
  private originOf(rec: PluginRecord): PluginOrigin {
    if (rec.builtin) return "builtin";
    if (rec.linked) return "linked";
    if (rec.source?.type === "git") return "url";
    if (rec.source?.type === "local") return "local";
    return "unknown";
  }

  info(rec: PluginRecord): PluginInfo {
    const m = rec.manifest;
    const error = rec.phase === "error" ? rec.activationError : rec.phase === "blocked" ? rec.blockedReason : rec.error;
    const oauthView = m ? pluginOAuthManifestView(m) : undefined;
    const oauth = oauthView && this.ctxDeps.pluginOAuth ? this.ctxDeps.pluginOAuth.status(rec.id, oauthView) : undefined;
    const pendingCleanups = this.cleanups?.summary(rec.id);
    const check = rec.settingsCheck;
    const settingsErrors = check?.ok ? check.check(rec.settings).map((e) => e.message) : [];
    const optional = optionalPluginCapabilities(m);
    const ignoredNote = ignoredOptionalCapabilitiesNote(optional.ignored);
    const dependencies = this.dependencyInfo(rec);
    const dependents = this.resolution.dependents.get(rec.id) ?? [];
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
      status: this.statusOf(rec),
      ...(error ? { error } : {}),
      enabled: rec.enabled,
      ...(rec.needsRestart ? { needsRestart: true } : {}),
      capabilities: grantedPluginCapabilities(m),
      ...(optional.granted.length ? { optionalCapabilities: optional.granted } : {}),
      hasServer: !!m?.server, tools: this.ctxDeps.tools?.list(rec.id),
      // The ENTRY MODULE's URL, not the directory's: the SPA `import()`s this
      // string as-is, and the file's name is the manifest's to choose
      // (`client/main.js` is as valid as `client/index.js`).
      // Not advertised while the files on disk are newer than the loaded code
      // (see `filesReplaced`): the loader would import a bundle that 404s.
      ...(m?.client && !rec.filesReplaced ? { clientUrl: `/plugins/${rec.id}/${basename(m.client)}` } : {}),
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
      origin: this.originOf(rec),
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
      ...(this.originOf(rec) === "url" ? { autoUpdate: rec.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE } : {}),
    };
  }

  list(): PluginInfo[] {
    return [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id)).map((r) => this.info(r));
  }

  get(id: string): PluginInfo | undefined {
    const rec = this.records.get(id);
    return rec && this.info(rec);
  }

  /** What every plugin's `ctx.instance` is; `host.instance` reads it over HTTP. */
  instance(): PluginInstance | undefined {
    return this.ctxDeps.instance?.();
  }

  /* -------------------------------------------------------- contributions */

  /**
   * Plugins whose contributions are IN EFFECT: valid, compatible and enabled.
   * Activation phase is deliberately not consulted — a plugin whose server
   * module threw still has valid skills, and a contributions-only plugin has
   * no module to activate. Id order, which is also activation order, so a
   * name two plugins both claim is resolved the same way everywhere.
   */
  private contributing(): PluginRecord[] {
    return [...this.records.values()]
      // A blocked plugin is not running, and what it contributes may lean on
      // the dependency that is missing (a skill telling the agent to use a
      // backend that is not there) — so it contributes nothing, like one off.
      .filter((r) => r.manifest && !r.incompatible && r.enabled && r.phase !== "blocked")
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Contributed skills, each with the plugin it came from. */
  skills(): Array<{ pluginId: string; skill: SkillConfig }> {
    return this.contributing().flatMap((r) => r.contributions.skills.map((skill) => ({ pluginId: r.id, skill })));
  }

  /** Contributed instructions — injected between shipped and global. */
  instructions(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributing().flatMap((r) => r.contributions.instructions.map((file) => ({ pluginId: r.id, file })));
  }

  /** Contributed personas. */
  personas(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributing().flatMap((r) => r.contributions.personas.map((file) => ({ pluginId: r.id, file })));
  }

  /** Contributed modes, scope `plugin`, each stamped with its `pluginId`. */
  modes(): ModeConfig[] {
    const seen = new Set<string>();
    const out: ModeConfig[] = [];
    for (const r of this.contributing()) {
      for (const m of r.contributions.modes) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
      }
    }
    return out;
  }

  /**
   * Every declared MCP server from every VALID plugin — disabled ones too,
   * with `byDefault: false` — so the catalog can list what a toggle could turn
   * on. Selection for a session happens in `selectPluginMcpServers`.
   */
  mcpServers(): PluginMcpDeclaration[] {
    const out: PluginMcpDeclaration[] = [];
    for (const r of [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!r.manifest || r.incompatible) continue;
      for (const decl of r.contributions.mcpServers) {
        const on = r.enabled && r.phase !== "blocked";
        out.push({
          ...decl,
          byDefault: on,
          defaultReason: on
            ? `declared by plugin "${r.id}"`
            : r.enabled
              ? `off — plugin "${r.id}" is blocked: ${r.blockedReason ?? "a dependency is missing"}`
              : `off — plugin "${r.id}" is switched off in Settings → Plugins`,
        });
      }
    }
    return out;
  }

  /** The host API major, for the pane's "built for" text. */
  get apiVersion(): number {
    return PLUGIN_API_VERSION;
  }

  /**
   * The absolute directory served publicly at `/plugins/<id>/`, or undefined
   * when nothing should be: no such plugin, no `client` entry, invalid or
   * incompatible manifest, or the toggle is off. Deactivation (`setEnabled`
   * false) therefore also pulls the client bundle, which is the only "undo"
   * the browser half has — there is no deactivate hook on that side.
   *
   * Belt and braces over the schema: `PluginManifestSchema` already refuses a
   * `client` at the plugin root or beside the server module, but this is the
   * one place a path becomes a public directory, so it re-checks that the
   * resolved directory is strictly INSIDE the plugin dir and not the dir
   * itself. A manifest that somehow got past validation (hand-edited after
   * `load()`, a future schema relaxation) still cannot publish `plugin.yaml`.
   */
  clientRoot(id: string): string | undefined {
    const rec = this.records.get(id);
    const client = rec?.manifest?.client;
    if (!rec || !client || !rec.enabled || rec.incompatible) return undefined;
    // Installed (or toggled on) since boot and never activated: its server
    // half is not running, so its client half has nothing to talk to.
    if (rec.needsRestart && rec.phase !== "active") return undefined;
    if (rec.phase === "blocked") return undefined;
    if (rec.filesReplaced) return undefined;
    const base = resolve(rec.dir);
    const dir = resolve(base, manifestPathDir(client));
    if (dir === base || !dir.startsWith(base + sep)) return undefined;
    return dir;
  }

  /* ----------------------------------------------------------- mutations */

  /**
   * Flip the toggle. Off deactivates now; on only records the wish — hot
   * reload is out of scope, and a plugin whose module was already imported
   * once in this process cannot be re-imported fresh anyway.
   */
  async setEnabled(id: string, enabled: boolean): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    if (!enabled) {
      // Not while it (or anything that uses it) is still coming up: the
      // activation in flight would finish after the toggle and leave the
      // plugin running with its switch off.
      const busy = [rec, ...this.dependentsOf(id)].find((r) => this.starting(r));
      if (busy) throw new PluginLifecycleError(`"${busy.id}" is still starting — try again in a moment`, 409);
    }
    await this.store.updateSettings((current) => ({
      ...current,
      plugins: { ...current.plugins, [id]: { ...current.plugins?.[id], enabled } },
    }));
    rec.enabled = enabled;
    if (!enabled) {
      // What needs it goes first, deepest first, while it is still up to be
      // called — and as a `disable`, never an `uninstall`: a plugin whose
      // uninstall hook destroys what it made (proxmox-terminal's containers)
      // must only be told to put things away.
      for (const dep of this.requiredDependentsOf(id)) {
        if (dep.phase === "active" || dep.phase === "error") await this.deactivateOne(dep, "disable");
        if (dep.enabled && dep.manifest && !dep.incompatible && dep.phase !== "blocked") {
          dep.phase = "blocked";
          dep.blockedReason = dep.manifest.dependencies?.[id]
            ? `needs ${id}, which was switched off`
            : `needs a plugin that needs ${id}, which was switched off`;
          this.log(`[dispatch] plugin "${dep.id}" stopped: ${dep.blockedReason}`);
        }
      }
      if (rec.phase === "active" || rec.phase === "error" || rec.phase === "pending") {
        await this.deactivateOne(rec, "disable");
      }
      if (rec.phase === "blocked") rec.phase = "inactive";
      rec.needsRestart = false;
    } else if (rec.manifest && !rec.incompatible && rec.phase !== "active") {
      rec.needsRestart = true;
    }
    this.resolve();
    return this.info(rec);
  }

  /** What the background update check does with it — see `PluginAutoUpdateSchema`. */
  async setAutoUpdate(id: string, policy: PluginAutoUpdate): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    await this.store.updateSettings((current) => ({
      ...current,
      plugins: { ...current.plugins, [id]: { ...current.plugins?.[id], autoUpdate: policy } },
    }));
    rec.autoUpdate = policy;
    return this.info(rec);
  }

  /** Replace the plugin's settings and tell its `onChange` listeners. */
  /**
   * Replace a plugin's settings wholesale — `PUT /api/plugins/:id/settings`,
   * kept for callers that predate PATCH. Validated by the rule in
   * `checkPluginSettings`: refused only for a key this write changes.
   */
  async setSettings(id: string, settings: Record<string, unknown>): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    await this.writeSettings(rec, () => settings);
    return this.info(rec);
  }

  /**
   * Merge-patch a plugin's settings — `PATCH /api/plugins/:id/settings`, the
   * pane's form and `host.settings.set`. Only the keys in `patch` move, so a
   * form opened before the plugin stored something cannot erase it on save.
   */
  async patchSettings(id: string, patch: Record<string, unknown>): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    await this.writeSettings(rec, (stored) => applySettingsPatch(stored, patch));
    return this.info(rec);
  }

  /**
   * The one settings write path. `compute` runs against what is ON DISK under
   * the store's lock — not this instance's cached copy, which may predate a
   * write the other instance made — and the schema is enforced against that.
   */
  private async writeSettings(
    rec: PluginRecord,
    compute: (stored: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.settingsLock.run("settings", async () => {
      // `ctx.settings.set` is bound to the record it was activated with and
      // outlives an uninstall: a fetch in flight when the owner removes the
      // plugin with "also delete its data" resolves, calls `set`, and would
      // write the purged entry back — for a reinstall to pick up. Disabled or
      // deactivated is harmless (same record); gone is not.
      if (this.records.get(rec.id) !== rec) throw new PluginNotFound(rec.id);
      let next: Record<string, unknown> = {};
      await this.store.updateSettings((current) => {
        const stored = current.plugins?.[rec.id]?.settings ?? {};
        next = compute(stored);
        const { refused } = checkPluginSettings(rec.settingsCheck, stored, next);
        if (refused.length) throw new PluginSettingsInvalid(rec.id, refused);
        if (sameSettingsValue(stored, next)) return null;
        return { ...current, plugins: { ...current.plugins, [rec.id]: { ...current.plugins?.[rec.id], settings: next } } };
      });
      this.adoptSettings(rec, next);
      return next;
    });
  }

  /**
   * Take `next` as the plugin's settings and tell everyone — its `onChange`
   * listeners and every client (`plugin-settings`). A no-op when nothing
   * changed, which is also what stops a listener that writes back the same
   * value from looping.
   */
  private adoptSettings(rec: PluginRecord, next: Record<string, unknown>): void {
    if (sameSettingsValue(rec.settings, next)) return;
    rec.settings = next;
    for (const fn of rec.owned?.settingsListeners ?? []) {
      try {
        fn(next);
      } catch (err) {
        this.fault(`plugin "${rec.id}" settings listener threw`, err);
      }
    }
    this.ctxDeps.bus.publish({ type: "plugin-settings", plugin: rec.id, settings: next });
  }

  /**
   * Re-read every plugin's settings from config.json and adopt what changed.
   * Both instances share config/, and each caches settings for the
   * synchronous `ctx.settings.get()`; without this, a host list the dev
   * instance's plugin stored stayed invisible to the stable one until it
   * restarted.
   */
  async reconcileSettings(): Promise<void> {
    await this.settingsLock.run("settings", async () => {
      const entries = (await this.store.getSettings()).plugins ?? {};
      for (const rec of this.records.values()) this.adoptSettings(rec, entries[rec.id]?.settings ?? {});
    });
  }

  /**
   * Poll config.json for the other instance's writes (`watchFile`, as the
   * secret store does: the file is replaced by rename on every save, which
   * `fs.watch` loses track of on Windows). Stopped by `dispose()`.
   */
  watchSettings(): void {
    if (this.stopSettingsWatch) return;
    const file = this.store.settingsFilePath();
    const onChange = () => {
      void this.reconcileSettings().catch((err: unknown) => this.log(`[dispatch] plugin settings reload failed: ${describe(err)}`));
    };
    watchFile(file, { interval: SETTINGS_WATCH_MS, persistent: false }, onChange);
    this.stopSettingsWatch = () => {
      unwatchFile(file, onChange);
      this.stopSettingsWatch = undefined;
    };
  }

  /**
   * A plugin directory was written under the root while this process runs
   * (the Install button). Nothing is loaded — hot reload is out of scope, and
   * a plugin already imported once cannot be re-imported fresh — so the row
   * only learns `needsRestart`, the same flag a toggle-on sets:
   *
   *   - a NEW id gets a record that is listed but inert (phase `inactive`, no
   *     contributions, no processes) until the next boot discovers it for real;
   *   - an EXISTING id keeps running the code it already loaded; its row is
   *     flagged so the pane says the new files take effect on restart.
   */
  async noteInstalled(id: string): Promise<PluginInfo | undefined> {
    const existing = this.records.get(id);
    const settings = await this.store.settingsOrNull();
    const entry = settings?.plugins?.[id];
    if (existing) {
      existing.filesReplaced = true;
      const onDisk = (await discoverPlugins(this.configDir)).find((p) => p.id === id);
      existing.installedManifest = onDisk?.manifest;
      // An install replaces a link with a copy, and records where it came from.
      existing.linked = false;
      existing.source = entry?.source;
      // A switched-off plugin will not load on restart either; `setEnabled`
      // keeps `needsRestart` false for it, and so does this.
      if (existing.enabled) existing.needsRestart = true;
      return this.info(existing);
    }
    const found = (await discoverPlugins(this.configDir)).find((p) => p.id === id);
    if (!found) return undefined;
    const rec: PluginRecord = {
      ...found,
      builtin: false,
      enabled: entry?.enabled ?? true,
      phase: "inactive",
      needsRestart: true,
      settings: entry?.settings ?? {},
      ...(entry?.source ? { source: entry.source } : {}),
      ...(entry?.autoUpdate ? { autoUpdate: entry.autoUpdate } : {}),
      contributions: EMPTY_CONTRIBUTIONS,
    };
    this.records.set(id, rec);
    this.resolve();
    return this.info(rec);
  }

  /**
   * Record where a plugin came from. Host-owned config, written only here and
   * by the CLI — see `PluginSourceSchema` for why never the plugin dir. Every
   * other key of the entry (toggle, settings) is left as it is.
   */
  async recordSource(id: string, source: PluginSource): Promise<void> {
    await this.store.updateSettings((current) => ({
      ...current,
      plugins: { ...current.plugins, [id]: { ...current.plugins?.[id], source } },
    }));
    const rec = this.records.get(id);
    if (rec) rec.source = source;
  }

  /* ----------------------------------------------------------- uninstall */

  private uninstallable(id: string): PluginRecord {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    if (rec.builtin) throw new PluginLifecycleError(`"${id}" is built into Dispatch — switch it off instead`, 409);
    return rec;
  }

  /**
   * Exactly what `uninstall` would remove, so the confirm dialog can name it
   * instead of saying "and its data". kv rows and OAuth tokens are counted in
   * THIS instance's database; the other instance (stable vs dev) has its own.
   */
  async uninstallPreview(id: string): Promise<PluginUninstallPreview> {
    const rec = this.uninstallable(id);
    const entry = (await this.store.getSettings()).plugins?.[id];
    const db = this.store.stateDb;
    const kvKeys = (db.prepare("SELECT COUNT(*) AS n FROM plugin_kv WHERE plugin = ?").get(id) as { n: number }).n;
    const sharedKeys = this.ctxDeps.sharedState?.count(id) ?? 0;
    const oauth = (
      db.prepare("SELECT name FROM plugin_oauth_token WHERE plugin = ? ORDER BY name").all(id) as Array<{ name: string }>
    ).map((r) => r.name);
    // Secrets are named by the manifest and live in the GLOBAL store, where
    // nothing records who wrote them. One that another installed plugin also
    // lists is kept: deleting it would break that plugin, and the owner asked
    // to remove this one. A prefix entry names nothing by itself, so it is
    // expanded against what is stored — the keys `ctx.secrets.set` minted.
    const stored = (await this.ctxDeps.secrets.list()).filter((s) => s.scope === "global").map((s) => s.name);
    const declared = rec.manifest?.secrets ?? [];
    const exact = declared.filter((n) => !n.endsWith("*"));
    const minted = stored.filter((n) => !exact.includes(n) && pluginSecretAllowed(declared, n));
    const secrets: string[] = [];
    const sharedSecrets: PluginUninstallPreview["data"]["sharedSecrets"] = [];
    for (const name of [...exact.filter((n) => stored.includes(n)), ...minted]) {
      const alsoUsedBy = [...this.records.values()]
        .filter((r) => r.id !== id && pluginSecretAllowed(r.manifest?.secrets, name))
        .map((r) => r.id);
      if (alsoUsedBy.length) sharedSecrets.push({ name, alsoUsedBy });
      else secrets.push(name);
    }
    const linkTarget = rec.linked ? await realpath(rec.dir).catch(() => undefined) : undefined;
    return {
      id,
      name: rec.manifest?.name ?? id,
      origin: this.originOf(rec),
      dir: rec.dir,
      removes: rec.linked ? "link" : "directory",
      ...(linkTarget ? { linkTarget } : {}),
      active: rec.phase === "active",
      hasClient: !!rec.manifest?.client,
      // Named up front, so the dialog can say why Uninstall is refused before
      // the owner clicks it rather than after.
      usedBy: this.dependentsOf(id).map((r) => r.id),
      data: {
        settings: entry?.enabled !== undefined || Object.keys(entry?.settings ?? {}).length > 0,
        kvKeys,
        // Shared with the other instance: purging removes them for both. Only
        // said when there are some, like a box nobody needs to read otherwise.
        ...(sharedKeys ? { sharedKeys } : {}),
        secrets,
        sharedSecrets,
        oauth,
      },
    };
  }

  /**
   * Remove a plugin: deactivate it in place (the teardown a toggle-off runs —
   * routes, listeners and processes go, and its contributions vanish with the
   * record), then delete its directory, or only the link for a linked one.
   * The recorded source always goes. With `purge`, so does everything keyed
   * by its id outside the directory: the config entry, this instance's kv
   * rows and OAuth tokens, and the secrets it alone listed.
   *
   * Without `purge` the toggle and settings stay, so reinstalling the same id
   * picks up where it left off.
   */
  async uninstall(id: string, opts: { purge?: boolean } = {}): Promise<PluginUninstallResult> {
    const rec = this.uninstallable(id);
    if (rec.phase === "activating") {
      throw new PluginLifecycleError(`"${id}" is still activating — try again in a moment`, 409);
    }
    if (this.starting(rec)) {
      // `pending` at boot: removing it now runs none of its hooks, so an
      // uninstall that should have destroyed what it made would leave it.
      throw new PluginLifecycleError(`"${id}" is still starting — try again in a moment`, 409);
    }
    const users = this.dependentsOf(id);
    if (users.length) {
      // Never a cascade: uninstalling what depends on it would run THEIR
      // uninstall hooks (proxmox-terminal's destroys every container it made)
      // as a side effect of removing something else.
      const names = users.map((r) => `"${r.id}"`).join(", ");
      throw new PluginLifecycleError(
        `"${id}" is used by ${names} — uninstall ${users.length === 1 ? "it" : "them"} first, or switch "${id}" off instead`,
        409,
      );
    }
    const preview = await this.uninstallPreview(id);
    const wasRunning = rec.phase === "active" || rec.phase === "error";
    // Down BEFORE the files go: a process it started may hold its directory
    // open (Windows refuses to delete a process's cwd), and a `pending` record
    // must not be picked up by an `activateAll` still walking its snapshot.
    if (wasRunning || rec.phase === "pending") await this.deactivateOne(rec, "uninstall");
    rec.phase = "inactive";
    this.processHost?.unregister(id);
    try {
      await removePlugin(this.configDir, id);
    } catch (err) {
      throw new PluginLifecycleError(`could not remove ${rec.dir}: ${describe(err)}`, 500);
    }
    this.records.delete(id);
    this.resolve();
    // SSH key grants go on EVERY uninstall, purge or not. Settings and secrets
    // stay so a reinstall picks up where it left off; a credential stays with
    // the code it was handed to, and whatever is installed under this id next
    // must be granted it again by the owner. Re-granting is one click.
    await this.ctxDeps.ssh?.pluginRemoved(id).catch((err) => {
      this.fault(`plugin "${id}" uninstall: its SSH key grants were not removed`, err);
    });
    // Whatever it never managed to clean up is past saving: the code that
    // could run those hooks is gone, and a row nobody can retry would sit on
    // nothing forever. Its `onShutdown("uninstall")` above was the last word.
    this.cleanups?.dropPlugin(id);
    await this.store.updateSettings((current) => {
      const plugins = { ...current.plugins };
      if (opts.purge) {
        delete plugins[id];
      } else if (plugins[id]) {
        const { source: _dropped, ...rest } = plugins[id]!;
        if (Object.keys(rest).length) plugins[id] = rest;
        else delete plugins[id];
      }
      return { ...current, plugins };
    });
    let purged: PluginUninstallResult["purged"];
    if (opts.purge) {
      const db = this.store.stateDb;
      db.prepare("DELETE FROM plugin_kv WHERE plugin = ?").run(id);
      db.prepare("DELETE FROM plugin_oauth_token WHERE plugin = ?").run(id);
      try {
        this.ctxDeps.sharedState?.purge(id);
      } catch (err) {
        this.fault(`plugin "${id}" uninstall: its shared state was not deleted`, err);
      }
      const deleted: string[] = [];
      for (const name of preview.data.secrets) {
        try {
          await this.ctxDeps.secrets.delete({ scope: "global", name });
          deleted.push(name);
        } catch (err) {
          this.fault(`plugin "${id}" uninstall: secret ${name} was not deleted`, err);
        }
      }
      purged = {
        settings: preview.data.settings,
        kvKeys: preview.data.kvKeys,
        ...(preview.data.sharedKeys !== undefined ? { sharedKeys: preview.data.sharedKeys } : {}),
        secrets: deleted,
        oauth: preview.data.oauth,
      };
    }
    // The server half is gone. The browser half is not: a bundle an open tab
    // already imported has no unload hook (the same limit a toggle-off has),
    // so it lingers there until the tab reloads.
    const clientLoaded = preview.hasClient && rec.enabled && wasRunning;
    return {
      id,
      removed: preview.removes,
      deactivated: wasRunning,
      needsRestart: clientLoaded,
      ...(clientLoaded ? { note: "Its browser code stays loaded in tabs that are already open until they reload." } : {}),
      ...(purged ? { purged } : {}),
    };
  }

  /* ------------------------------------------------------------- routing */

  /**
   * Serve one request under `/api/plugins/<id>/…` from the plugin's table.
   * The wildcard in `routes/plugins.ts` is the only caller.
   */
  async handle(id: string, rest: string, req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
    const rec = this.records.get(id);
    if (!rec || !rec.enabled || !rec.manifest || rec.incompatible) {
      throw new HttpError(404, `no plugin "${id}" is enabled`);
    }
    if (rec.phase === "pending" || rec.phase === "activating") {
      // Still coming up: the client should retry, not conclude the route is gone. Sent and not
      // thrown: a thrown 5xx is logged as a fault, with a stack, and this is every start-up.
      return reply.code(503).header("retry-after", "2").send({ error: `plugin "${id}" is activating` });
    }
    if (rec.phase === "blocked") {
      throw new HttpError(404, `plugin "${id}" is blocked: ${rec.blockedReason ?? "a dependency is missing"}`);
    }
    if (rec.phase !== "active" || !rec.owned) throw new HttpError(404, `plugin "${id}" is not active`);
    const path = `/${rest.replace(/^\/+/, "")}`;
    const hit = rec.owned.routes.find(req.method as Parameters<OwnedResources["routes"]["find"]>[0], path);
    if (!hit) throw new HttpError(404, `no ${req.method} ${path} in plugin "${id}"`);
    // The table's params replace the wildcard's (`{ id, "*": … }`): a plugin
    // handler wrote `:chatId`, and that is what it should read back.
    (req as { params: unknown }).params = hit.params;
    const handler = (hit.store as { handler: ServerPluginRouteHandler }).handler;
    return handler(req, reply);
  }

  /* ------------------------------------------------------------ internals */

  private loggerFor(id: string): PluginLog {
    const prefix = `[plugin:${id}]`;
    return {
      info: (m) => this.log(`${prefix} ${m}`),
      warn: (m) => this.log(`${prefix} warning: ${m}`),
      error: (m, err) => this.fault(`${prefix} ${m}`, err ?? new Error(m)),
    };
  }

  /** Whether `load()` has run — the routes refuse to answer before it. */
  get isLoaded(): boolean {
    return this.loaded;
  }
}

/** A lifecycle request the host refuses (built-in, still activating) or could not carry out; `status` is the HTTP answer. */
export class PluginLifecycleError extends HttpError {
  constructor(message: string, status: number) {
    super(status, message);
  }
}

export class PluginNotFound extends HttpError {
  constructor(id: string) {
    super(404, `no plugin "${id}"`);
  }
}
