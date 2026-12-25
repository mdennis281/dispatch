/**
 * Test-only: a TerminalService with nothing real behind it, and the tape that
 * everything it does goes on. `terminal-recording.test.ts` says what for.
 *
 * Every shell, backend, store, clock and tree-kill here is a fake that a story
 * drives by hand, so there is no disk, no process and no waiting: what is on the
 * tape, and in which order, depends on terminal.ts alone.
 *
 * Its own module because the test file's `vi.mock` factories load it before that
 * file's body has run. Only types from terminal.ts: a value import would load the
 * service before `node:child_process` is mocked.
 */
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { vi } from "vitest";
import type { TerminalBackend, TerminalLineRecord, TerminalRecord } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { captureLogs, resetLoggingForTest } from "../log.js";
import type { Store } from "../store/index.js";
import type {
  BackgroundEnd,
  RunTerminalArgs,
  ShellFlavour,
  ShellProcess,
  TerminalBackendResolution,
  TerminalService,
  TerminalServiceOptions,
} from "./terminal.js";

export const T0 = 1_800_000_000_000;

/** What a recording is made with. */
export interface World {
  /** `slow`: a write takes a few turns of the event loop, so the next step overtakes it. */
  store: "kept" | "slow" | "none";
  /** Somebody is listening to runs and to background endings. */
  listeners: boolean;
}

/** The public methods. A new one does not compile in the test until it is listed there. */
export type Method = {
  [K in keyof TerminalService]: TerminalService[K] extends (...args: never[]) => unknown ? K : never;
}[keyof TerminalService];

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
};

function note(full: string, short?: string): void {
  if (tape.on) tape.entries.push({ full, short });
}

const FAULT = "injected";

/** Count one call out of the service, and say whether it is the one that fails. */
function faulty(what: string): boolean {
  if (!tape.on || tape.fault !== tape.ops.push(what) - 1) return false;
  note(`^ ${what} fails`, "FAILS");
  return true;
}

/** Text on the tape. A long one is its length, a digest and its two ends: any change to it still shows. */
function shorten(s: string): string {
  if (s.length <= 1200) return s;
  const digest = createHash("sha1").update(s).digest("hex").slice(0, 12);
  return `${s.slice(0, 40)}…<${s.length} characters, ${digest}>…${s.slice(-40)}`;
}

export function show(value: unknown): string {
  if (value instanceof Error) return JSON.stringify({ error: value.name, message: shorten(value.message) });
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "string") return shorten(v.split(process.cwd()).join("<cwd>"));
    // A handed-over signal is told apart by whether it has fired; the rest of it is Node's.
    if (v instanceof AbortSignal) return v.aborted ? "<aborted signal>" : "<signal>";
    return v;
  });
  return text ?? "undefined";
}

/* ------------------------------------------------------- mocked modules */

let ids = 0;

/** `nanoid`, for the ids the service does not take from `genId`. */
export function nextNanoid(): string {
  return `nano${++ids}`;
}

/** `spawn` of `node:child_process`, for the one story that injects no shell. */
export function recordedNodeSpawn(file: string, args: string[], opts: { env?: NodeJS.ProcessEnv }): ShellProcess {
  const { env, ...rest } = opts;
  const extra = Object.fromEntries(Object.entries(env ?? {}).filter(([k, v]) => process.env[k] !== v));
  note(`child_process.spawn(${show(file)}, ${show(args)}, ${show(rest)}) with env ${env === process.env ? "of this process" : `plus ${show(extra)}`}`, Object.keys(extra).length ? "spawn+env" : "spawn");
  return current!.newShell("local", 4242);
}

/** `tree-kill`. */
export function recordedTreeKill(pid: number, signal: string, done: () => void): void {
  note(`tree-kill(${pid}, ${signal})`, "tree-kill");
  done();
}

/* ----------------------------------------------------------------- timers */

/**
 * Fake timers, with every one that is set, cleared or let go of on the tape.
 * Returns the way back. `vi.useRealTimers()` alone does not know the wrappers for
 * its own and DELETES the globals, so its own are put back first.
 */
