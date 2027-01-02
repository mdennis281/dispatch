/**
 * Each active plugin's client half, loaded into this tab and kept as the server has it.
 *
 * Once the auth gate has let the app through, and again whenever the server says that
 * plugins changed or the socket is back: fetch `GET /api/plugins`, take out what should
 * not be here any more, and for each ACTIVE plugin whose client URL is new, install the
 * globals shim, `import()` the entry and call `activate(host)`. The URL has a version in
 * it, so a URL that is the same is the same code. A plugin that fails to import or throws
 * from `activate` gets a toast naming it and is skipped; the next plugin still loads and
 * the app never notices. That isolation is the whole contract: a plugin is code the repo
 * cannot test.
 *
 * `/* @vite-ignore *\/` on the import: the URL is runtime data, and Vite
 * would otherwise try to resolve it at build time and warn about every
 * dynamic import it cannot analyse.
 *
 * The status filter matters: `GET /api/plugins` lists a client URL for any
 * manifest with a `client` entry, including one whose server half failed to
 * activate (`error`). Loading its client half would hand the user a control
 * whose every request 404s, so only `active` plugins load.
 */
import type { ClientPluginModule, PluginInfo, PluginInstance } from "@dispatch/shared";
import type { UnloadableHost } from "./unload.js";

/** The `activate` export, from the namespace, a default export, or a `plugin` export. Mirrors the server's `moduleOf`. */
export function clientModuleOf(ns: unknown): ClientPluginModule | undefined {
  const candidates = [ns, (ns as { default?: unknown })?.default, (ns as { plugin?: unknown })?.plugin];
  for (const c of candidates) {
    if (c && typeof c === "object" && typeof (c as { activate?: unknown }).activate === "function") {
      return c as ClientPluginModule;
    }
  }
  return undefined;
}

export interface LoadDeps {
  list(): Promise<PluginInfo[]>;
  /** `host.instance`, read once alongside the list. A failure leaves it absent and loads the plugins anyway. */
  instance?(): Promise<PluginInstance>;
  importModule(url: string): Promise<unknown>;
  /** Install the globals shim before the first import. Called at most once. */
  installDeps(): Promise<void>;
  toast(text: string, detail?: string): void;
  /** How long one plugin may take to import, and then to activate. */
  budgetMs?: number;
  makeHost(pluginId: string, settings: Record<string, unknown>, instance?: PluginInstance): UnloadableHost;
  /** Around one version taking the place of another, so that nobody is moved off its page for it. Returns the end of it. */
  replacing?(pluginId: string): () => void;
}

/** As the server gives a plugin's `activate`. */
const LOAD_BUDGET_MS = 30_000;

export interface SyncResult {
  loaded: string[];
  failed: string[];
  unloaded: string[];
}

/** The plugins that should load, in id order. Exported for the tests. */
export function loadable(plugins: PluginInfo[]): PluginInfo[] {
  return plugins
    .filter((p) => p.status === "active" && !!p.clientUrl)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** The URL of a plugin's entry module — `clientUrl` IS the module (`/plugins/<id>/<file>`), per `PluginInfo`. */
export function entryUrl(p: PluginInfo): string {
  return p.clientUrl ?? "";
}

/** What this tab has of a plugin. One that failed is kept too, so that it is not tried, and said to fail, again and again. */
interface Held {
  url: string;
  unload(): void;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class ClientPlugins {
  private readonly held = new Map<string, Held>();
  private running: Promise<SyncResult> | undefined;
  private again = false;
  private depsInstalled = false;
  private instance: PluginInstance | undefined;

  constructor(private readonly deps: LoadDeps) {}

  /** Make this tab have what one opened now would. One pass at a time; asked for during one, another follows it. */
  sync(): Promise<SyncResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.passes().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async passes(): Promise<SyncResult> {
    const all: SyncResult = { loaded: [], failed: [], unloaded: [] };
    do {
      this.again = false;
      await this.pass(all);
    } while (this.again);
    return all;
  }

  private async pass(result: SyncResult): Promise<void> {
    // In parallel with the list, so it costs no extra round trip before the first plugin activates.
    const instanceRead = this.instance ?? this.deps.instance?.().catch((err: unknown) => {
      console.warn("[dispatch] could not read the instance identity; host.instance is absent:", err);
      return undefined;
    });
    let rows: PluginInfo[];
    try {
      rows = await this.deps.list();
    } catch (err) {
      // No list, no change: a boot-time 401 or a server mid-restart. Quiet: the
      // connection screen is already saying what is wrong, and the socket's return asks again.
      console.warn("[dispatch] could not list plugins:", err);
      return;
    }
    const wanted = loadable(rows);
    for (const id of [...this.held.keys()]) {
      if (wanted.some((p) => p.id === id)) continue;
      // Its update waits, and the version this tab has is the one that runs. The row has no
      // URL because the files are the new ones.
      if (rows.some((p) => p.id === id && p.status === "active" && p.updateReady)) continue;
      this.takeOut(id);
      result.unloaded.push(id);
    }
    const fresh = wanted.filter((p) => this.held.get(p.id)?.url !== entryUrl(p));
    if (fresh.length === 0) return;
    if (!this.depsInstalled) {
      try {
        await this.deps.installDeps();
        this.depsInstalled = true;
      } catch (err) {
        // Its chunk did not arrive. Not remembered, so that the next pass asks for it again.
        console.warn("[dispatch] could not load what plugins share with the app:", err);
        return;
      }
    }
    this.instance = await instanceRead;
    for (const p of fresh) (await this.load(p) ? result.loaded : result.failed).push(p.id);
  }

  private async load(p: PluginInfo): Promise<boolean> {
    const url = entryUrl(p);
    let replaced: (() => void) | undefined;
    try {
      // Before the old one goes, so that the gap between them is as short as it can be.
      const got = await this.inTime(this.deps.importModule(url), "its client entry").then(
        (ns) => ({ mod: clientModuleOf(ns) }),
        (err: unknown) => ({ err }),
      );
      if (this.held.has(p.id)) {
        replaced = this.deps.replacing?.(p.id);
        this.takeOut(p.id);
      }
      if ("err" in got) throw got.err;
      const { mod } = got;
      if (!mod) throw new Error("the client entry does not export activate()");
      const { host, unload } = this.deps.makeHost(p.id, p.settings, this.instance);
      this.held.set(p.id, {
        url,
        unload: () => {
          unload();
          this.deactivate(p.id, mod);
        },
      });
      await this.inTime(Promise.resolve(mod.activate(host)), "activate()");
      return true;
    } catch (err) {
      // Not half of it either.
      this.takeOut(p.id);
      this.held.set(p.id, { url, unload: () => {} });
      console.error(`[dispatch] plugin "${p.id}" failed to load:`, err);
      this.deps.toast(`Plugin "${p.name}" failed to load`, messageOf(err));
      return false;
    } finally {
      replaced?.();
    }
  }

  /** One that never ends would hold up the other plugins, and every change after it. */
  private async inTime<T>(work: Promise<T>, what: string): Promise<T> {
    const ms = this.deps.budgetMs ?? LOAD_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000}s`)), ms);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private takeOut(id: string): void {
    const held = this.held.get(id);
    this.held.delete(id);
    held?.unload();
  }

  private deactivate(id: string, mod: ClientPluginModule): void {
    const report = (err: unknown): void => console.error(`[dispatch] plugin "${id}" deactivate failed:`, err);
    try {
      // Typed as returning nothing. One that is async all the same is not waited for.
      void Promise.resolve(mod.deactivate?.()).catch(report);
    } catch (err) {
      report(err);
    }
  }
}
