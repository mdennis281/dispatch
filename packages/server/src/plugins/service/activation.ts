/**
 * Bringing a plugin up: importing it, handing it its context, running `activate`
 * within its budget, and afterwards the `reconcile` nobody waits for. Which plugin
 * comes up, and when, is `PluginService`'s to say.
 */
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorMessage, applySettingsPatch, type PluginContext, type PluginLiveChat, type PluginLog, type PluginModule } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import type { PluginCleanupQueue } from "../cleanup.js";
import { buildPluginContext, newOwnedResources } from "../context.js";
import type { PluginProcessHost } from "../processes.js";
import type { PluginServiceOptions } from "../service.js";
import { withBudget } from "./budget.js";
import type { ImportPluginModule } from "./code.js";
import type { PluginLinks } from "./links.js";
import type { PluginRecord } from "./record.js";
import type { PluginStopper } from "./stopping.js";

/** The host is running its TypeScript sources (tsx in `pnpm dev`), not `dist/`. */
const RUNNING_FROM_SOURCE = fileURLToPath(import.meta.url).endsWith(".ts");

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

export interface PluginActivatorDeps {
  /** Everything the plugin's context adapts over, minus what is made per plugin here. */
  ctxDeps: PluginServiceOptions["context"];
  store: Store;
  processHost: PluginProcessHost | undefined;
  /** `ctx.runner`, one view shared by every plugin that declares `runner`. */
  runnerView: PluginContext["runner"];
  writeSettings: (
    rec: PluginRecord,
    compute: (stored: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  links: Pick<PluginLinks, "dependencyBindings" | "closeLinks">;
  stopper: Pick<PluginStopper, "teardown" | "stopProcesses">;
  cleanups: PluginCleanupQueue | undefined;
  liveChats: () => Promise<PluginLiveChat[]>;
  importModule: ImportPluginModule;
  activateBudgetMs: number;
  reconcileBudgetMs: number;
  /** The host is going away. Asked again after every wait. */
  disposed: () => boolean;
  log: (line: string) => void;
  fault: (kind: string, err: unknown) => void;
}

export class PluginActivator {
  constructor(private readonly deps: PluginActivatorDeps) {}

  async activateOne(rec: PluginRecord): Promise<void> {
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
      const ns = await withBudget(this.deps.importModule(url, rec), this.deps.activateBudgetMs, "import");
      const mod = moduleOf(ns);
      if (!mod) throw new Error(`${manifest.server} does not export activate()`);
      rec.module = mod;
      const ctx = buildPluginContext(
        manifest,
        rec.dir,
        {
          ...this.deps.ctxDeps,
          store: this.deps.store,
          log,
          settings: () => rec.settings,
          setSettings: (patch) => this.deps.writeSettings(rec, (stored) => applySettingsPatch(stored, patch)),
          processes: this.deps.processHost?.for(rec.id),
          runner: this.deps.runnerView,
          ...this.deps.links.dependencyBindings(rec, owned),
        },
        owned,
      );
      // Autostart BEFORE `activate` runs, so a module that talks to its own
      // process from `activate` (health-check it, read its port from
      // `ctx.processes.list()`) finds it already up.
      await this.autostartProcesses(rec, log);
      await withBudget(Promise.resolve(mod.activate(ctx)), this.deps.activateBudgetMs, "activate()");
      if (this.deps.disposed()) {
        // The host went away while this one was coming up. `dispose()` does not
        // wait for an activate in flight (a hung one would hold the shutdown
        // for its whole budget), so the late arrival tears itself down here.
        this.deps.stopper.teardown(rec);
        this.deps.links.closeLinks(rec);
        await this.deps.stopper.stopProcesses(rec);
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
      rec.activationError = errorMessage(err);
      // A half-activated provider serves nothing: an export it registered
      // before throwing may close over state that never finished.
      rec.exports = undefined;
      this.deps.fault(`plugin "${rec.id}" failed to activate`, err);
      // Whatever it registered before throwing is as dead as the plugin —
      // its processes included, and any link it opened to a dependency.
      this.deps.stopper.teardown(rec);
      this.deps.links.closeLinks(rec);
      await this.deps.stopper.stopProcesses(rec);
    }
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
      const budget = this.deps.reconcileBudgetMs;
      const timer = setTimeout(() => ac.abort(new Error(`reconcile budget of ${budget}ms exceeded`)), budget);
      timer.unref?.();
      try {
        const chats = await this.deps.liveChats();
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
        if (rec.phase === "active" && !this.deps.disposed()) this.deps.fault(`plugin "${rec.id}" reconcile failed`, err);
      } finally {
        clearTimeout(timer);
        if (rec.reconcileAbort === ac) rec.reconcileAbort = undefined;
      }
    }
    if (this.deps.disposed() || rec.phase !== "active") return;
    await this.deps.cleanups?.retry({ plugin: rec.id }).catch((err: unknown) => {
      this.deps.fault(`plugin "${rec.id}" cleanup retry failed`, err);
    });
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
    if (!this.deps.processHost || !rec.contributions.processes.length) return;
    await this.deps.processHost.autostart(rec.id, (id, err) => {
      log.error(`process "${id}" failed to start: ${errorMessage(err)}`, err);
    });
  }

  private loggerFor(id: string): PluginLog {
    const prefix = `[plugin:${id}]`;
    return {
      info: (m) => this.deps.log(`${prefix} ${m}`),
      warn: (m) => this.deps.log(`${prefix} warning: ${m}`),
      error: (m, err) => this.deps.fault(`${prefix} ${m}`, err ?? new Error(m)),
    };
  }
}
