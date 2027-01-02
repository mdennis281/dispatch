/**
 * PluginService — the plugin host's lifecycle: discover, resolve enablement,
 * activate, run, deactivate. See docs/plugins.md → "Lifecycle".
 *
 * How each of these is done is in `service/`, a module per concern. Here is which
 * plugin comes up or goes down, and when, and the one object everyone else holds.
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  errorMessage,
  HttpError,
  PLUGIN_API_VERSION,
  PLUGIN_RECONCILE_BUDGET_MS,
  PLUGIN_SHUTDOWN_BUDGET_MS,
  applySettingsPatch,
  compilePluginSettingsSchema,
  type ModeConfig,
  type PluginInfo,
  type PluginInstance,
  type PluginLiveChat,
  type PluginShutdownReason,
  type PluginSource,
  type PluginUse,
  type PluginAutoUpdate,
  type PluginUninstallPreview,
  type PluginUninstallResult,
  type SkillConfig,
  grantedPluginCapabilities,
  type PluginDependencyNode,
} from "@dispatch/shared";
import { KeyedMutex } from "../store/fsq.js";
import type { Store } from "../store/index.js";
import { createRunnerView, dispatchPorts } from "./runner-view.js";
import { recordFault } from "../crash-log.js";
import type { InstructionFile, PluginContributionSource } from "../services/authored-config.js";
import {
  type OwnedResources,
  type PluginContextDeps,
  type ServerPluginRouteHandler,
} from "./context.js";
import {
  discoverPlugins,
  discoverPluginsAt,
  pluginsRoot,
  type DiscoveredPlugin,
} from "./manifest.js";
import { pluginOAuthManifestView, type PluginOAuthManifestView } from "./oauth.js";
import {
  EMPTY_CONTRIBUTIONS,
  readPluginContributions,
  type PluginMcpDeclaration,
} from "./contributions.js";
import { PluginProcessHost, type PluginProcessRunner } from "./processes.js";
import type { PluginCleanupQueue } from "./cleanup.js";
import { logger } from "../log.js";
import { withBudget } from "./service/budget.js";
import { PluginActivator } from "./service/activation.js";
import { PluginCode, type ImportPluginModule } from "./service/code.js";
import { PluginsContributed } from "./service/contributed.js";
import { PluginDependencies } from "./service/dependencies.js";
import { PluginLifecycleError, PluginNotFound } from "./service/errors.js";
import { PluginLinks } from "./service/links.js";
import { isDown, type PluginRecord } from "./service/record.js";
import { PreviousVersions } from "./service/previous.js";
import { PluginReloader } from "./service/reload.js";
import { PluginRows } from "./service/rows.js";
import { PluginSettingsFile } from "./service/settings.js";
import { PluginStopper } from "./service/stopping.js";
import { PluginUninstaller } from "./service/uninstall.js";

export { PluginLifecycleError, PluginNotFound, PluginSettingsInvalid } from "./service/errors.js";

const pluginLog = logger("plugins");
/** The wording `PluginService`'s own problem lines use — see the `this.log` default. */
const PROBLEM_LINE = /\b(?:warning|failed|blocked|stopped|overran|ignored|error)\b/i;

/** Spec budget for one `activate` (docs/plugins.md → "Lifecycle"). */
export const ACTIVATE_BUDGET_MS = 30_000;
/** Shorter on the way down: a deactivate that hangs must not hold a shutdown. */
export const DEACTIVATE_BUDGET_MS = 10_000;

export interface PluginServiceOptions {
  /** The config root — plugins live under `<configDir>/plugins/`. */
  configDir: string;
  /**
   * Where the BUILT-IN plugins live — `packages/plugins/` in the app payload.
   * Absent in tests that want only installed plugins.
   */
  shippedRoot?: string;
  store: Store;
  /** Where the running version of a plugin is kept while an update waits to be applied. A temporary folder when absent. */
  previousDir?: string;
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
  importModule?: ImportPluginModule;
  fault?: (kind: string, err: unknown) => void;
  log?: (line: string) => void;
}