function recordTimers(): () => void {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const names = new Map<unknown, string>();
  let n = 0;
  const faked = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
  };
  const set = (how: "setTimeout" | "setInterval") => (fn: () => void, ms?: number): unknown => {
    const name = `${how === "setTimeout" ? "timer" : "interval"} ${++n}`;
    note(`${name} set, ${ms}ms`, `${how === "setTimeout" ? "timer" : "interval"}:${ms}`);
    const t = faked[how](() => {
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
  };
  const clear = (how: "clearTimeout" | "clearInterval") => (t: unknown): void => {
    if (names.has(t)) note(`${names.get(t)} cleared`, "clear");
    faked[how](t as never);
  };
  globalThis.setTimeout = set("setTimeout") as never;
  globalThis.setInterval = set("setInterval") as never;
  globalThis.clearTimeout = clear("clearTimeout") as never;
  globalThis.clearInterval = clear("clearInterval") as never;
  return () => {
    Object.assign(globalThis, faked);
    vi.useRealTimers();
  };
}

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

/* ----------------------------------------------------------------- fakes */

/** A shell that does nothing until a story says so. */
class Shell implements ShellProcess {
  private readonly heard = new Map<string, Array<(...args: never[]) => void>>();
  /** The marker of every probe written to it, in order. */
  readonly markers: string[] = [];
  readonly stdin: ShellProcess["stdin"];
  readonly stdout: ShellProcess["stdout"];
  readonly stderr: ShellProcess["stderr"];
  cwd?: string;

  constructor(readonly name: string, readonly pid: number | undefined, private readonly exitsOnKill: boolean) {
    this.stdin = {
      write: (chunk) => {
        const marker = /CMTERMSENTINEL_[A-Za-z0-9_-]+/.exec(chunk)?.[0];
        note(`${name} <- ${show(chunk)}`, marker ? "probe" : "command");
        if (faulty(`${name}.stdin.write`)) throw new Error(FAULT);
        if (marker) this.markers.push(marker);
      },
      on: (event, fn) => this.listen(`stdin ${event}`, fn),
    };
    this.stdout = { on: (event, fn) => this.listen(`stdout ${event}`, fn) };
    this.stderr = { on: (event, fn) => this.listen(`stderr ${event}`, fn) };
  }

  private listen(what: string, fn: (...args: never[]) => void): void {
    note(`listens to ${this.name} ${what}`);
    this.heard.set(what, [...(this.heard.get(what) ?? []), fn]);
  }

  on(event: string, fn: (...args: never[]) => void): void {
    this.listen(event, fn);
  }

  emit(what: string, ...args: unknown[]): void {
    for (const fn of this.heard.get(what) ?? []) fn(...(args as never[]));
  }

  kill(signal?: string): void {
    note(`${this.name}.kill(${signal ?? ""})`, "kill");
    if (faulty(`${this.name}.kill`)) throw new Error(FAULT);
    if (this.exitsOnKill) this.emit("exit", null);
  }
}

/** The six methods the service uses, over two maps. The real ones have their own recording. */
class Rows {
  readonly records = new Map<string, TerminalRecord>();
  readonly lines = new Map<string, TerminalLineRecord[]>();

  constructor(private readonly slow: boolean) {}

  private async op<T>(name: string, args: unknown[], fn: () => T, short: string): Promise<T> {
    note(`store.${name}(${args.map(show).join(", ")})`, short);
    if (faulty(`store.${name}`)) throw new Error(FAULT);
    if (this.slow) for (let i = 0; i < 3; i++) await turn();
    const out = fn();
    if (this.slow) note(`store.${name} is done`);
    return out;
  }

  asStore(): Store {
    const store: Pick<
      Store,
      "saveTerminalRecord" | "listTerminalRecords" | "deleteTerminalRecord" | "appendTerminalLines" | "readTerminalLines" | "pruneTerminalLog"
    > = {
      saveTerminalRecord: (rec) => this.op("saveTerminalRecord", [rec], () => (this.records.set(rec.id, { ...rec }), rec), "save"),
      listTerminalRecords: () => this.op("listTerminalRecords", [], () => [...this.records.values()].map((r) => ({ ...r })), "list"),
      deleteTerminalRecord: (id) =>
        this.op("deleteTerminalRecord", [id], () => {
          const rec = this.records.get(id) ?? null;
          this.records.delete(id);
          if (rec) this.lines.delete(rec.logId);
          return rec;
        }, "delete"),
      appendTerminalLines: (logId, lines) =>
        this.op("appendTerminalLines", [logId, lines], () => void this.lines.set(logId, [...(this.lines.get(logId) ?? []), ...lines]), "append"),
      readTerminalLines: (logId, opts) =>
        this.op("readTerminalLines", [logId, opts], () => (this.lines.get(logId) ?? []).slice(-(opts?.tail ?? 1000)), "read"),
      pruneTerminalLog: (logId, cutoff) =>
        this.op("pruneTerminalLog", [logId, cutoff], () => {
          const left = (this.lines.get(logId) ?? []).filter((l) => l.ts >= cutoff);
          this.lines.set(logId, left);
          return { lines: left.length, bytes: left.reduce((n, l) => n + l.chunk.length, 0) };
        }, "prune"),
    };
    return store as Store;
  }
}

/* ------------------------------------------------------------------- rig */

/** Makes the service. The test passes it in, because it may only be loaded once the mocks are set. */
export type MakeService = (opts: TerminalServiceOptions) => TerminalService;

/** Asks a fake to wait until the story answers it ({@link Rig.answer}). */
export const HOLD = Symbol("hold");

export interface RigOptions extends Partial<Omit<TerminalServiceOptions, "bus" | "store" | "backends" | "deps">> {
  flavour?: ShellFlavour;
  /** Local shells have a pid and a tree to kill (default: neither, like a spawn that failed). */
  pids?: boolean;
  /** Answers a tree-kill gives; {@link HOLD} waits for the story. */
  killTree?: typeof HOLD;
  /** Killing a shell does not end it by itself. */
  survivesKill?: boolean;
  /** There are backends, this many registered. */
  backends?: number;
  /** No `wantsResolve`, so the number of backends decides. */
  plainSource?: boolean;
  /** Nothing injected at all: the default spawn, clock and tree-kill. */
  defaults?: boolean;
}

let current: Rig | undefined;

export class Rig {
  svc!: TerminalService;
  readonly shells: Shell[] = [];
  readonly rows: Rows;
  /** What `resolve` answers. */
  resolution: TerminalBackendResolution | typeof HOLD | Error = { requested: "local" };
  /** What a backend's `spawn` answers: a shell with this cwd, or whatever is put here. */
  spawnAnswer: { cwd?: string } | typeof HOLD | Error | "nothing" = {};
  private readonly waiting = new Map<string, Array<{ ok: (v: unknown) => void; fail: (e: Error) => void }>>();
  private pids = false;
  private exitsOnKill = true;
  private ticks = 0;
  private calls = 0;
  private handedIn = 0;
  private lastState = "";
  /** Every signal handed in or out, and how many listeners it had when it was last looked at. */
  private readonly signals = new Map<AbortSignal, { name: string; listeners: number; ours: number }>();
  private readonly bus = new EventBus();

  constructor(private readonly world: World, private readonly make: MakeService) {
    this.rows = new Rows(world.store === "slow");
  }

  /** The service under test. A story calls this first; again for the same rows after a restart. */
  open(opts: RigOptions = {}): void {
    const { flavour = "posix", pids, killTree, survivesKill, backends, plainSource, defaults, ...rest } = opts;
    this.pids = pids ?? false;
    this.exitsOnKill = !survivesKill;
    note(`--- a service with ${show(opts)}`);
    this.bus.clear();
    this.bus.subscribe((e) => {
      const word =
        e.type === "terminal-output"
          ? `$${e.stream === "command" ? "" : e.stream === "stderr" ? "err" : "out"}`
          : e.type === "terminal-update"
            ? `<${[e.terminal.status, e.terminal.busy && "busy", e.terminal.background && "bg", e.terminal.location?.state].filter(Boolean).join(" ")}>`
            : e.type === "terminal-closed" ? "<closed>" : e.type;
      note(`event ${show(e)}`, word);
    });
    let gen = 0;
    this.svc = this.make({
      bus: this.bus,
      // Off by default: an advance of ten minutes would otherwise be 600 flushes.
      flushIntervalMs: 1e9,
      ...(this.world.store === "none" ? {} : { store: this.rows.asStore() }),
      ...(backends === undefined
        ? {}
        : {
            backends: {
              size: backends,
              ...(plainSource
                ? {}
                : {
                    wantsResolve: (ident) => {
                      note(`backends.wantsResolve(${show(ident)})`);
                      return backends > 0;
                    },
                  }),
              resolve: (ident, location) => {
                note(`backends.resolve(${show({ chatId: ident.chatId, projectId: ident.projectId })}, ${show(location)})`, "resolve");
                return this.reply("resolve", this.resolution) as Promise<TerminalBackendResolution>;
              },
            },
          }),
      ...rest,
      ...(defaults
        ? {}
        : {
            deps: {
              flavour,
              genId: () => `id${++gen}`,
              // Every reading differs, so one more or one fewer is a difference on the tape.
              now: () => Date.now() + ++this.ticks,
              spawn: (cwd: string, env?: Record<string, string>) => {
                note(`spawn(${show(cwd)}${env ? `, ${show(env)}` : ""})`, env ? "spawn+env" : "spawn");
                if (faulty("spawn")) throw new Error(FAULT);
                return this.newShell("local");
              },
              killTree: (pid: number) => {
                note(`killTree(${pid})`, "tree-kill");
                return this.reply("killTree", killTree) as Promise<void>;
              },
            },
          }),
    });
    if (this.world.listeners) {
      this.svc.onRun((e) => {
        note(`onRun hears ${show(e)}`, e.kind);
        if (faulty("onRun listener")) throw new Error(FAULT);
      });
      this.svc.onBackgroundEnd((e: BackgroundEnd) => {
        note(`onBackgroundEnd hears ${show(e)}`, `ended:${e.outcome}${e.claimed ? ":claimed" : ""}`);
        if (faulty("onBackgroundEnd listener")) throw new Error(FAULT);
      });
    }
  }

  newShell(kind: "local" | "remote", pid = this.pids && kind === "local" ? 1000 + this.shells.length : undefined): Shell {
    const shell = new Shell(`shell${this.shells.length + 1}`, pid, this.exitsOnKill);
    this.shells.push(shell);
    return shell;
  }

  /** What a fake answers: at once, or when the story says ({@link answer}). */
  private reply(what: string, value: unknown): Promise<unknown> {
    if (faulty(what)) return Promise.reject(new Error(FAULT));
    if (value === HOLD) {
      return new Promise((ok, fail) => {
        this.waiting.set(what, [...(this.waiting.get(what) ?? []), { ok, fail }]);
      });
    }
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  }

  /**
   * A plugin's machine. `before` and `after` are what its run hooks answer; with
   * neither it has no hooks, which is a different path through the service.
   */
  backend(over: Partial<TerminalBackend> & { before?: unknown; after?: unknown } = {}): TerminalBackend {
    const { before, after, ...rest } = over;
    const watch = (what: string, handed: unknown): void => {
      const signal = handed as AbortSignal;
      this.signals.set(signal, { name: `${what}'s signal`, listeners: 0, ours: 1 });
      signal.addEventListener("abort", () => note(`${what}'s signal is aborted`, "abort"));
    };
    return {
      id: "box",
      label: "Test box",
      shell: "bash",
      spawn: (info) => {
        note(`box.spawn(${show(info)})`, "box.spawn");
        watch("box.spawn", info.signal);
        const answer = this.spawnAnswer;
        if (answer === "nothing" || answer === HOLD || answer instanceof Error) {
          return this.reply("spawn", answer === "nothing" ? undefined : answer) as Promise<never>;
        }
        return this.reply("spawn", this.remote(answer.cwd)) as Promise<never>;
      },
      ...("before" in over
        ? {
            beforeRun: (info) => {
              note(`box.beforeRun(${show(info)})`, "before");
              watch("beforeRun", info.signal);
              return this.reply("beforeRun", before) as Promise<never>;
            },
          }
        : {}),
      ...("after" in over
        ? {
            afterRun: (info) => {
              note(`box.afterRun(${show(info)})`, "after");
              watch("afterRun", info.signal);
              return this.reply("afterRun", after) as Promise<never>;
            },
          }
        : {}),
      ...rest,
    };
  }

  /** A shell a backend hands over, which claims a pid that must never be used. */
  remote(cwd?: string): Shell {
    const shell = this.newShell("remote", 666);
    if (cwd !== undefined) shell.cwd = cwd;
    return shell;
  }

  /** Let the oldest held `what` go on. */
  async answer(what: string, value?: unknown): Promise<void> {
    await this.step(`${what} answers ${value instanceof Shell ? value.name : show(value)}`, () => {
      const one = this.waiting.get(what)?.shift();
      if (!one) note(`(nothing is waiting for ${what})`);
      else if (value instanceof Error) one.fail(value);
      else one.ok(value);
    });
  }

  /* ------------------------------------------------------------- steps */

  /** One step of a story: do it, let everything it set off settle, and say what changed. */
  async step(title: string, fn: () => void, short = title): Promise<void> {
    note(`> ${title}`, `\n  ${short}:`);
    try {
      fn();
    } catch (err) {
      note(`= throws ${show(err)}`, "THROWS");
    }
    // Everything the service waits for is a promise, so one turn lets all of it run.
    await turn();
    this.noteState();
  }

  /** What anyone asking would be told, when it is not what they were told last. */
  private noteState(): void {
    tape.on = false;
    const seen = {
      catalog: this.svc.catalog({ scope: "all" }),
      runs: this.svc.runs(),
      livePids: this.svc.livePids(),
      idleShells: this.svc.idleShells(Number.MAX_SAFE_INTEGER),
    };
    tape.on = true;
    const now = show(seen);
    if (now !== this.lastState) note(`state ${now}`);
    this.lastState = now;
    // One left behind on a session's signal keeps the output of its run in memory as long as the session.
    for (const [signal, seen] of this.signals) {
      const listeners = getEventListeners(signal, "abort").length - seen.ours;
      if (listeners !== seen.listeners) note(`${seen.name} has ${listeners} listening`, `(${seen.name}: ${listeners})`);
      seen.listeners = listeners;
    }
  }

  /** Call a public method. What it returns, and when a promise it returns settles, goes on the tape. */
  call<M extends Method>(method: M, ...args: Parameters<TerminalService[M]>): Promise<void> {
    return this.callAs(method, args);
  }
  private callAs<M extends Method>(method: M, args: Parameters<TerminalService[M]>, short?: string): Promise<void> {
    called.add(method);
    const n = ++this.calls;
    for (const arg of args.flatMap((a: unknown) => (a && typeof a === "object" && !(a instanceof AbortSignal) ? Object.values(a) : [a]))) {
      if (arg instanceof AbortSignal && !this.signals.has(arg)) this.signals.set(arg, { name: `signal ${++this.handedIn}`, listeners: 0, ours: 0 });
    }
    return this.step(`${method}(${args.map(show).join(", ")})`, () => {
      const out = (this.svc[method] as (...a: unknown[]) => unknown)(...args);
      if (!(out instanceof Promise)) {
        if (typeof out !== "function") note(`= ${show(out)}`, `= ${gist(out)}`);
        else this.undo = out as () => void;
        return;
      }
      out.then(
        (v) => note(`= #${n} ${method} resolves ${show(v)}`, `= ${gist(v)}`),
        (err) => note(`= #${n} ${method} rejects ${show(err)}`, "= REJECTS"),
      );
    }, short);
  }
  /** What the last subscription handed back. */
  undo: () => void = () => {};
  /** One more listener for a story to add and take away. The service's own are the rig's, and stay. */
  listener(who: string): (heard: unknown) => void {
    return (heard) => note(`${who} hears ${show(heard)}`, `(${who} hears)`);
  }

  run(command: string, over: Partial<RunTerminalArgs> = {}): Promise<void> {
    const args = { chatId: "c1", name: "main", cwd: "/work", command, ...over };
    return this.callAs("run", [args], `run ${show(command)}${Object.keys(over).length ? ` ${show(over)}` : ""}`);
  }

  private onShell(n: number | undefined, title: string, fn: (s: Shell) => void): Promise<void> {
    const shell = this.shells[(n ?? this.shells.length) - 1];
    const short = title.length > 60 ? `${title.slice(0, 40)}…` : title;
    return this.step(`${shell?.name ?? "no shell"} ${title}`, () => shell && fn(shell), `${shell?.name ?? "no shell"} ${short}`);
  }

  /** The shell prints this, as it is: a newline ends a line, and one missing does not. */
  out(text: string, n?: number): Promise<void> {
    return this.onShell(n, `prints ${show(text)}`, (s) => s.emit("stdout data", Buffer.from(text)));
  }
  err(text: string, n?: number): Promise<void> {
    return this.onShell(n, `prints to stderr ${show(text)}`, (s) => s.emit("stderr data", text));
  }
  /** The command is over: the shell reaches a probe (the last one, or the `nth`) and answers it. */
  done(exit: number | "" = 0, opts: { cwd?: string; before?: string; nth?: number; shell?: number } = {}): Promise<void> {
    return this.onShell(opts.shell, `finishes with ${show(exit)}`, (s) => {
      const marker = s.markers[(opts.nth ?? s.markers.length) - 1];
      if (!marker) return note("(no probe to answer)");
      s.emit("stdout data", Buffer.from(`${opts.before ?? ""}${marker}|${exit}|${exit === 0 ? "True" : "False"}|${opts.cwd ?? "/work"}\n`));
    });
  }
  exit(reason?: unknown, n?: number): Promise<void> {
    return this.onShell(n, `exits${reason ? ` ${show(reason)}` : ""}`, (s) => s.emit("exit", 1, reason));
  }
  fail(what: "error" | "stdin error", message: string, n?: number): Promise<void> {
    return this.onShell(n, `${what} ${show(message)}`, (s) => s.emit(what, new Error(message)));
  }
  stall(info?: unknown, n?: number): Promise<void> {
    return this.onShell(n, `stalls ${show(info)}`, (s) => s.emit("stalled", info));
  }
  resume(n?: number): Promise<void> {
    return this.onShell(n, "resumes", (s) => s.emit("resumed"));
  }
  wait(ms: number): Promise<void> {
    return this.step(`${ms}ms pass`, () => void vi.advanceTimersByTime(ms));
  }
}

/** A result in a word or two, for the outline. The full one is pinned by the other terminal tests. */
function gist(v: unknown): string {
  if (Array.isArray(v)) return `${v.length} of them`;
  if (!v || typeof v !== "object") return String(v);
  const r = v as Record<string, unknown>;
  if (!("exitCode" in r) || !("cwd" in r)) return "{…}";
  const said = ["error", "timedOut", "backgrounded", "refused", "shellExit", "notice", "notices", "ranOn"].filter((k) => r[k] !== undefined);
  return `exit ${r.exitCode}${said.length ? ` ${said.join(" ")}` : ""}`;
}

/** Every public method a story has called, in any recording so far. */
export const called = new Set<Method>();

export type Story = (r: Rig) => Promise<void>;

/** Play a story, optionally with its `fault`th call out of the service failing. */
export async function record(make: MakeService, story: Story, world: World, fault?: number): Promise<{ entries: Entry[]; ops: string[] }> {
  ids = 0;
  Object.assign(tape, { on: false, entries: [], ops: [], fault });
  resetLoggingForTest();
  const realTimers = recordTimers();
  const logs = captureLogs();
  const { push } = logs.records;
  logs.records.push = (...records) => {
    for (const { time: _time, pid: _pid, err, ...rec } of records as Array<{ time: unknown; pid: unknown; err?: { message?: string } }>) {
      note(`log ${show({ ...rec, ...(err ? { err: err.message } : {}) })}`, "log");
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
    await story(rig);
    await rig.call("dispose");
    // Whatever a slow store still had in hand belongs to this recording.
    for (let i = 0; i < 12; i++) await turn();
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
