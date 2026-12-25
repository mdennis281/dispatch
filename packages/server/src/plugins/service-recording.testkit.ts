/**
 * Test-only: a PluginService with nothing real behind it, and the tape that
 * everything it does goes on. `service-recording.test.ts` says what for.
 *
 * The plugins, their files, the settings, the database, the runner and the clock
 * are fakes that a story drives by hand, so there is no disk, no process and no
 * waiting: what is on the tape, and in which order, depends on service.ts alone.
 * Real are the bus, the manifest and settings schemas, the plugin context, the
 * process host and the links between plugins, because a plugin meets the service
 * through them.
 *
 * Its own module because the test file's `vi.mock` factories load it before that
 * file's body has run. Only types from service.ts: a value import would load the
 * service before the plugin files are mocked.
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";
import {
  PluginManifestSchema,
  type PluginCapability,
  type PluginManifest,
  type PluginSettingsEntry,
  type RunnerInstance,
  type TerminalBackend,
  type WsServerEvent,
  type WsServerEventType,
} from "@dispatch/shared";
import { EventBus, type BusListener, type BusTypedListener } from "../bus.js";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { AppSettingsSchema, DEFAULT_SETTINGS } from "../store/app-settings.js";
import { KeyedMutex } from "../store/fsq.js";
import type { Store } from "../store/index.js";
import type { ServerPluginContext } from "./context.js";
import type { PluginContributions } from "./contributions.js";
import type { DiscoveredPlugin } from "./manifest.js";
import type { PluginService, PluginServiceOptions } from "./service.js";

export const T0 = 1_800_000_000_000;

const ROOT = resolve("/dispatch-recording");
const CONFIG = join(ROOT, "config");
const SHIPPED = join(ROOT, "app", "plugins");

/** What a recording is made with. */
export interface World {
  /** Whatever the service waits for takes a few turns of the event loop, so the next step overtakes it. */
  slow?: true;
  /** Only what the options demand: no runner, no cleanup queue, no tools, keys, shared state or sign-ins. */
  bare?: true;
}

/** The public methods. A new one does not compile in the test until it is listed there. */
export type Method = {
  [K in keyof PluginService]: PluginService[K] extends (...args: never[]) => unknown ? K : never;
}[keyof PluginService];

/* ------------------------------------------------------------------- tape */

/** One thing that happened: in full, and as the word the pinned outline has for it. */
interface Entry {
  full: string;
  short?: string;
}

const tape = {
  on: false,
  entries: [] as Entry[],
  /** Every call out of the service that could have failed, so far. */
  ops: [] as string[],
  /** The one that does, counted from the start. */
  fault: undefined as number | undefined,
  /** What a story wants to fail next: the first call that begins with one of these does, once. */
  breaks: [] as string[],
  /** How many promise callbacks have run since the step began. */
  tick: 0,
};

/**
 * The full entry says how many promise callbacks after the start of its step it
 * came. An `await` more or less changes nothing else until two calls overlap.
 */
function note(full: string, short?: string): void {
  if (tape.on) tape.entries.push({ full: full.startsWith(">") ? full : `${tape.tick}| ${full}`, short });
}

const TICKS = 400;
function countTicks(): void {
  tape.tick = 0;
  const next = (): void => {
    if (++tape.tick < TICKS) void Promise.resolve().then(next);
  };
  void Promise.resolve().then(next);
}

const FAULT = "injected";

/** Count one call out of the service, and say whether it is the one that fails. */
function faulty(what: string): boolean {
  if (!tape.on) return false;
  const nth = tape.ops.push(what.slice(0, 80)) - 1;
  const wanted = tape.breaks.findIndex((b) => what.startsWith(b));
  if (wanted >= 0) tape.breaks.splice(wanted, 1);
  else if (tape.fault !== nth) return false;
  note(`^ ${what.slice(0, 80)} fails`, "FAILS");
  return true;
}

/** Text on the tape. A long one is its length, a digest and its two ends: any change to it still shows. */
function shorten(s: string): string {
  if (s.length <= 1200) return s;
  const digest = createHash("sha1").update(s).digest("hex").slice(0, 12);
  return `${s.slice(0, 40)}…<${s.length} characters, ${digest}>…${s.slice(-40)}`;
}

/** The same path on every machine. */
function neutral(s: string): string {
  const moved = s.split(pathToFileURL(ROOT).href).join("<root url>").split(ROOT).join("<root>");
  return moved === s ? s : moved.replace(/\\/g, "/");
}

function plain(v: unknown): unknown {
  if (typeof v === "string") return shorten(neutral(v));
  if (v instanceof AbortSignal) return v.aborted ? "<aborted signal>" : "<signal>";
  if (typeof v === "function") return "<function>";
  if (v instanceof Error) {
    const extra = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "name"));
    return { error: v.constructor.name, message: v.message, ...extra };
  }
  return v;
}

export function show(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => plain(v)) ?? "undefined";
}