/** Answered from memory, and asked while somebody waits for the dialog. */
const IN_USE_BUDGET_MS = 2_000;

const canStart = (rec: PluginRecord): boolean => rec.enabled && !!rec.manifest && !rec.incompatible;

export class PluginService implements PluginContributionSource {
  private readonly records = new Map<string, PluginRecord>();
  private readonly dependencies = new PluginDependencies(this.records);
  private readonly links: PluginLinks;
  private readonly activator: PluginActivator;
  private readonly stopper: PluginStopper;
  private readonly settingsFile: PluginSettingsFile;
  private readonly rows: PluginRows;
  private readonly contributed = new PluginsContributed(this.records);
  private readonly uninstaller: PluginUninstaller;
  private readonly previous: PreviousVersions;
  private readonly reloader: PluginReloader;
  /** Updates being applied: until each is done, a provider it registers is only away for a moment. */
  private readonly reloading = new Set<Promise<unknown>>();
  private readonly configDir: string;
  private readonly shippedRoot: string | undefined;
  private readonly store: Store;
  private readonly ctxDeps: PluginServiceOptions["context"];
  /** Present when the container handed over a runner; see {@link PluginServiceOptions.runner}. */
  private readonly processHost: PluginProcessHost | undefined;
  private readonly cleanups: PluginCleanupQueue | undefined;
  /** The server-wide `onShutdown` pass, memoised: `installShutdown` starts it, `dispose()` joins it. */
  private shuttingDown: Promise<void> | undefined;
  private readonly fault: (kind: string, err: unknown) => void;
  private readonly log: (line: string) => void;
  private loaded = false;
  /** Memoised `activateAll`, so a second call joins the first instead of re-running it. */
  private activating: Promise<void> | undefined;
  /** `activateAll` has walked every record — after this, `pending` means "never reached", not "about to be". */
  private activationDone = false;
  /**
   * Settles once no plugin that could still register a PROVIDER is waiting to
   * activate. Created up front rather than derived from `activating`, which
   * does not exist until `warm()` reaches `activateAll` — and `warm()` runs
   * `resume.restore()` before that, which can restart exactly the chat this
   * exists to hold. "Not started" must never read as "settled".
   */
  private readonly providersSettled: { promise: Promise<void>; resolve: () => void };
  private disposed = false;
  /** The plugins are going down with the server, not switched off. True before the first of them is told. */
  get goingDown(): boolean {
    return this.disposed;
  }
  /**
   * One switch of a plugin at a time. Switched on while its switch-off was still
   * running, it found the plugin "active" and asked for no restart, and the row
   * went on saying "active" when the switch-off had stopped it.
   */
  private readonly switching = new KeyedMutex();

