/**
 * Writes down what the modules that fill the stores do (`stores/index.ts` lists
 * them): every store action they call, every request they send, in order, with
 * their arguments. `recordings/*.txt` holds the result, so a change to that order
 * is a diff in the PR that makes it.
 *
 * Why the order and not only the end state: on connect about twenty requests and
 * twenty stores are involved, and several of the bugs fixed there were one step
 * in the wrong place (the attention sync opened after its request went out, a
 * retry from an older connect landing on a newer one).
 *
 * Each scenario runs on a fresh copy of the app, because those modules
 * keep state no store reset reaches: which transcripts are loaded, the retry
 * timers, the connect's generation. Requests wait until the rig answers them, one
 * at a time in the order they were sent, so nothing depends on how many ticks a
 * promise chain takes. Then it is run again per request, with that one failing,
 * and with that one answered after everything else.
 */
import { expect, vi } from "vitest";
import type { WsServerEvent } from "@dispatch/shared";
import { answerTo, connectedAt, show, storage } from "./fixtures.testkit.js";

const STORES = {
  artifacts: () => import("../artifacts.js").then((m) => m.useArtifactView),
  attention: () => import("../attention.js").then((m) => m.useAttention),
  browserPreview: () => import("../browserPreview.js").then((m) => m.useBrowserPreview),
  chats: () => import("../chats.js").then((m) => m.useChats),
  checkpoints: () => import("../checkpoints.js").then((m) => m.useCheckpoints),
  config: () => import("../config.js").then((m) => m.useConfig),
  connection: () => import("../connection.js").then((m) => m.useConnection),
  harnesses: () => import("../harnesses.js").then((m) => m.useHarnesses),
  layout: () => import("../layout.js").then((m) => m.useLayout),
  mcp: () => import("../mcp.js").then((m) => m.useMcp),
  memory: () => import("../memory.js").then((m) => m.useMemory),
  messages: () => import("../messages.js").then((m) => m.useMessages),
  models: () => import("../models.js").then((m) => m.useModels),
  notices: () => import("../notices.js").then((m) => m.useNotices),
  panels: () => import("../panels.js").then((m) => m.usePanels),
  pendingSends: () => import("../pendingSends.js").then((m) => m.usePendingSends),
  projects: () => import("../projects.js").then((m) => m.useProjects),
  prs: () => import("../prs.js").then((m) => m.usePrs),
  restartResume: () => import("../restartResume.js").then((m) => m.useRestartResume),
  runners: () => import("../runners.js").then((m) => m.useRunners),
  scheduler: () => import("../scheduler.js").then((m) => m.useScheduler),
  settings: () => import("../settings.js").then((m) => m.useSettings),
  sshKeys: () => import("../sshKeys.js").then((m) => m.useSshKeys),
  subscriptions: () => import("../subscriptions.js").then((m) => m.useSubscriptions),
  terminals: () => import("../terminals.js").then((m) => m.useTerminals),
  update: () => import("../update.js").then((m) => m.useUpdate),
  usage: () => import("../usage.js").then((m) => m.useUsage),
};
type Stores = { [K in keyof typeof STORES]: Awaited<ReturnType<(typeof STORES)[K]>> };
type Index = typeof import("../index.js");

/** One request of a run: the nth time this exact call was made. */
interface Sent {
  label: string;
  nth: number;
}
const same = (a: Sent, b: Sent | undefined) => a.label === b?.label && a.nth === b.nth;

interface Waiting extends Sent {
  name: string;
  settle: (failed?: Error) => void;
}

interface Faults {
  fails?: Sent;
  /** Answered once nothing else is left to happen, timers included. */
  late?: Sent;
}

export interface Scenario {
  title: string;
  /** Gets the app to where the scenario starts. Not recorded. */
  given?: (app: App) => unknown;
  when: (app: App) => unknown;
  /** Skip the reruns with each request failing or late. */
  once?: boolean;
  /** Write only how it differs from this one, which has a recording of its own. */
  unlike?: Scenario;
}