/** A result in a word or two, for the outline. An error is its class, status and message: that is the answer over HTTP. */
function gist(v: unknown): string {
  if (v instanceof Error) {
    const status = (v as { status?: number }).status;
    return `${v.constructor.name}${status ? ` ${status}` : ""} "${neutral(v.message).slice(0, 160)}"`;
  }
  if (typeof v === "function") return "a function";
  if (!v || typeof v !== "object") return show(v);
  const row = v as { id?: unknown; status?: unknown };
  if (typeof row.status === "string") return `${String(row.id)} ${row.status}`;
  const whole = show(v);
  if (whole.length <= 600) return whole;
  return Array.isArray(v) ? `${v.length} of them` : `{${Object.keys(v).join(",")}}`;
}

/* ----------------------------------------------------------------- timers */

/**
 * Fake timers, with every one that is set, cleared or let go of on the tape.
 * Returns the way back. `vi.useRealTimers()` alone does not know the wrappers for
 * its own and DELETES the globals, so its own are put back first.
 */
function recordTimers(): () => void {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "Date"] });
  const names = new Map<unknown, string>();
  let n = 0;
  const faked = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = ((fn: () => void, ms?: number): unknown => {
    const name = `timer ${++n}`;
    note(`${name} set, ${ms}ms`, `timer:${ms}`);
    const t = faked.setTimeout(() => {
      note(`${name} fires`, "fires");
      fn();
    }, ms);
    names.set(t, name);
    const unref = t.unref.bind(t);
    t.unref = () => {
      note(`${name} does not hold the process`, "unref");
      return unref();
    };
    return t;
  }) as never;
  globalThis.clearTimeout = ((t: unknown): void => {
    if (names.has(t)) note(`${names.get(t)} cleared`, "clear");
    faked.clearTimeout(t as never);
  }) as never;
  return () => {
    Object.assign(globalThis, faked);
    vi.useRealTimers();
  };
}

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

/* ----------------------------------------------------------- fake plugins */

/** Asks a fake to wait until the story answers it ({@link Rig.answer}). */
export const HOLD = Symbol("hold");

/** What a hook does when it is called: wait, reject, or run this. */
export type Answer<A> = typeof HOLD | Error | ((arg: A) => unknown);

export interface Hooks {
  activate?: Answer<ServerPluginContext>;
  deactivate?: Answer<void>;
  onShutdown?: Answer<{ reason: string; deadline: number; signal: AbortSignal }>;
  reconcile?: Answer<{ chats: unknown[]; deadline: number; signal: AbortSignal }>;
}

/** One plugin directory. */
export interface PluginSpec {
  caps?: PluginCapability[];
  uses?: Record<string, { uses: string[]; version?: string; optional?: boolean }>;
  provides?: Record<string, number[]>;
  /** The rest of its manifest. `server` is `./server/index.js` unless it says otherwise. */
  manifest?: Partial<PluginManifest>;
  /** Its manifest does not parse, and this is why. */
  invalid?: string;
  /** What discovery finds besides the manifest. */
  found?: Partial<Pick<DiscoveredPlugin, "error" | "incompatible" | "settingsSchema" | "linked">>;
  contributes?: Partial<PluginContributions>;
  /** It ships with the app. `copied`: and a copy of it is installed as well. */
  builtin?: true | "copied";
  hooks?: Hooks;
  /** How its module exports `activate`. */
  exports?: "named" | "default" | "plugin" | "nothing";
  /** Importing it waits or fails. */
  importing?: typeof HOLD | Error;
}

const NO_CONTRIBUTIONS: PluginContributions = {
  skills: [], instructions: [], personas: [], modes: [], mcpServers: [], processes: [], warnings: [],
};

/* ------------------------------------------------------- mocked modules */

/** What reading the plugin folders, and deleting one, does while a story runs. Discovery that cannot read finds nothing. */
export const pluginFiles = {
  discoverPlugins: (configDir: string) => current!.discover(`discoverPlugins(${show(configDir)})`, "discover", false),
  discoverPluginsAt: (root: string) => current!.discover(`discoverPluginsAt(${show(root)})`, "discover:shipped", true),
  removePlugin: (configDir: string, id: string) =>
    current!.op(`removePlugin(${show(configDir)}, ${show(id)})`, `rm:${id}`, () => ({
      removed: current!.disk.delete(id), dir: join(configDir, "plugins", id),
    }), "EBUSY: resource busy or locked"),
  readPluginContributions: (id: string, dir: string, manifest: PluginManifest) =>
    current!.op(`readPluginContributions(${show(id)}, ${show(dir)}, version ${manifest.version})`, undefined, () => ({
      ...NO_CONTRIBUTIONS,
      ...current!.disk.get(id)?.contributes,
    })),
};