  constructor(opts: PluginServiceOptions) {
    let settle!: () => void;
    this.providersSettled = { promise: new Promise<void>((r) => (settle = r)), resolve: () => settle() };
    this.configDir = opts.configDir;
    this.shippedRoot = opts.shippedRoot;
    this.store = opts.store;
    this.ctxDeps = opts.context;
    const deactivateBudgetMs = opts.deactivateBudgetMs ?? DEACTIVATE_BUDGET_MS;
    this.cleanups = opts.cleanups;
    this.fault = opts.fault ?? recordFault;
    // A plain-line interface shared with plugin code's own `ctx.log`; the lines
    // that report a problem say so in words, and go out at warn.
    this.log = opts.log ??
      ((line) => (PROBLEM_LINE.test(line) ? pluginLog.warn(line) : pluginLog.info(line)));
    // The parts get `fault` and `log` as calls, not as what they are right now:
    // tests replace `fault` on a service that is already built.
    this.links = new PluginLinks({
      records: this.records,
      dependencyInfo: (rec) => this.dependencies.dependencyInfo(rec),
      deactivateBudgetMs,
      fault: (kind, err) => this.fault(kind, err),
    });
    this.processHost = opts.runner
      ? new PluginProcessHost({ runner: opts.runner, portFree: opts.portFree, log: this.log })
      : undefined;
    const processHost = this.processHost;
    const runnerView =
      opts.runner && processHost
        ? createRunnerView({
            runner: opts.runner,
            declared: () => processHost.allDeclared(),
            dispatchPorts: async () => (await this.ctxDeps.dispatchPorts?.()) ?? dispatchPorts({}),
          })
        : undefined;
    this.stopper = new PluginStopper({
      links: this.links,
      shutdownWaves: (recs) => this.dependencies.shutdownWaves(recs),
      processHost,
      deactivateBudgetMs,
      shutdownBudgetMs: opts.shutdownBudgetMs ?? PLUGIN_SHUTDOWN_BUDGET_MS,
      log: (line) => this.log(line),
      fault: (kind, err) => this.fault(kind, err),
    });
    this.settingsFile = new PluginSettingsFile({
      records: this.records,
      store: this.store,
      ctxDeps: this.ctxDeps,
      log: (line) => this.log(line),
      fault: (kind, err) => this.fault(kind, err),
    });
    this.activator = new PluginActivator({
      ctxDeps: this.ctxDeps,
      store: this.store,
      processHost,
      runnerView,
      writeSettings: (rec, compute) => this.settingsFile.writeSettings(rec, compute),
      links: this.links,
      stopper: this.stopper,
      cleanups: this.cleanups,
      liveChats:
        opts.liveChats ??
        (async () =>
          (await this.store.listChats()).map((c) => ({
            id: c.id,
            projectId: c.projectId,
            ...(c.archived ? { archived: true } : {}),
          }))),
      importModule: opts.importModule ?? new PluginCode().import,
      activateBudgetMs: opts.activateBudgetMs ?? ACTIVATE_BUDGET_MS,
      reconcileBudgetMs: opts.reconcileBudgetMs ?? PLUGIN_RECONCILE_BUDGET_MS,
      disposed: () => this.disposed,
      log: (line) => this.log(line),
      fault: (kind, err) => this.fault(kind, err),
    });
    this.rows = new PluginRows({
      dependencies: this.dependencies,
      cleanups: this.cleanups,
      ctxDeps: this.ctxDeps,
    });
    this.previous = new PreviousVersions(
      opts.previousDir ?? join(tmpdir(), `dispatch-plugin-previous-${process.pid}`),
      this.configDir,
    );
    this.reloader = new PluginReloader({
      records: this.records,
      dependencies: this.dependencies,
      stopper: this.stopper,
      previous: this.previous,
      start: async (rec) => {
        const fresh = (await this.reread(rec)) ?? rec;
        if (canStart(fresh)) await this.startUnlessBlocked(fresh);
        return fresh;
      },
      startWaiting: (id, failed) => this.startWaiting(id, failed),
      recordSource: (id, source) => this.recordSource(id, source),
      disposed: () => this.disposed,
      log: (line) => this.log(line),
    });
    this.uninstaller = new PluginUninstaller({
      configDir: this.configDir,
      records: this.records,
      store: this.store,
      dependencies: this.dependencies,
      starting: (rec) => this.starting(rec),
      stopper: this.stopper,
      previous: this.previous,
      processHost,
      cleanups: this.cleanups,
      ctxDeps: this.ctxDeps,
    });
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
      this.records.set(found.id, await this.recordOf(found, builtin, settings));
    }
    this.dependencies.resolve();
    // A plugin whose required dependency is not there is decided before
    // anything runs: it is never activated, and its row says which and why.
    for (const [id, reason] of this.dependencies.resolution.blocked) {
      const rec = this.records.get(id);
      if (rec?.phase !== "pending") continue;
      rec.phase = "blocked";
      rec.blockedReason = reason;
    }
    this.loaded = true;
  }

  /** A plugin found on disk, before anything of it runs. */
  private async recordOf(found: DiscoveredPlugin, builtin: boolean, settings: Awaited<ReturnType<Store["settingsOrNull"]>>): Promise<PluginRecord> {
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
    const rec: PluginRecord = {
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
    };
    if (contributions.processes.length) {
      this.processHost?.register(found.id, found.dir, contributions.processes);
    } else {
      // An update may have dropped them, and the old ones could still be started.
      this.processHost?.unregister(found.id);
    }
    return rec;
  }

  /** See `PluginDependencies.dependencyNodes`. */
  dependencyNodes(): Array<PluginDependencyNode & { name?: string }> {
    return this.dependencies.dependencyNodes();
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
    for (const rec of this.dependencies.ordered()) {
      if (this.disposed) return;
      // A built-in whose dependency is not up yet waits for `activateAll`,
      // which walks the same order; it is not blocked for being early.
      if (rec.builtin && rec.phase === "pending" && !rec.contributions.processes.length && !this.dependencies.unmetDependency(rec)) {
        await this.activator.activateOne(rec);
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
    const { promise } = this.providersSettled;
    return this.reloading.size ? Promise.allSettled([promise, ...this.reloading]).then(() => undefined) : promise;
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
        for (const rec of this.dependencies.ordered()) {
          if (this.disposed) return;
          if (rec.phase !== "pending") continue;
          await this.startUnlessBlocked(rec);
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

  /**
   * The server is going down: every active plugin's `onShutdown`, with the
   * real reason. Called by `installShutdown` BEFORE `app.close()` — inside
   * `dispose()` there is no way to know a restart from a stop — and joined by
   * `dispose()`, which falls back to `stop` for a teardown that never came
   * through there (tests, an embedded server). Memoised: the first reason
   * wins. Never rejects.
   */
  shutdown(reason: Extract<PluginShutdownReason, "restart" | "stop">): Promise<void> {
    this.shuttingDown ??= this.stopper.runShutdownHooks([...this.records.values()], reason);
    return this.shuttingDown;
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
    this.settingsFile.stopSettingsWatch?.();
    // Nothing more will activate; release anything still waiting on it.
    this.providersSettled.resolve();
    // Joins the pass `installShutdown` already started with the real reason;
    // a teardown that did not come through there is a stop.
    await this.shutdown("stop");
    // Reverse dependency order: a plugin goes down before the one it uses.
    const recs = this.dependencies.ordered().reverse();
    for (const rec of recs) {
      if (rec.phase === "active" || rec.phase === "error") await this.stopper.deactivateOne(rec);
    }
  }

  /* ------------------------------------------------------------- queries */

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

  info(rec: PluginRecord): PluginInfo {
    return this.rows.info(rec);
  }

  list(): PluginInfo[] {
    const recs = [...this.records.values(), ...this.uninstaller.leftovers()];
    return recs.sort((a, b) => a.id.localeCompare(b.id)).map((r) => this.info(r));
  }

  get(id: string): PluginInfo | undefined {
    const rec = this.records.get(id) ?? this.uninstaller.leftovers().find((r) => r.id === id);
    return rec && this.info(rec);
  }

  /** What every plugin's `ctx.instance` is; `host.instance` reads it over HTTP. */
  instance(): PluginInstance | undefined {
    return this.ctxDeps.instance?.();
  }

  /* -------------------------------------------------------- contributions */

  skills(): Array<{ pluginId: string; skill: SkillConfig }> {
    return this.contributed.skills();
  }

  instructions(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributed.instructions();
  }

  personas(): Array<{ pluginId: string; file: InstructionFile }> {
    return this.contributed.personas();
  }

  modes(): ModeConfig[] {
    return this.contributed.modes();
  }

  /** Of disabled plugins too, switched off, so that the catalog can list them. */
  mcpServers(): PluginMcpDeclaration[] {
    return this.contributed.mcpServers();
  }

  /** The folder served publicly at `/plugins/<id>/`, or undefined when nothing should be. */
  clientRoot(id: string): string | undefined {
    return this.contributed.clientRoot(id);
  }

  /** The host API major, for the pane's "built for" text. */
  get apiVersion(): number {
    return PLUGIN_API_VERSION;
  }

  /* ----------------------------------------------------------- mutations */

  /**
   * Flip the toggle, now. Off takes down what needs it too, and on brings those
   * back. On reads the plugin's folder again: it may hold an update, or a linked
   * working tree that was edited, and it is the files there that start.
   */
  async setEnabled(id: string, enabled: boolean): Promise<PluginInfo> {
    // Before the lock, which keeps every id it is given.
    if (!this.records.has(id)) throw new PluginNotFound(id);
    return this.switching.run(id, () => this.switchTo(id, enabled));
  }

  private async switchTo(id: string, enabled: boolean): Promise<PluginInfo> {
    const rec = this.records.get(id);
    if (!rec) throw new PluginNotFound(id);
    if (!enabled) {
      // Not while it (or anything that uses it) is still coming up: the
      // activation in flight would finish after the toggle and leave the
      // plugin running with its switch off.
      const busy = [rec, ...this.dependencies.dependentsOf(id)].find((r) => this.starting(r));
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
      for (const dep of this.dependencies.requiredDependentsOf(id)) {
        if (dep.phase === "active" || dep.phase === "error") await this.stopper.deactivateOne(dep, "disable");
        if (dep.enabled && dep.manifest && !dep.incompatible && dep.phase !== "blocked") {
          dep.phase = "blocked";
          dep.blockedReason = dep.manifest.dependencies?.[id]
            ? `needs ${id}, which was switched off`
            : `needs a plugin that needs ${id}, which was switched off`;
          this.log(`[dispatch] plugin "${dep.id}" stopped: ${dep.blockedReason}`);
        }
      }
      if (rec.phase === "active" || rec.phase === "error" || rec.phase === "pending") {
        await this.stopper.deactivateOne(rec, "disable");
      }
      if (rec.phase === "blocked") rec.phase = "inactive";
      rec.needsRestart = false;
    } else if (isDown(rec)) {
      const fresh = (await this.reread(rec)) ?? rec;
      await this.startNow(fresh);
      return this.info(fresh);
    }
    this.dependencies.resolve();
    return this.info(rec);
  }

  /**
   * The plugin as it is on disk now, in place of its record. Only for one that is
   * down. Undefined when there is none. A built-in does not change while the server runs.
   */
  private async reread({ id, builtin }: Pick<PluginRecord, "id" | "builtin">): Promise<PluginRecord | undefined> {
    this.dependencies.resolve();
    if (builtin) return this.records.get(id);
    const found = (await discoverPlugins(this.configDir)).find((p) => p.id === id);
    if (!found) return undefined;
    const rec = await this.recordOf(found, false, await this.store.settingsOrNull());
    this.records.set(id, rec);
    this.dependencies.resolve();
    return rec;
  }

  /**
   * Start a plugin that was switched on or installed while the server runs, and
   * then every plugin that was blocked for want of it. Those are read anew too:
   * they may have been updated along with it, or while they were down.
   */
  private async startNow(rec: PluginRecord): Promise<void> {
    if (!canStart(rec)) return;
    rec.needsRestart = false;
    rec.phase = "pending";
    // Before `warm()`: `activateAll` is still to come, and takes every pending one.
    if (!this.activating) return;
    // One plugin at a time, and not in among those of the boot.
    await this.activating;
    if (this.disposed || rec.phase !== "pending") return;
    await this.startUnlessBlocked(rec);
    const mayGoOn = () => rec.phase === "active" && !this.disposed;
    for (const { id } of this.dependencies.requiredDependentsOf(rec.id).reverse()) {
      if (!mayGoOn()) return;
      await this.startWaiting(id);
    }
  }

  /**
   * Start a plugin that was blocked, now that what it waited for may be there. In turn
   * with its own switch. Waiting on that while holding the other plugin's cannot come
   * round in a circle: plugins that need each other never get to run.
   */
  private startWaiting(id: string, failed?: (rec: PluginRecord) => Promise<unknown>): Promise<void> {
    return this.switching.run(id, async () => {
      const waiting = this.records.get(id);
      if (this.disposed || waiting?.phase !== "blocked") return;
      const dep = (await this.reread(waiting)) ?? waiting;
      if (canStart(dep)) await this.startUnlessBlocked(dep);
      if (dep.enabled && dep.phase !== "active" && !this.disposed) await failed?.(dep);
    });
  }

  /* ------------------------------------------------------------- updates */

  /** The running plugins that restart when `id` does, itself among them. Empty when it is not running. */
  restartsWith(id: string): PluginInfo[] {
    const rec = this.records.get(id);
    return rec?.phase === "active" ? this.reloader.group(rec).map((r) => this.info(r)) : [];
  }

  /** A provider whose plugin is being restarted: still there, and about to go for a moment. */
  restartingProvider(kind: string): boolean {
    return [...this.records.values()].some((r) => r.goingForUpdate && !!r.owned?.providers.has(kind));
  }

  /** The providers a running plugin registered. */
  providersOf(id: string): string[] {
    return [...(this.records.get(id)?.owned?.providers ?? [])];
  }

  /**
   * What a running plugin says it is busy with (`inUse`), or undefined when it does not
   * say: it has no such hook, or the hook failed or took too long. One without server
   * code has nothing to be busy with.
   */
  async inUse(id: string): Promise<PluginUse[] | undefined> {
    const rec = this.records.get(id);
    if (!rec?.manifest?.server) return [];
    const ask = rec.module?.inUse;
    if (!ask) return undefined;
    try {
      const said = await withBudget(Promise.resolve().then(() => ask.call(rec.module)), IN_USE_BUDGET_MS, "inUse()");
      return said.map(({ what, chatId }) => ({ what: String(what), ...(typeof chatId === "string" ? { chatId } : {}) }));
    } catch (err) {
      this.log(`[dispatch] plugin "${id}" inUse failed: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /**
   * Restart a running plugin from what is on disk: an update, or a linked working tree.
   * When the new version does not start the old one is put back, and the row has the
   * reason as `updateError`. Ends nothing of the chats that use it; `PluginApply` does.
   */
  async reload(id: string): Promise<PluginInfo> {
    const known = this.records.get(id);
    if (!known) throw new PluginNotFound(id);
    const run = this.switching.run(this.reloader.leadOf(known).id, async () => {
      const rec = this.records.get(id);
      if (!rec) throw new PluginNotFound(id);
      if (rec.builtin) throw new PluginLifecycleError(`"${id}" is built into Dispatch and updates with it`, 409);
      const group = new Set(this.reloader.group(rec).flatMap((r) => [r, ...this.dependencies.allDependentsOf(r.id)]));
      const busy = [...group].find((r) => this.starting(r));
      if (busy) throw new PluginLifecycleError(`"${busy.id}" is still starting — try again in a moment`, 409);
      if (rec.phase !== "active") throw new PluginLifecycleError(`"${id}" is not running`, 409);
      for (const r of group) this.ctxDeps.tools?.setRestarting?.(r.id, true);
      try {
        await this.reloader.reload(rec);
        return this.info(this.records.get(id) ?? rec);
      } finally {
        for (const r of group) this.ctxDeps.tools?.setRestarting?.(r.id, false);
      }
    });
    this.reloading.add(run);
    try {
      return await run;
    } finally {
      this.reloading.delete(run);
    }
  }

  private startUnlessBlocked(rec: PluginRecord): Promise<void> | void {
    // Judged NOW, not from the boot-time resolution: a provider that
    // threw, overran its budget or was switched off a moment ago is not
    // there to use, and a consumer started against it would find nothing.
    const unmet = this.dependencies.unmetDependency(rec);
    if (!unmet) {
      const started = this.activator.activateOne(rec);
      if (!this.previous.has(rec.id)) return started;
      return started.then(() => (rec.phase === "active" ? this.previous.forget(rec.id) : undefined));
    }
    this.dependencies.block(rec, unmet);
    this.log(`[dispatch] plugin "${rec.id}" is blocked: ${rec.blockedReason}`);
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
    await this.settingsFile.writeSettings(rec, () => settings);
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
    await this.settingsFile.writeSettings(rec, (stored) => applySettingsPatch(stored, patch));
    return this.info(rec);
  }

  /** Adopt what the other instance wrote to config.json. */
  reconcileSettings(): Promise<void> {
    return this.settingsFile.reconcileSettings();
  }

  /** Do so whenever that file changes, until `dispose()`. */
  watchSettings(): void {
    this.settingsFile.watchSettings();
  }

  /**
   * Before an install copies anything: a plugin starts with none of the SSH keys that another
   * had under its id. `over` says whether there is a folder to replace.
   *
   * Only an update of a plugin that is still installed keeps its grants. An uninstall removes
   * them, but it can fail before it gets there, and a folder deleted by hand takes nothing with
   * it. Whatever was installed under that id next then got the keys, unasked.
   *
   * First and not last, because a refusal has to leave nothing behind. With the files in place,
   * the next start would load the plugin with the grants that could not be revoked.
   */
  async prepareInstall(id: string, over: boolean): Promise<void> {
    const rec = this.records.get(id);
    if (rec && over && !rec.uninstallFailed) {
      if (rec.phase === "active" && !rec.linked) {
        // Without it the update can still be applied, and only not be taken back.
        await this.previous.keep(rec).catch(pluginLog.swallow("the running version was not kept for an update to fall back on", { plugin: id }));
      }
      return;
    }
    let keys: string[] | undefined;
    try {
      keys = await this.ctxDeps.ssh?.pluginRemoved(id);
    } catch (err) {
      throw new PluginLifecycleError(
        `"${id}" was not installed, because SSH key grants left by an earlier plugin with this id could not be revoked: ${errorMessage(err)}`,
        500,
      );
    }
    if (keys?.length) {
      pluginLog.warn("revoked the SSH key grants an earlier plugin left under the id of one being installed", { plugin: id, keys });
    }
  }

  /**
   * A plugin directory was written under the root while this process runs
   * (the Install button). One that is not running, new or not, starts from the
   * files that are there now. One that is keeps running the code it loaded, and
   * its row says that the new files take effect on a restart.
   */
  async noteInstalled(id: string): Promise<PluginInfo | undefined> {
    return this.switching.run(id, () => this.adoptInstalled(id));
  }

  private async adoptInstalled(id: string): Promise<PluginInfo | undefined> {
    const existing = this.records.get(id);
    if (!existing || isDown(existing)) {
      const rec = await this.reread({ id, builtin: false });
      if (!rec) return existing && this.info(existing);
      await this.startNow(rec);
      return this.info(rec);
    }
    const settings = await this.store.settingsOrNull();
    existing.filesReplaced = true;
    existing.updateError = existing.updateErrorSha = undefined; // Said of the one before this.
    const onDisk = (await discoverPlugins(this.configDir)).find((p) => p.id === id);
    existing.installedManifest = onDisk?.manifest;
    // An install replaces a link with a copy, and records where it came from.
    existing.linked = false;
    existing.source = settings?.plugins?.[id]?.source;
    existing.needsRestart = true;
    return this.info(existing);
  }

  /**
   * Record where a plugin came from. Host-owned config, written only here and
   * by the CLI — see `PluginSourceSchema` for why never the plugin dir. Every
   * other key of the entry (toggle, settings) is left as it is.
   */
  async recordSource(id: string, source: PluginSource | undefined): Promise<void> {
    await this.store.updateSettings((current) => ({
      ...current,
      plugins: { ...current.plugins, [id]: { ...current.plugins?.[id], source } },
    }));
    const rec = this.records.get(id);
    if (rec) rec.source = source;
  }

  /* ----------------------------------------------------------- uninstall */

  /** Exactly what `uninstall` would remove. */
  uninstallPreview(id: string): Promise<PluginUninstallPreview> {
    return this.uninstaller.uninstallPreview(id);
  }

  async uninstall(id: string, opts: { purge?: boolean } = {}): Promise<PluginUninstallResult> {
    // Before the lock, which keeps every id it is given.
    if (!this.get(id)) throw new PluginNotFound(id);
    // In turn with the switch: switched on while its folder was being deleted, it
    // would start from what was left of it.
    return this.switching.run(id, () => this.uninstaller.uninstall(id, opts));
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

  /** Whether `load()` has run — the routes refuse to answer before it. */
  get isLoaded(): boolean {
    return this.loaded;
  }
}