/** A timer that keeps re-arming would never let a step end. */
const STEP_LIMIT_MS = 60_000;

export class App {
  index!: Index;
  stores!: Stores;
  /** What `planStaleReload` answers. */
  reloadPlan: "none" | "reload" = "none";
  /** Requests that fail, and with which status, for as long as the scenario leaves them here. */
  readonly down = new Map<string, number | "no answer">();
  /** Answers that differ from the ones in the fixtures. */
  readonly replies: Record<string, (...args: never[]) => unknown> = {};
  readonly lines: string[] = [];
  readonly sent: Sent[] = [];
  /** This run's copy of the class. With any other, a 404 does not look like one and is retried. */
  private ApiError!: typeof import("../../lib/api.js").ApiError;
  private recording = false;
  /** Inside a recorded call. What a store does within itself is not what is under test. */
  private depth = 0;
  private waiting: Waiting[] = [];

  private constructor(private readonly faults: Faults) {}

  static async open(faults: Faults = {}): Promise<App> {
    const app = new App(faults);
    vi.resetModules();
    vi.doMock("../../lib/api.js", async (original) => {
      const real = await original<typeof import("../../lib/api.js")>();
      app.ApiError = real.ApiError;
      return { ...real, api: app.api() };
    });
    vi.doMock("../../lib/staleReload.js", () => ({
      planStaleReload: (...args: unknown[]) => app.note("staleReload.planStaleReload", args) ?? app.reloadPlan,
      runStaleReload: async (plan: string) => app.note("staleReload.runStaleReload", [plan]),
    }));
    vi.doMock("../../lib/browserNotify.js", async (original) => ({
      ...(await original<object>()),
      ...app.inert("browserNotify", ["notifyAttention", "syncChatNotification", "closeChatNotification", "setAttentionBadge"]),
    }));
    vi.doMock("../../lib/artifactPreload.js", () => app.inert("artifactPreload", ["preloadOnArtifactUpdated"]));
    vi.doMock("../../lib/eventTap.js", async (original) => app.traced("eventTap", await original<object>(), ["publishServerEvent"]));
    vi.doMock("../navigation.js", async (original) =>
      app.traced("navigation", await original<object>(), ["reconcileActiveChat", "openPicker"]));

    app.index = await import("../index.js");
    const stores = await Promise.all(Object.entries(STORES).map(async ([name, load]) => [name, await load()] as const));
    app.stores = Object.fromEntries(stores) as Stores;
    // Its toast timer is on `window`, which this environment does not have.
    app.stores.notices.setState({ push: () => {} });
    for (const [name, store] of stores) {
      const { getState, setState } = store as { getState: () => object; setState: (patch: object) => void };
      const state = getState();
      const actions = Object.entries(state).filter(([, v]) => typeof v === "function").map(([k]) => k);
      const traced = app.traced(name, state, actions) as Record<string, unknown>;
      setState(Object.fromEntries(actions.map((k) => [k, traced[k]])));
      app.hearSubscribers(store);
    }
    return app;
  }

  /**
   * Opening a chat loads its transcript from inside `setActiveChat`, through a
   * subscription. That is not the store's own doing, so it is written down.
   */
  private hearSubscribers(store: object): void {
    const target = store as { subscribe: (heard: (...states: unknown[]) => void) => () => void };
    const subscribe = target.subscribe;
    target.subscribe = (heard) =>
      subscribe((...states) => {
        const inside = this.depth;
        this.depth = 0;
        try {
          heard(...states);
        } finally {
          this.depth = inside;
        }
      });
  }

  /* ------------------------------------------------------- what is recorded */

  private log(line: string): void {
    if (this.recording) this.lines.push(line);
  }

  private note(name: string, args: unknown[]): undefined {
    if (this.depth === 0) this.log(`  ${name}(${args.map(show).join(", ")})`);
    return undefined;
  }