/** The three calls the service makes to `node:fs` by itself, for paths of a story; anyone else gets the real ones. */
export function recordedFs(real: typeof import("node:fs")): Pick<typeof import("node:fs"), "existsSync" | "watchFile" | "unwatchFile"> {
  const mine = (path: unknown): boolean => tape.on && typeof path === "string" && path.startsWith(ROOT);
  return {
    existsSync: ((path: string) => {
      if (!mine(path)) return real.existsSync(path);
      const there = !current!.missing.has(neutral(path));
      note(`existsSync(${show(path)}) = ${there}`, there ? "there" : "not-there");
      return there;
    }) as typeof real.existsSync,
    watchFile: ((path: string, opts: unknown, fn: () => void) => {
      if (!mine(path)) return real.watchFile(path, opts as never, fn);
      note(`watchFile(${show(path)}, ${show(opts)})`, `watch:${(opts as { interval: number }).interval}`);
      current!.watchers.add(fn);
    }) as unknown as typeof real.watchFile,
    unwatchFile: ((path: string, fn: () => void) => {
      if (!mine(path)) return real.unwatchFile(path, fn);
      note(`unwatchFile(${show(path)}, ${current!.watchers.has(fn) ? "its own" : "a listener that is not there"})`, "unwatch");
      current!.watchers.delete(fn);
    }) as typeof real.unwatchFile,
  };
}

/** `realpath` of `node:fs/promises`. */
export function recordedRealpath(path: string): Promise<string> {
  return current!.op(`realpath(${show(path)})`, "realpath", () => join(ROOT, "work", "linked"), "ENOENT: no such file or directory");
}

/* ------------------------------------------------------------------- rig */

/** Makes the service. The test passes it in, because it may only be loaded once the mocks are set. */
export type MakeService = (opts: PluginServiceOptions) => PluginService;

export type RigOptions = Partial<
  Pick<PluginServiceOptions, "activateBudgetMs" | "deactivateBudgetMs" | "shutdownBudgetMs" | "reconcileBudgetMs" | "liveChats" | "log" | "fault">
> & {
  /** There are no built-in plugins at all. */
  noShipped?: true;
  /** The host does not say which ports are its own. */
  noPorts?: true;
};

let current: Rig | undefined;

class RecordedBus extends EventBus {
  listening = 0;
  override publish(evt: WsServerEvent): void {
    note(`event ${show(evt)}`, `<${evt.type}>`);
    // The bus calls its listeners directly, so one that throws lands in whoever published.
    if (faulty("a listener on the bus")) throw new Error(FAULT);
    super.publish(evt);
  }
  private counted(what: string, off: () => void): () => void {
    note(`the bus has a listener for ${what}`, "bus.on");
    this.listening += 1;
    let gone = false;
    return () => {
      note(`the listener for ${what} is ${gone ? "taken away again" : "taken away"}`, "bus.off");
      if (!gone) this.listening -= 1;
      gone = true;
      off();
    };
  }
  override subscribe(fn: BusListener): () => void {
    return this.counted("everything", super.subscribe(fn));
  }
  override on<T extends WsServerEventType>(type: T, fn: BusTypedListener<T>): () => void {
    return this.counted(type, super.on(type, fn));
  }
}

export class Rig {
  svc!: PluginService;
  readonly bus = new RecordedBus();
  /** The plugin directories, installed and shipped. */
  readonly disk = new Map<string, PluginSpec>();
  /** Files of a plugin that are not there, as `<root>/…`. */
  readonly missing = new Set<string>();
  readonly watchers = new Set<() => void>();
  /** The context each plugin was given last. */
  readonly ctx: Record<string, ServerPluginContext> = {};
  chats = [
    { id: "c1", projectId: "p1" },
    { id: "c2", projectId: "p2", archived: true },
  ];
  secrets = [
    { name: "ALPHA_KEY", scope: "global" },
    { name: "SHARED_KEY", scope: "global" },
    { name: "ALPHA_HOST_1", scope: "global" },
    { name: "ALPHA_HOST_2", scope: "global" },
    { name: "OTHER", scope: "global" },
    // Named like one of alpha's, but it is a project's.
    { name: "ALPHA_HOST_OF_P1", scope: "project" },
  ];
  /** Rows a plugin has in the state database, by table. */
  readonly kv = new Map<string, number>();
  readonly tokens = new Map<string, string[]>();
  readonly sharedKeys = new Map<string, number>();
  /** Names of the SSH keys a plugin was granted. */
  readonly sshKeys = new Map<string, string[]>();
  readonly cleanups = new Map<string, number>();
  readonly busyPorts = new Set<number>();
  private config: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  private readonly settingsLock = new KeyedMutex();
  private readonly backends = new Map<string, TerminalBackend>();
  private readonly runners: RunnerInstance[] = [];
  private readonly waiting = new Map<string, Array<{ ok: (v: unknown) => void; fail: (e: Error) => void }>>();
  private calls = 0;
  private listening = 0;
  private lastRows = new Map<string, { full: string; word: string }>();
  private lastState: Record<string, string> = {};

  constructor(private readonly world: World, private readonly make: MakeService) {}

  /* ------------------------------------------------------ outside calls */

  /** One call that may fail and may take a while. */
  async op<T>(full: string, short: string | undefined, fn: () => T | Promise<T>, failure = FAULT): Promise<T> {
    note(full, short);
    if (faulty(full)) throw new Error(failure);
    if (this.world.slow) await this.slowly();
    return fn();
  }

