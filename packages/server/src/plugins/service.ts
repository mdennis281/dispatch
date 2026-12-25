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
import { unwatchFile, watchFile } from "node:fs";
import { realpath } from "node:fs/promises";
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
  pluginSecretAllowed,
  type ModeConfig,
  type PluginInfo,
  type PluginInstance,
  type PluginLiveChat,
  type PluginOrigin,
  type PluginShutdownReason,
  type PluginSource,
  type PluginAutoUpdate,
  DEFAULT_PLUGIN_AUTO_UPDATE,
  type PluginUninstallPreview,
  type PluginUninstallResult,
  type SkillConfig,
  grantedPluginCapabilities,
  optionalPluginCapabilities,
  ignoredOptionalCapabilitiesNote,
  type PluginDependencyNode,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { createRunnerView, dispatchPorts } from "./runner-view.js";
import { KeyedMutex } from "../store/fsq.js";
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
  removePlugin,
  withoutCredentials,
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
import { PluginActivator } from "./service/activation.js";
import { PluginDependencies } from "./service/dependencies.js";
import { describe, PluginLifecycleError, PluginNotFound, PluginSettingsInvalid } from "./service/errors.js";
import { PluginLinks } from "./service/links.js";
import { statusOf, type PluginRecord } from "./service/record.js";
import { PluginStopper } from "./service/stopping.js";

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

/** How often the shared config.json is polled for the other instance's writes — the secrets watcher's interval. */
const SETTINGS_WATCH_MS = 2_000;

export class PluginService implements PluginContributionSource {
  private readonly records = new Map<string, PluginRecord>();
  private readonly dependencies = new PluginDependencies(this.records);
  private readonly links: PluginLinks;
  private readonly activator: PluginActivator;
  private readonly stopper: PluginStopper;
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
    this.activator = new PluginActivator({
      ctxDeps: this.ctxDeps,
      store: this.store,
      processHost,
      runnerView,
      writeSettings: (rec, compute) => this.writeSettings(rec, compute),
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
      importModule: opts.importModule ?? ((url) => import(url)),
      activateBudgetMs: opts.activateBudgetMs ?? ACTIVATE_BUDGET_MS,
      reconcileBudgetMs: opts.reconcileBudgetMs ?? PLUGIN_RECONCILE_BUDGET_MS,
      disposed: () => this.disposed,
      log: (line) => this.log(line),
      fault: (kind, err) => this.fault(kind, err),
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
        for (const rec of this.dependencies.ordered()) {
          if (this.disposed) return;
          if (rec.phase !== "pending") continue;
          // Judged NOW, not from the boot-time resolution: a provider that
          // threw, overran its budget or was switched off a moment ago is not
          // there to use, and a consumer started against it would find nothing.
          const unmet = this.dependencies.unmetDependency(rec);
          if (unmet) {
            this.dependencies.block(rec, unmet);
            this.log(`[dispatch] plugin "${rec.id}" is blocked: ${rec.blockedReason}`);
          } else {
            await this.activator.activateOne(rec);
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
    this.stopSettingsWatch?.();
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
    const dependencies = this.dependencies.dependencyInfo(rec);
    const dependents = this.dependencies.resolution.dependents.get(rec.id) ?? [];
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
    } else if (rec.manifest && !rec.incompatible && rec.phase !== "active") {
      rec.needsRestart = true;
    }
    this.dependencies.resolve();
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
    this.dependencies.resolve();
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
      usedBy: this.dependencies.dependentsOf(id).map((r) => r.id),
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
    const users = this.dependencies.dependentsOf(id);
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
    if (wasRunning || rec.phase === "pending") await this.stopper.deactivateOne(rec, "uninstall");
    rec.phase = "inactive";
    this.processHost?.unregister(id);
    try {
      await removePlugin(this.configDir, id);
    } catch (err) {
      throw new PluginLifecycleError(`could not remove ${rec.dir}: ${describe(err)}`, 500);
    }
    this.records.delete(id);
    this.dependencies.resolve();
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

  /** Whether `load()` has run — the routes refuse to answer before it. */
  get isLoaded(): boolean {
    return this.loaded;
  }
}