  private traced(owner: string, members: object, names: string[]): object {
    const wrap = (name: string) => (...args: unknown[]) => {
      this.note(`${owner}.${name}`, args);
      this.depth++;
      try {
        return (members as Record<string, (...a: unknown[]) => unknown>)[name]!(...args);
      } finally {
        this.depth--;
      }
    };
    return { ...members, ...Object.fromEntries(names.map((n) => [n, wrap(n)])) };
  }

  /** Browser effects this environment cannot have. */
  private inert(owner: string, names: string[]): object {
    return Object.fromEntries(names.map((n) => [n, async (...args: unknown[]) => this.note(`${owner}.${n}`, args)]));
  }

  private api(): object {
    const group = (name: string) =>
      new Proxy({}, { get: (_, method) => (...args: unknown[]) => this.request(`${name}.${String(method)}`, args) });
    return new Proxy({}, { get: (_, name) => group(String(name)) });
  }

  private request(name: string, args: unknown[]): Promise<unknown> {
    const label = `${name}(${args.map(show).join(", ")})`;
    const sent = { label, nth: this.sent.filter((s) => s.label === label).length };
    if (this.recording) this.sent.push(sent);
    this.log(`  -> ${label}`);
    // Looked up now, so a scenario that needs an answer nobody wrote says so here.
    const answer = answerTo(name, args, this.replies);
    return new Promise((resolve, reject) => {
      this.waiting.push({ ...sent, name, settle: (failed) => (failed ? reject(failed) : resolve(answer)) });
    });
  }

  private answer(request: Waiting): void {
    const status = this.recording && same(request, this.faults.fails) ? 503 : this.down.get(request.name);
    this.log(`  <- ${request.label}${status ? ` FAILS ${status}` : ""}`);
    if (status === "no answer") request.settle(new TypeError("Failed to fetch"));
    else request.settle(status ? new this.ApiError(status, `${request.name} failed`) : undefined);
  }

  /* --------------------------------------------------------------- driving */

  send(evt: WsServerEvent): void {
    this.index.applyServerEvent(evt);
  }

  /** What the server says first on every new socket. */
  hello(): void {
    this.stores.connection.getState().setState("open");
    this.send({ type: "hello", serverTime: connectedAt, version: "1.0.0" });
  }

  /** The socket opens and everything the client asks for is answered. */
  async connect(): Promise<void> {
    this.hello();
    await this.settle();
  }

  /** Does one thing, then answers and waits until nothing is left to happen. */
  async step(title: string, run: () => unknown): Promise<void> {
    await this.start(title, run);
    await this.settle();
  }

  /** Does one thing and leaves its requests unanswered. */
  async start(title: string, run: () => unknown): Promise<void> {
    this.log(`* ${title}`);
    const result = run();
    if (result instanceof Promise) {
      result.then(
        (v) => this.log(v === undefined ? "  returned" : `  returned ${show(v)}`),
        (err: unknown) => this.log(`  threw ${show(err)}`),
      );
    }
    await this.idle();
  }

  /** Answers the request that has waited longest, and nothing else. */
  async answerOne(): Promise<void> {
    this.answer(this.waiting.shift()!);
    await this.idle();
  }

  /** Lets time pass and answers nothing. */
  async wait(ms: number): Promise<void> {
    const at = this.lines.length;
    await vi.advanceTimersByTimeAsync(ms);
    if (this.recording) this.lines.splice(at, 0, `  .. ${ms} ms`);
    await this.idle();
  }

  /** Answers what is waiting, oldest first, then lets timers fire, until nothing happens. */
  async settle({ timers = true, includingLate = false, forMs = STEP_LIMIT_MS } = {}): Promise<void> {
    const until = Date.now() + forMs;
    for (;;) {
      await this.idle();
      const first = this.waiting.findIndex((w) => !this.recording || !same(w, this.faults.late));
      const next = first >= 0 ? this.waiting.splice(first, 1)[0] : undefined;
      if (next) this.answer(next);
      else if (timers && vi.getTimerCount() > 0 && Date.now() < until) {
        const [before, at] = [Date.now(), this.lines.length];
        await vi.advanceTimersToNextTimerAsync();
        // Above what the timer did, which has been written down by now.
        if (this.recording) this.lines.splice(at, 0, `  .. ${Date.now() - before} ms`);
      } else if (includingLate && this.waiting.length > 0) {
        this.answer(this.waiting.shift()!);
      } else return;
    }
  }