  /** How many slow calls have not come back yet. */
  private outstanding = 0;
  private async slowly(): Promise<void> {
    this.outstanding += 1;
    for (let i = 0; i < 3; i++) await turn();
    this.outstanding -= 1;
  }
  /** Go on for as long as slow calls are coming back and it is not `over`. One that is held back does not count. */
  private async turnsUntil(over: () => boolean): Promise<void> {
    while (this.outstanding && !over()) await turn();
  }
  /** No slow call is left, so nothing of this recording can end up in the next one. */
  settled(): Promise<void> {
    return this.turnsUntil(() => false);
  }

  /** One that answers at once. */
  private opSync<T>(full: string, short: string | undefined, fn: () => T, failure = FAULT): T {
    note(full, short);
    if (faulty(full)) throw new Error(failure);
    return fn();
  }

  /** The next call that begins with one of these fails, for a story that is about just that. */
  breaks(...calls: string[]): this {
    tape.breaks.push(...calls);
    return this;
  }

  /** A promise the story answers. */
  hold(what: string): Promise<never> {
    return new Promise((ok, fail) => {
      this.waiting.set(what, [...(this.waiting.get(what) ?? []), { ok: ok as (v: unknown) => void, fail }]);
    });
  }

  async discover(full: string, short: string, shipped: boolean): Promise<DiscoveredPlugin[]> {
    note(full, short);
    if (this.brokenDiscovery) throw this.brokenDiscovery;
    if (faulty(full)) return [];
    if (this.world.slow) await this.slowly();
    return [...this.disk]
      .filter(([, spec]) => !!spec.builtin === shipped || spec.builtin === "copied")
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, spec]) => {
        const found: DiscoveredPlugin = {
          id,
          dir: join(shipped ? SHIPPED : join(CONFIG, "plugins"), id),
          linked: false,
          ...(spec.invalid ? { error: spec.invalid } : { manifest: this.manifestOf(id, spec) }),
          ...spec.found,
        };
        this.found.set(id, found);
        return found;
      });
  }
  /** What the service was last told is in each folder, for a story to spoil. */
  readonly found = new Map<string, DiscoveredPlugin>();
  /** Reading the folders throws, which the real one takes care not to do. */
  brokenDiscovery: Error | undefined;

  private manifestOf(id: string, spec: PluginSpec): PluginManifest {
    return PluginManifestSchema.parse({
      id,
      // Never the id, so that the one in place of the other shows.
      name: id.toUpperCase(),
      version: "1.0.0",
      dispatch: ">=1",
      server: "./server/index.js",
      ...(spec.caps ? { capabilities: spec.caps } : {}),
      ...(spec.uses ? { dependencies: spec.uses } : {}),
      ...(spec.provides ? { provides: spec.provides } : {}),
      ...spec.manifest,
    });
  }

  private store(): Store {
    const read = () => AppSettingsSchema.parse(structuredClone(this.config));
    const store: Pick<Store, "settingsOrNull" | "getSettings" | "updateSettings" | "settingsFilePath" | "listChats"> = {
      settingsOrNull: () => this.op("store.settingsOrNull()", "read", read).catch(() => null),
      getSettings: () => this.op("store.getSettings()", "read", read),
      updateSettings: (fn) =>
        this.settingsLock.run("settings", async () => {
          const now = await this.op("store.updateSettings reads", "read", read);
          const next = fn(now);
          if (!next) {
            note("store.updateSettings has nothing to write", "(no write)");
            return now;
          }
          const saved = AppSettingsSchema.parse(next);
          const { plugins, ...rest } = saved;
          const { plugins: _before, ...before } = read();
          const others = show(rest) === show(before) ? "" : ` and changes the rest to ${show(rest)}`;
          return this.op(`store.updateSettings writes plugins ${show(plugins)}${others}`, others ? "write+OTHERS" : "write", () => {
            this.config = structuredClone(saved);
            return saved;
          });
        }),
      settingsFilePath: () => join(CONFIG, "config.json"),
      listChats: () => this.op("store.listChats()", "chats", () => structuredClone(this.chats) as never),
    };
    return Object.assign(store, { stateDb: this.database() }) as unknown as Store;
  }

  /** The statements the service runs itself, over two maps. One it does not know is a statement that does not compile. */
  private database(): unknown {
    const statements: Record<string, (id: string) => unknown> = {
      "SELECT COUNT(*) AS n FROM plugin_kv WHERE plugin = ?": (id) => ({ n: this.kv.get(id) ?? 0 }),
      "SELECT name FROM plugin_oauth_token WHERE plugin = ? ORDER BY name": (id) => (this.tokens.get(id) ?? []).map((name) => ({ name })),
      "DELETE FROM plugin_kv WHERE plugin = ?": (id) => void this.kv.delete(id),
      "DELETE FROM plugin_oauth_token WHERE plugin = ?": (id) => void this.tokens.delete(id),
    };
    return {
      prepare: (sql: string) => {
        const run = statements[sql];
        if (!run) throw new Error(`near "${sql.split(" ")[0]}": syntax error`);
        const call = (how: string) => (id: string) =>
          this.opSync(`db.${how} ${sql} [${id}]`, `db.${how}`, () => run(id), "database is locked");
        return { get: call("get"), all: call("all"), run: call("run") };
      },
    };
  }

  /** What only a full host hands to the service. */
  private extras(): Partial<PluginServiceOptions["context"]> {
    return {
      instance: () => ({ id: "inst1", kind: "dev" }) as never,
      dispatchPorts: () => this.op("dispatchPorts()", undefined, () => [{ port: 4319, reason: "this one" }]),
      tools: {
        register: (id: string, name: string, tool: { name: string }) => {
          note(`tools.register(${show(id)}, ${show(name)}, ${show(tool.name)})`, `tool:${tool.name}`);
          this.tools.set(id, [...(this.tools.get(id) ?? []), tool.name]);
          return () => {};
        },
        unregisterAll: (id: string) => {
          note(`tools.unregisterAll(${show(id)})`, "tools.off");
          this.tools.delete(id);
        },
        list: (id: string) => this.tools.get(id) ?? [],
      } as never,
      sharedState: {
        count: (id: string) => this.opSync(`sharedState.count(${show(id)})`, "shared.count", () => this.sharedKeys.get(id) ?? 0, "database is locked"),
        purge: (id: string) => this.opSync(`sharedState.purge(${show(id)})`, "shared.purge", () => void this.sharedKeys.delete(id), "database is locked"),
      } as never,
      pluginOAuth: {
        status: (id: string, view: { clients: Record<string, unknown> }) => {
          const names = Object.keys(view.clients);
          // With no client it reads nothing, so it cannot fail either.
          if (!names.length) return [];
          return this.opSync(`pluginOAuth.status(${show(id)}, ${show(view)})`, undefined, () =>
            names.map((name) => ({ name, connected: !!this.tokens.get(id)?.includes(name) })), "database is locked");
        },
      } as never,
      providers: {
        register: (harness, descriptor) => note(`providers.register(${show(harness.kind)}, ${show(descriptor)})`, `provider:${harness.kind}`),
        unregister: (kind) => this.op(`providers.unregister(${show(kind)})`, `provider.off:${kind}`, () => {}),
      },
      approvals: {
        cancelPluginApprovals: (id: string) => this.opSync(`approvals.cancelPluginApprovals(${show(id)})`, "cards.off", () => 0),
      } as never,
      ssh: {
        pluginRemoved: (id: string) =>
          this.op(`ssh.pluginRemoved(${show(id)})`, "ssh.removed", () => {
            const had = this.sshKeys.get(id) ?? [];
            this.sshKeys.delete(id);
            return had;
          }, "database is locked"),
      } as never,
    };
  }
  private readonly tools = new Map<string, string[]>();

  private runner(): PluginServiceOptions["runner"] {
    const row = (worktreePath: string, app: { id: string; ports?: number[] }, owner: string | undefined, over: Partial<RunnerInstance>) => {
      const made: RunnerInstance = {
        id: `run${this.runners.length + 1}`, subAppId: app.id, worktreePath, owner, kind: "process", status: "running", ports: app.ports, port: app.ports?.[0], ...over,
      };
      this.runners.push(made);
      return { ...made };
    };
    return {
      // Everything handed to the runner, environment included: the process gets nothing else.
      start: (dir, app, ctx) =>
        this.op(`runner.start(${show(dir)}, ${show(app)}, ${show(ctx)})`, `start:${app.id}@${ctx.owner}${app.env ? ` with ${show(app.env)}` : ""}`, () => row(dir, app, ctx.owner, {})),
      adopt: (dir, app, ctx, port) =>
        this.op(`runner.adopt(${show(dir)}, ${show(app)}, ${show(ctx)}, ${port})`, `adopt:${app.id}@${port}`, () => row(dir, app, ctx.owner, { adopted: true, port })),
      stop: (id) =>
        this.op(`runner.stop(${show(id)})`, `stop:${id}`, () => {
          const r = this.runners.find((x) => x.id === id);
          if (r) r.status = "stopped" as never;
        }),
      list: () => this.op("runner.list()", undefined, () => this.runners.map((r) => ({ ...r }))),
      isLive: (id) => this.runners.some((r) => r.id === id && r.status === "running" && !r.adopted),
    };
  }

  private cleanupQueue(): PluginServiceOptions["cleanups"] {
    const summary = (id: string) => {
      const count = this.cleanups.get(id);
      return count ? { count, oldestAt: T0, nextAt: T0 + 1, attempts: 1, chats: ["c9"] } : undefined;
    };
    return {
      retry: (filter: { plugin: string }) =>
        this.op(`cleanups.retry(${show(filter)})`, "cleanups.retry", () => {
          const ok = this.cleanups.get(filter.plugin) ?? 0;
          this.cleanups.delete(filter.plugin);
          return { ok, failed: 0, skipped: 0 };
        }, "database is locked"),
      summary: (id: string) => this.opSync(`cleanups.summary(${show(id)})`, undefined, () => summary(id), "database is locked"),
      dropPlugin: (id: string) => this.opSync(`cleanups.dropPlugin(${show(id)})`, "cleanups.drop", () => Number(this.cleanups.delete(id)), "database is locked"),
    } as never;
  }

  private terminals(): NonNullable<PluginServiceOptions["context"]["terminals"]> {
    return {
      register: (backend: TerminalBackend, owner?: string) =>
        this.opSync(`terminals.register(${show(backend.id)}, ${show(owner)})`, `backend:${backend.id}`, () => void this.backends.set(backend.id, backend)),
      unregister: (id: string) =>
        this.op(`terminals.unregister(${show(id)})`, `backend.off:${id}`, async () => {
          const backend = this.backends.get(id);
          this.backends.delete(id);
          await backend?.dispose?.();
        }),
    } as never;
  }

  /* --------------------------------------------------------------- setup */

  /** Put a plugin's directory where it belongs, over whatever was there. */
  plugin(id: string, spec: PluginSpec = {}): this {
    note(`on disk: ${id} ${show(spec)}`);
    this.disk.set(id, spec);
    return this;
  }

  /** What config.json says about plugins. Also what the other instance does when it writes there. */
  config_(plugins: Record<string, Partial<PluginSettingsEntry>>): this {
    note(`in config.json: ${show(plugins)}`);
    this.config = { ...this.config, plugins };
    return this;
  }

  /** The service under test. A story calls this first; again on the same files after a restart. */
  open(opts: RigOptions = {}): void {
    const { noShipped, noPorts, ...rest } = opts;
    note(`--- a service with ${show(opts)}`);
    const bare = this.world.bare;
    this.svc = this.make({
      configDir: CONFIG,
      ...(noShipped ? {} : { shippedRoot: SHIPPED }),
      store: this.store(),
      context: {
        bus: this.bus,
        secrets: {
          list: () => this.op("secrets.list()", "secrets", () => structuredClone(this.secrets)),
          delete: (key: { name: string }) =>
            this.op(`secrets.delete(${show(key)})`, `secret.rm:${key.name}`, () => {
              this.secrets = this.secrets.filter((s) => s.name !== key.name);
              return true;
            }),
        } as never,
        inspect: {} as never,
        memory: {} as never,
        attention: {} as never,
        messenger: {} as never,
        broker: {} as never,
        terminals: this.terminals(),
        ...(bare ? {} : this.extras()),
        ...(noPorts ? { dispatchPorts: undefined } : {}),
      },
      ...(bare
        ? {}
        : {
            runner: this.runner(),
            portFree: async (port: number) => {
              note(`portFree(${port})`);
              return !this.busyPorts.has(port);
            },
            cleanups: this.cleanupQueue(),
          }),
      importModule: (url) => this.importModule(url),
      ...rest,
    });
  }

  /** Open, and go through what the server does at a start. */
  async boot(opts?: RigOptions): Promise<void> {
    this.open(opts);
    await this.call("load");
    await this.call("activateShipped");
    await this.call("activateAll");
  }

  private importModule(url: string): Promise<unknown> {
    const [, id = "", file = ""] = /\/plugins\/([^/]+)\/(.*)$/.exec(url) ?? [];
    const spec = this.disk.get(id) ?? {};
    note(`import(${show(url)})`, `import:${id}/${file}`);
    if (faulty(`import of ${id}`)) return Promise.reject(Object.assign(new Error(`Cannot find module '${id}'`), { code: "ERR_MODULE_NOT_FOUND" }));
    if (spec.importing instanceof Error) return Promise.reject(spec.importing);
    const module = this.moduleOf(id, spec.hooks ?? {});
    const exported = spec.exports === "nothing" ? { version: 1 } : spec.exports === "default" ? { default: module } : spec.exports === "plugin" ? { plugin: module } : module;
    return spec.importing === HOLD ? this.hold(`import of ${id}`).then(() => exported) : Promise.resolve(exported);
  }

  private moduleOf(id: string, hooks: Hooks): object {
    const module: Record<string, unknown> = {};
    const add = <A>(name: keyof Hooks, words: (arg: A) => [full: string, short: string]): void => {
      const answer = hooks[name] as Answer<A> | undefined;
      if (!answer && name !== "activate") return;
      const watch = this.watch.bind(this);
      const hold = this.hold.bind(this);
      module[name] = function (this: unknown, arg: A): unknown {
        const [full, short] = words(arg);
        note(`${id}.${name}(${full})${this === module ? "" : " WITHOUT ITS MODULE"}`, `${id}.${name}${short}`);
        watch(`${id}.${name}`, (arg as { signal?: AbortSignal } | undefined)?.signal);
        if (faulty(`${id}.${name}`)) return Promise.reject(new Error(FAULT));
        if (answer === HOLD) return hold(`${id}.${name}`);
        if (answer instanceof Error) return Promise.reject(answer);
        return answer?.(arg);
      };
    };
    add<ServerPluginContext>("activate", (ctx) => {
      this.ctx[id] = ctx;
      const always = new Set(["id", "dir", "version", "log", "settings", "projects", "emit"]);
      const given = Object.keys(ctx).filter((k) => !always.has(k));
      const { version, dir, instance } = ctx;
      return [show({ id: ctx.id, dir, version, instance, given, settings: ctx.settings.get() }), given.length ? `(${given.join(",")})` : ""];
    });
    add<void>("deactivate", () => ["", ""]);
    add<{ reason: string; deadline: number; signal: AbortSignal }>("onShutdown", (e) => [show(e), `(${e.reason},${e.deadline - Date.now()}ms)`]);
    add<{ chats: unknown[]; deadline: number; signal: AbortSignal }>("reconcile", (e) => [show(e), `(${e.chats.length} chats,${e.deadline - Date.now()}ms)`]);
    return module;
  }

  /** Say when a signal the service hands out fires, and why. */
  watch(whose: string, signal: AbortSignal | undefined): void {
    signal?.addEventListener("abort", () => note(`${whose}'s signal is aborted: ${show(signal.reason)}`, `abort:${whose}`));
  }

  /* --------------------------------------------------------------- steps */

  /**
   * One step of a story: do it, let everything it set off settle, and say what
   * changed. With slow collaborators the next step overtakes it, unless it says
   * what it takes to be `over`.
   */
  async step(title: string, fn: () => void, over = (): boolean => true): Promise<void> {
    note(`> ${title}`, `\n  ${title}:`);
    countTicks();
    try {
      fn();
    } catch (err) {
      note(`= throws ${show(err)}`, `= THROWS ${gist(err)}`);
    }
    // Everything the service waits for is a promise, so one turn lets all of it run.
    await turn();
    await this.turnsUntil(over);
    this.noteState();
  }

  /** What a call gave back, and when a promise settled. */
  private outcome(what: string, out: unknown): void {
    if (out instanceof Promise) {
      out.then(
        (v) => note(`= ${what} resolves ${show(v)}`, `= ${gist(v)}`),
        (err) => note(`= ${what} rejects ${show(err)}`, `= REJECTS ${gist(err)}`),
      );
      return;
    }
    note(`= ${what} returns ${show(out)}`, `= ${gist(out)}`);
    const later = (out as { retrying?: unknown } | undefined)?.retrying;
    if (later instanceof Promise) this.outcome(`${what}.retrying`, later);
  }

  /** Call a public method. */
  call<M extends Method>(method: M, ...args: Parameters<PluginService[M]>): Promise<void> {
    return this.together([method, ...args] as never);
  }

  /** Call several in one breath, before any of them has got anywhere. */
  together(...calls: Array<{ [M in Method]: [M, ...Parameters<PluginService[M]>] }[Method]>): Promise<void> {
    const titles = calls.map(([method, ...args]) => `${method}(${args.map(show).join(", ")})`);
    // The server waits for the first two before it does anything else, and a story for the
    // third: overtaken, there would be no plugin yet for the rest of it to be about.
    const awaited = new Set<Method>(["load", "activateShipped", "activateAll"]);
    let left = 0;
    return this.step(titles.join(" + "), () => {
      for (const [method, ...args] of calls) {
        called.add(method);
        const n = ++this.calls;
        const out = (this.svc[method] as (...a: unknown[]) => unknown).call(this.svc, ...args);
        this.outcome(`#${n} ${method}`, out);
        if (!awaited.has(method)) continue;
        left += 1;
        const done = () => void (left -= 1);
        (out as Promise<void>).then(done, done);
      }
    }, () => left === 0);
  }

  /** Something a plugin does by itself, or a listener is told. */
  does(title: string, fn: () => unknown): Promise<void> {
    return this.step(title, () => this.outcome(title, fn()));
  }

  /** One request to `/api/plugins/<id>/<rest>`. */
  request(method: string, id: string, rest: string): Promise<void> {
    called.add("handle");
    const handle = this.svc.handle.bind(this.svc) as (...args: unknown[]) => Promise<unknown>;
    const reply: Record<string, unknown> = {};
    for (const name of ["code", "header", "send"]) {
      reply[name] = (...args: unknown[]) => {
        note(`reply.${name}(${args.map(show).join(", ")})`, `${name}:${args.map((a) => (typeof a === "object" ? show(a) : String(a))).join("=")}`);
        return reply;
      };
    }
    return this.does(`${method} ${id}/${rest}`, () =>
      handle(id, rest, { method, params: { id, "*": rest } }, reply).then((out) => (out === reply ? "the reply" : out)),
    );
  }

  /** Let the oldest held `what` go on. */
  async answer(what: string, value?: unknown): Promise<void> {
    // Not before it was asked, however slowly that comes about.
    await this.turnsUntil(() => !!this.waiting.get(what)?.length);
    return this.step(`${what} answers ${value instanceof Error ? gist(value) : show(value)}`, () => {
      const one = this.waiting.get(what)?.shift();
      if (!one) note(`(nothing is waiting for ${what})`, "(nobody waits)");
      else if (value instanceof Error) one.fail(value);
      else one.ok(value);
    });
  }

  wait(ms: number): Promise<void> {
    return this.step(`${ms}ms pass`, () => void vi.advanceTimersByTime(ms));
  }

  /** The other instance saves config.json, and the poll sees it. */
  otherInstance(plugins: Record<string, Partial<PluginSettingsEntry>>): Promise<void> {
    return this.step(`the other instance writes ${show(plugins)}`, () => {
      this.config_(plugins);
      for (const fn of this.watchers) fn();
    });
  }

  /** What anyone asking would be told, when it is not what they were told last. */
  private noteState(): void {
    tape.on = false;
    const svc = this.svc;
    const rows = new Map(svc.list().map((p) => [p.id, p]));
    const clients = [...rows.keys()].filter((id) => svc.clientRoot(id) !== undefined);
    const mcp = svc.mcpServers();
    const seen: Record<string, [value: unknown, word: string]> = {
      host: [{ loaded: svc.isLoaded, root: svc.root, api: svc.apiVersion, instance: svc.instance() }, svc.isLoaded ? "loaded" : "not loaded"],
      nodes: [svc.dependencyNodes(), svc.dependencyNodes().map((n) => `${n.id}@${n.version}`).join(",")],
      client: [clients.map((id) => svc.clientRoot(id)), clients.join(",")],
      oauth: [[...rows.keys()].map((id) => svc.oauthView(id)), [...rows.keys()].filter((id) => Object.keys(svc.oauthView(id)?.clients ?? {}).length).join(",")],
      skills: [svc.skills(), svc.skills().map((s) => s.pluginId).join(",")],
      instructions: [svc.instructions(), svc.instructions().map((s) => s.pluginId).join(",")],
      personas: [svc.personas(), svc.personas().map((s) => s.pluginId).join(",")],
      modes: [svc.modes(), svc.modes().map((m) => `${m.pluginId}/${m.id}`).join(",")],
      mcp: [mcp, mcp.map((m) => `${m.pluginId}/${m.name}:${m.byDefault ? "on" : "off"}`).join(",")],
    };
    tape.on = true;
    for (const [id, row] of rows) {
      const full = show(row);
      const flags = (["needsRestart", "settingsErrors", "warnings", "pendingCleanups"] as const).filter((k) => row[k]);
      const word = `[${[id, row.status, ...flags, ...(row.error ? [show(row.error)] : [])].join(" ")}]`;
      const last = this.lastRows.get(id);
      if (last?.full !== full) note(`row ${full}`, last?.word === word ? undefined : word);
      this.lastRows.set(id, { full, word });
    }
    for (const id of this.lastRows.keys()) {
      if (rows.has(id)) continue;
      note(`${id} has no row`, `[${id} gone]`);
      this.lastRows.delete(id);
    }
    for (const [key, [value, word]] of Object.entries(seen)) {
      const full = show(value);
      if (this.lastState[key] !== full) {
        const before = this.lastState[`${key} word`] ?? "";
        note(`${key}: ${full}`, before === word ? undefined : `${key}(${word})`);
      }
      this.lastState[key] = full;
      this.lastState[`${key} word`] = word;
    }
    if (this.bus.listening !== this.listening) note(`the bus has ${this.bus.listening} listening`, `(bus: ${this.bus.listening})`);
    this.listening = this.bus.listening;
  }
}

/** Every public method a story has called, in any recording so far. */
export const called = new Set<Method>();

export type Story = (r: Rig) => Promise<void>;

/** Play a story, optionally with its `fault`th call out of the service failing. */
export async function record(make: MakeService, story: Story, world: World, fault?: number): Promise<{ entries: Entry[]; ops: string[] }> {
  Object.assign(tape, { on: false, entries: [], ops: [], fault, breaks: [], tick: 0 });
  resetLoggingForTest();
  const realTimers = recordTimers();
  const logs = captureLogs();
  const { push } = logs.records;
  logs.records.push = (...records) => {
    for (const { time: _time, pid: _pid, err, ...rec } of records as Array<{ time: unknown; pid: unknown; err?: { message?: string } }>) {
      const { level, msg } = rec as { level?: string; msg?: string };
      note(`log ${show({ ...rec, ...(err ? { err: err.message } : {}) })}`, `log:${level}(${neutral(String(msg))})`);
    }
    return push.apply(logs.records, records);
  };
  const rig = new Rig(world, make);
  current = rig;
  // One nobody handles would take the server down, so it belongs on the tape.
  const others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (err) => note(`UNHANDLED REJECTION ${show(err)}`, "UNHANDLED"));
  tape.on = true;
  try {
    // With a call failing, or on a bare host, a story may miss what its next step needs.
    await story(rig).catch((err: unknown) => note(`the story cannot go on: ${show(err)}`, "STOPS HERE"));
    await rig.call("dispose");
    // Whatever a slow call still had in hand belongs to this recording.
    await rig.settled();
    for (let i = 0; i < 12; i++) await turn();
    // The budget of a hook that never came back is all that may be left.
    const left = vi.getTimerCount();
    if (left) note(`${left} timers left`, `(${left} timers left)`);
    return { entries: tape.entries, ops: tape.ops };
  } finally {
    tape.on = false;
    current = undefined;
    process.removeAllListeners("unhandledRejection");
    for (const fn of others) process.on("unhandledRejection", fn);
    logs.restore();
    realTimers();
  }
}