  private async idle(): Promise<void> {
    // `setImmediate` is not faked: it runs once every promise chain has run dry.
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  }

  static async run(scenario: Scenario, faults: Faults = {}): Promise<App> {
    vi.useFakeTimers({ now: connectedAt, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    // Empty ones: Node 25 has its own and CI's Node does not, and what one run remembers must not reach the next.
    vi.stubGlobal("localStorage", storage("localStorage"));
    vi.stubGlobal("sessionStorage", storage("sessionStorage"));
    // Vite writes it into a build. Without it the app calls itself "dev", and no tab would ever count as stale.
    vi.stubGlobal("__BUILD_VERSION__", "0.9.0");
    const app = await App.open(faults);
    // As `lib/live.ts` does, before the socket opens. The first connect's own loads then meet the ones these start.
    app.index.startLiveData();
    await scenario.given?.(app);
    // What `given` started is done before the recording begins, or its answers would read as part of `when`.
    await app.settle();
    app.recording = true;
    await scenario.when(app);
    await app.settle({ includingLate: true });
    app.recording = false;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    return app;
  }
}

/** On a fresh page. Its recording is recordings/connect.txt. */
export const FIRST_CONNECT: Scenario = {
  title: "the first connect",
  when: (app) => app.step("hello", () => app.hello()),
};

/* -------------------------------------------------------------- the text */

/**
 * The recording of one scenario: the run itself, then how it differs with each
 * request failing, and with each answered last. The second is left out where it
 * changes nothing.
 */
export async function record(scenario: Scenario): Promise<string> {
  const plain = await App.run(scenario);
  const out = [`## ${scenario.title}`, ""];
  if (scenario.unlike) {
    out.push(`Unlike "${scenario.unlike.title}":`, "", ...difference((await App.run(scenario.unlike)).lines, plain.lines), "");
  } else out.push(...plain.lines, "");
  if (scenario.once) return out.join("\n");
  for (const request of plain.sent) {
    const which = `${request.label}${request.nth ? ` (request ${request.nth + 1})` : ""}`;
    const failed = await App.run(scenario, { fails: request });
    out.push(`### when it fails: ${which}`, "", ...difference(plain.lines, failed.lines), "");
    const late = difference(plain.lines, (await App.run(scenario, { late: request })).lines);
    if (late.length) out.push(`### when it answers last: ${which}`, "", ...late, "");
  }
  return out.join("\n");
}

/** Compares a file of scenarios with its recording. `vitest run src/stores/recording -u` writes it again. */
export async function expectRecording(file: string, scenarios: Scenario[]): Promise<void> {
  const texts: string[] = [];
  for (const scenario of scenarios) texts.push(await record(scenario));
  await expect(`${texts.join("\n")}`).toMatchFileSnapshot(`./recordings/${file}.txt`);
}

/** Lines removed and added, each group under the unchanged line before it. */
export function difference(before: string[], after: string[]): string[] {
  // Longest common subsequence, from the end so the walk below runs forwards.
  const common = Array.from({ length: before.length + 1 }, () => new Uint16Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      common[i]![j] = before[i] === after[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let context: string | undefined = "(start)";
  const push = (sign: string, line: string) => {
    if (context !== undefined) out.push(`  @ ${context.trim()}`);
    context = undefined;
    out.push(`${sign} ${line.trimStart()}`);
  };
  for (let i = 0, j = 0; i < before.length || j < after.length; ) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      context = before[i];
      i++;
      j++;
    } else if (j >= after.length || (i < before.length && common[i + 1]![j]! >= common[i]![j + 1]!)) push("-", before[i++]!);
    else push("+", after[j++]!);
  }
  return out;
}
