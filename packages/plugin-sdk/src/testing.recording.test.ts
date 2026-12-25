/**
 * Everything `createTestContext` does, written down.
 *
 * Plugins outside this repo test against this kit, so an error message, a copied
 * array or the order of two calls is something somebody may rely on. Each story
 * here plays one capability, its failures included, and records for every step:
 * what it returned or threw, after how many promise callbacks or milliseconds,
 * which options it read, what it called, and all a test could then see change.
 *
 * The recordings are `recordings/*.txt`. After a change that is meant to alter
 * one, run this file with `-u` and read the diff. A refactor alters none.
 *
 * What it does not cover: the links between several plugins
 * (`testing.dependencies.test.ts`) and core's side of a process a backend starts
 * (`testing.test.ts`). Here they only show that the context is wired to them.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS, PLUGIN_CAPABILITIES, PLUGIN_SHARED_LIMITS, SECRET_VALUE_MAX } from "@dispatch/shared";
import { createTestContext, createTestHost, createTestSharedStore, type TestContext, type TestContextOptions } from "./testing.js";

const NOW = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
  let n = 0;
  vi.spyOn(Math, "random").mockImplementation(() => ++n / 1000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------- writing down */

/** One line for any value. Key order, copies of `undefined`, function names and getters all show. */
function show(v: unknown, seen: unknown[] = []): string {
  if (typeof v === "string") return v.length <= 200 ? JSON.stringify(v) : `${JSON.stringify(v.slice(0, 120))}… (${v.length} characters)`;
  if (typeof v === "function") return `fn ${v.name || "(anonymous)"}/${v.length}`;
  if (v === null || typeof v !== "object") return String(v);
  if (seen.includes(v)) return "(circular)";
  const inner = [...seen, v];
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (v instanceof AbortSignal) return v.aborted ? `signal(aborted: ${show(v.reason, inner)})` : "signal";
  if (v instanceof Promise) return "Promise";
  if (v instanceof Set) return `Set(${[...v].map((x) => show(x, inner)).join(", ")})`;
  if (v instanceof Map) return `Map(${[...v].map(([k, x]) => `${show(k)} => ${show(x, inner)}`).join(", ")})`;
  if (Array.isArray(v)) return `[${v.map((x) => show(x, inner)).join(", ")}]`;
  const type = v.constructor?.name;
  const body = Object.keys(v).map((k) => `${Object.getOwnPropertyDescriptor(v, k)?.get ? "get " : ""}${k}: ${show((v as Record<string, unknown>)[k], inner)}`);
  return `${type && type !== "Object" ? `${type} ` : ""}{${body.length ? ` ${body.join(", ")} ` : ""}}`;
}

/** All a test can look at without changing anything. */
function visible(t: TestContext): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(t)) if (typeof v !== "function" && !["ctx", "settings", "routes", "tools", "ssh", "terminals", "lifecycle"].includes(k)) out[k] = show(v);
  return {
    ...out,
    "settings.get()": show(t.settings.get()),
    "routes.list()": show(t.routes.list()),
    "tools.list()": show(t.tools.list()),
    "ssh.keys": show(t.ssh.keys),
    "ssh.agentCalls": show(t.ssh.agentCalls),
    "listenerCount()": show(t.listenerCount()),
  };
}

type Pending = { label: string; done?: string };

class Recorder {
  private readonly out: string[] = [];
  private readonly watched = new Map<string, { t: TestContext; last: Record<string, string> }>();
  private reads: string[] = [];
  /** Off by default, so that a new option changes one recording and not all of them. */
  readsAtCreation = false;

  write(line: string): void {
    this.flushReads();
    this.out.push(line);
  }
  title(text: string): void {
    this.write(`${this.out.length ? "\n" : ""}# ${text}`);
  }
  /** A callback the kit calls: each call is written down where it happens. */
  fn<A extends unknown[], R>(name: string, impl?: (...args: A) => R): (...args: A) => R {
    return (...args) => {
      this.write(`    calls ${name}(${args.map((a) => show(a)).join(", ")})`);
      return impl?.(...args) as R;
    };
  }
  /**
   * `createTestContext`, noting which options are read, and in which order. Every
   * context is watched to the end of its story under a name of its own (`t`, `t2`):
   * one that took over a name hid all that happened to the first one after that.
   */
  create(opts: TestContextOptions, as = "t"): TestContext {
    let name = as;
    for (let n = 2; this.watched.has(name); n++) name = `${as}${n}`;
    const asked = new Proxy(opts, {
      get: (o, k, self) => {
        this.reads.push(String(k));
        return Reflect.get(o, k, self) as unknown;
      },
    });
    const t = createTestContext(asked);
    if (!this.readsAtCreation) this.reads = [];
    this.write(`${name} = createTestContext(${show(opts)})`);
    this.watched.set(name, { t, last: visible(t) });
    return t;
  }
  /** Do one thing and write down how it ended and what changed. */
  async step(label: string, run: () => unknown): Promise<void> {
    const p = this.begin(label, run);
    if (!p) return;
    await this.end(p);
  }
  /** Start something that waits for a later step; `end` it afterwards. */
  begin(label: string, run: () => unknown): Pending | undefined {
    this.write(`- ${label}`);
    let value: unknown;
    try {
      value = run();
    } catch (err) {
      this.finish(`throws ${show(err)}`);
      return undefined;
    }
    if (!(value instanceof Promise)) {
      this.finish(`returns ${show(value)}`);
      return undefined;
    }
    const p: Pending = { label };
    value.then(
      (v) => (p.done = `resolves ${show(v)}`),
      (err: unknown) => (p.done = `rejects ${show(err)}`),
    );
    return p;
  }
  async end(p: Pending): Promise<void> {
    const from = Date.now();
    let turns = 0;
    while (!p.done && turns < 40) {
      await null;
      turns++;
    }
    const immediate = !!p.done;
    while (!p.done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    this.finish(p.done ? `${p.done} after ${immediate ? `${turns} turns` : `${Date.now() - from} ms`}` : "does not settle");
  }
  async waiting(p: Pending | undefined): Promise<void> {
    for (let i = 0; i < 40; i++) await null;
    this.finish(p?.done ?? "is still waiting");
  }
  private finish(text: string): void {
    this.write(`    ${text}`);
    for (const [name, w] of this.watched) {
      const now = visible(w.t);
      for (const [k, v] of Object.entries(now)) if (w.last[k] !== v) this.out.push(`    ${name}.${k} is now ${v}`);
      w.last = now;
    }
  }
  private flushReads(): void {
    if (!this.reads.length) return;
    this.out.push(`    reads ${this.reads.join(", ")}`);
    this.reads = [];
  }
  text(): string {
    this.flushReads();
    return `${this.out.join("\n")}\n`;
  }
}

function story(file: string, play: (r: Recorder) => Promise<void> | void): void {
  it(`${file}: unchanged`, async () => {
    const r = new Recorder();
    await play(r);
    await expect(r.text()).toMatchFileSnapshot(`./recordings/${file}.txt`);
  });
}

/** Loosely typed on purpose: most failure paths are calls the types forbid. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const only = (r: Recorder, caps: string[], opts: Partial<TestContextOptions> = {}, name = "t") => {
  const t = r.create({ id: "me", capabilities: caps as Loose, ...opts }, name);
  return { t, ctx: t.ctx as Loose };
};

/* ------------------------------------------------------------------ stories */

story("shape", async (r) => {
  r.readsAtCreation = true;
  r.title("every option left out");
  const t = r.create({});
  const tree = (v: object, at: string, depth: number): void => {
    for (const k of Object.keys(v)) {
      const x = (v as Record<string, unknown>)[k];
      const nested = x && typeof x === "object" && !Array.isArray(x) && !(x instanceof Map) && depth > 0;
      r.write(`  ${at}.${k}${nested ? "" : `: ${show(x)}`}`);
      if (nested) tree(x, `${at}.${k}`, depth - 1);
    }
  };
  tree(t, "t", 2);
  for (const c of PLUGIN_CAPABILITIES) {
    r.title(`only ${c}`);
    const { ctx } = only(r, [c]);
    r.write(`  ctx has ${Object.keys(ctx).join(", ")}`);
    for (const k of Object.keys(ctx).slice(8)) r.write(`  ctx.${k} has ${typeof ctx[k] === "function" ? show(ctx[k]) : Object.keys(ctx[k]).join(", ")}`);
  }
  r.title("no capability at all, and some optional ones");
  r.write(`  ctx has ${Object.keys(only(r, []).ctx).join(", ")}`);
  r.write(`  ctx has ${Object.keys(only(r, ["kv"], { optionalCapabilities: ["ssh", "not-a-capability", "events"] }).ctx).join(", ")}`);
  r.title("every option given");
  const all = r.create({
    id: "full", name: "Full", version: "1.2.3", dir: "/there", settings: { a: 1 }, settingsSchema: { type: "object" }, secrets: { B: "2", A: "1" },
    manifestSecrets: ["A"], instance: { id: "i1", role: "stable" as Loose }, sharedStore: createTestSharedStore({ now: () => 5 }), projects: [], chats: [], kv: { k: [1] },
    answerAsk: () => "x", approve: () => "approved", readChat: () => "x", stateOf: () => null, dependencies: { dep: { api: { 1: { hi: () => "hi" } } } },
    optionalDependencies: ["dep"], provides: { mine: [1] }, dependents: [], sshKeys: [], sshAgent: "sock",
  });
  tree(all.ctx, "ctx", 0);
  r.title("called with nothing");
  await r.step("createTestContext()", () => createTestContext().ctx.id);
  r.title("the instance");
  for (const instance of [null, undefined, {}, { id: "x" }, { extra: true }] as Loose[]) r.write(`  ${show(instance)} gives ${show(only(r, [], { instance }).ctx.instance)}`);
  r.title("a settings schema that does not compile");
  for (const settingsSchema of [{ type: "nonsense" }, 5, null]) await r.step(`settingsSchema ${show(settingsSchema)}`, () => Object.keys(createTestContext({ settingsSchema }).ctx));
});

story("always-there", async (r) => {
  const projects = [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }] as Loose[];
  const { ctx } = only(r, [], { projects });
  await r.step("log.info", () => ctx.log.info("hello"));
  await r.step("log.warn", () => ctx.log.warn("careful", "dropped"));
  await r.step("log.error with an error", () => ctx.log.error("broke", new Error("why")));
  await r.step("log.error without one", () => ctx.log.error("broke"));
  await r.step("emit", () => ctx.emit({ n: 1 }));
  await r.step("emit to a chat", () => ctx.emit({ n: 2 }, "c1"));
  await r.step("projects.list", () => ctx.projects.list());
  await r.step("changing the returned list changes nothing", async () => ((await ctx.projects.list()).pop(), (await ctx.projects.list()).length));
  await r.step("projects.get", () => ctx.projects.get("p2"));
  await r.step("projects.get, unknown", () => ctx.projects.get("p9"));
  await r.step("a project the test adds later is seen", () => (projects.push({ id: "p3" }), ctx.projects.get("p3")));
});

story("settings", async (r) => {
  r.title("without a schema");
  const given = { a: 1, nested: { x: 1 } };
  const { t, ctx } = only(r, [], { settings: given });
  const off = ctx.settings.onChange(r.fn("first"));
  ctx.settings.onChange(r.fn("second"));
  await r.step("get", () => ctx.settings.get());
  await r.step("set one key", () => ctx.settings.set({ b: 2 }));
  await r.step("set a nested key", () => ctx.settings.set({ nested: { y: 2 } }));
  await r.step("set what is already there: nobody is told", () => ctx.settings.set({ b: 2 }));
  await r.step("set a key to null", () => ctx.settings.set({ b: null }));
  await r.step("set a key to undefined", () => ctx.settings.set({ a: undefined }));
  await r.step("set nothing", () => ctx.settings.set({}));
  await r.step("set not an object", () => ctx.settings.set(5));
  await r.step("the test sets: everybody is told, also of nothing new", () => t.settings.set(t.settings.get()));
  await r.step("both sides read one object", () => t.settings.get() === ctx.settings.get());
  await r.step("stop listening", () => off());
  await r.step("stop listening again", () => off());
  await r.step("the test sets once more", () => t.settings.set({ z: 1 }));
  let adds = 0;
  const offAdder = ctx.settings.onChange(() => void ctx.settings.onChange(r.fn(`added while telling, ${++adds}`)));
  await r.step("set with a listener that adds another: it is told from the next time on", () => ctx.settings.set({ y: 1 }));
  await r.step("the test sets with it", () => t.settings.set({ y: 2 }));
  offAdder();
  await r.step("a listener that throws", () => {
    ctx.settings.onChange(() => { throw new Error("listener broke"); });
    ctx.settings.onChange(r.fn("after the throw"));
  });
  await r.step("set with that one", () => ctx.settings.set({ q: 1 }));
  await r.step("the test sets with that one", () => t.settings.set({ q: 2 }));
  r.title("with a schema");
  const s = only(r, [], { settings: { url: 7, n: 1 }, settingsSchema: { type: "object", properties: { url: { type: "string" }, n: { type: "number", minimum: 0 } }, required: ["n"], additionalProperties: false } });
  s.ctx.settings.onChange(r.fn("listener"));
  await r.step("a value that fits", () => s.ctx.settings.set({ n: 2 }));
  await r.step("a value that does not", () => s.ctx.settings.set({ n: "two" }));
  await r.step("several that do not", () => s.ctx.settings.set({ n: -1, more: 1 }));
  await r.step("removing a required key", () => s.ctx.settings.set({ n: null }));
  await r.step("repairing the one that was wrong before", () => s.ctx.settings.set({ url: "u" }));
  await r.step("the test may set anything", () => s.t.settings.set({ n: "bad" }));
});

story("events", async (r) => {
  const { t, ctx } = only(r, ["events"]);
  const evt = (type: string, n: number) => ({ type, n }) as Loose;
  const offAll = ctx.bus.subscribe(r.fn("every"));
  const offOne = ctx.bus.on("chat-update", r.fn("chat-update"));
  await r.step("publish one it wants", () => t.publish(evt("chat-update", 1)));
  await r.step("publish one it does not", () => t.publish(evt("other", 2)));
  await r.step("the same function twice counts once", () => [ctx.bus.subscribe(ctx.log.info), ctx.bus.subscribe(ctx.log.info)].length);
  await r.step("on() with the same function twice counts twice", () => [ctx.bus.on("other", ctx.log.warn), ctx.bus.on("other", ctx.log.warn)].length);
  await r.step("publish to all of them", () => t.publish(evt("other", 3)));
  await r.step("unsubscribe", () => offAll());
  await r.step("unsubscribe again", () => offAll());
  await r.step("off", () => offOne());
  await r.step("off again", () => offOne());
  await r.step("a listener that adds another", () => void ctx.bus.subscribe(() => void ctx.bus.subscribe(r.fn("added"))));
  await r.step("publish", () => t.publish(evt("x", 4)));
  await r.step("a listener that throws", () => void ctx.bus.subscribe(() => { throw new Error("listener broke"); }));
  await r.step("one after it", () => void ctx.bus.subscribe(r.fn("last")));
  await r.step("publish", () => t.publish(evt("x", 5)));
  r.title("without the capability");
  const none = only(r, []);
  await r.step("publish", () => none.t.publish(evt("x", 1)));
});

const KEYS = [
  { id: "k2", name: "Zed", fingerprint: "SHA256:zzz" },
  { id: "k1", name: "alpha", fingerprint: "SHA256:aaa" },
] as Loose[];

story("ssh", async (r) => {
  const { t, ctx } = only(r, ["ssh"], { sshKeys: KEYS });
  const off = ctx.ssh.onChange(r.fn("onChange"));
  await r.step("keys", () => ctx.ssh.keys());
  await r.step("agent", () => ctx.ssh.agent());
  for (const key of ["k1", " k1 ", "SHA256:zzz", "zzz", "ZED", "nope", "", 5, null]) await r.step(`agent for ${show(key)}`, () => ctx.ssh.agent({ key }));
  await r.step("agent for undefined", () => ctx.ssh.agent({ key: undefined }));
  await r.step("grant", () => t.ssh.grant({ id: "k3", name: "Beta", fingerprint: "SHA256:bbb" } as Loose));
  await r.step("grant one it has", () => t.ssh.grant({ id: "k3", name: "Other" } as Loose));
  // The weaker matches come first in the list, so taking the first match of any kind would answer with them.
  const clash = only(r, ["ssh"], {
    sshKeys: [{ id: "k4", name: "k2", fingerprint: "SHA256:ddd" }, { id: "k5", name: "aaa", fingerprint: "SHA256:k2" }, ...KEYS] as Loose[],
  });
  await r.step("an id wins over a fingerprint and a name granted before it", () => clash.ctx.ssh.agent({ key: "k2" }));
  await r.step("a fingerprint wins over a name granted before it", () => clash.ctx.ssh.agent({ key: "aaa" }));
  await r.step("revoke", () => t.ssh.revoke("k1"));
  await r.step("revoke one it does not have", () => t.ssh.revoke("k1"));
  const offAdder = ctx.ssh.onChange(() => (offAdder(), void ctx.ssh.onChange(r.fn("added while telling"))));
  await r.step("a listener that adds another: here it is told at once", () => t.ssh.grant({ id: "k6", name: "six", fingerprint: "SHA256:fff" } as Loose));
  await r.step("stop listening", () => off());
  await r.step("stop listening again", () => off());
  await r.step("revoke unheard", () => t.ssh.revoke("k2"));
  await r.step("the test's own list is left alone", () => KEYS.length);
  r.title("an agent the test chose");
  await r.step("a string", () => only(r, ["ssh"], { sshKeys: KEYS, sshAgent: "sock" }).ctx.ssh.agent({ key: "k1" }));
  await r.step("a function, no key", () => only(r, ["ssh"], { sshKeys: KEYS, sshAgent: r.fn("sshAgent", () => "made") }).ctx.ssh.agent());
  await r.step("a function, a key", () => only(r, ["ssh"], { sshKeys: KEYS, sshAgent: r.fn("sshAgent", () => "made") }).ctx.ssh.agent({ key: "zed" }));
  await r.step("a function that throws", () => only(r, ["ssh"], { sshAgent: () => { throw new Error("no agent"); } }).ctx.ssh.agent());
  r.title("without the capability");
  await r.step("grant", () => only(r, []).t.ssh.grant(KEYS[0]));
});

story("approvals", async (r) => {
  r.title("requests the host refuses");
  const { ctx } = only(r, ["approvals"]);
  for (const [chat, req] of [
    ["", { title: "t" }], [5, { title: "t" }], ["c", undefined], ["c", {}], ["c", { title: "  " }], ["c", { title: 5 }], ["c", { title: "x".repeat(201) }],
    ["c", { title: "t", detail: 5 }], ["c", { title: "t", detail: "x".repeat(4001) }], ["c", { title: "t", command: "x".repeat(8001) }], ["c", { title: "t", cwd: "x".repeat(1001) }],
    ["c", { title: "t", machine: null }], ["c", { title: "t", machine: "x".repeat(201) }], ["c", { title: "t", timeoutSeconds: 0 }], ["c", { title: "t", timeoutSeconds: -1 }],
    ["c", { title: "t", timeoutSeconds: NaN }], ["c", { title: "t", timeoutSeconds: Infinity }], ["c", { title: "t", timeoutSeconds: 1e9 }], ["c", { title: "t", timeoutSeconds: "5" }],
  ] as Loose[]) await r.step(`request(${show(chat)}, ${show(req)})`, () => ctx.approvals.request(chat, req));
  r.title("answers");
  await r.step("everything exactly at its limit", async () => (await ctx.approvals.request("c", { title: "x".repeat(200), detail: "x".repeat(4000), command: "x".repeat(8000), cwd: "x".repeat(1000), machine: "x".repeat(200), timeoutSeconds: PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS })).decision);
  await r.step("nobody answers", () => ctx.approvals.request("c", { title: " padded ", detail: "d", command: "ls", cwd: "/", machine: "m", timeoutSeconds: 5 }));
  await r.step("already withdrawn", () => ctx.approvals.request("c", { title: "t", signal: AbortSignal.abort(new Error("gone")) }));
  for (const answer of ["approved", "denied", { decision: "approved", by: "Mo" }, { decision: "denied", by: "Mo" }, { decision: "timeout", by: "Mo" }, { decision: "approved", by: "" }, { decision: "approved", extra: 1 }, undefined] as Loose[]) {
    await r.step(`the test answers ${show(answer)}`, () => only(r, ["approvals"], { approve: r.fn("approve", () => answer) }).ctx.approvals.request("c", { title: "t" }));
  }
  await r.step("the test answers later", () => only(r, ["approvals"], { approve: async () => { await null; return "approved"; } }).ctx.approvals.request("c", { title: "t" }));
  await r.step("the test's answer throws", () => only(r, ["approvals"], { approve: () => { throw new Error("no"); } }).ctx.approvals.request("c", { title: "t" }));
  await r.step("the test's answer rejects", () => only(r, ["approvals"], { approve: () => Promise.reject(new Error("no")) }).ctx.approvals.request("c", { title: "t" }));
  r.title("withdrawn while waiting");
  const w = only(r, ["approvals"], { approve: () => new Promise(() => {}) });
  const ac = new AbortController();
  const p = r.begin("request", () => w.ctx.approvals.request("c", { title: "t", signal: ac.signal }));
  await r.waiting(p);
  await r.step("abort", () => ac.abort());
  await r.end(p!);
});

story("tools", async (r) => {
  const { t, ctx } = only(r, ["tools"], { name: "My Plugin" });
  const ok = { name: "ok", description: "Does it.", handler: r.fn("handler", () => "done") };
  for (const [label, tool] of [
    ["nothing", undefined], ["null", null], ["a string", "x"], ["no name", { ...ok, name: undefined }], ["a bad name", { ...ok, name: "Bad-Name" }], ["an empty name", { ...ok, name: "" }],
    ["a name too long with the plugin's", { ...ok, name: `a${"b".repeat(60)}` }], ["no description", { ...ok, description: undefined }], ["a blank description", { ...ok, description: "  " }],
    ["a description too long", { ...ok, description: "x".repeat(4001) }], ["no handler", { ...ok, handler: "x" }], ["a schema that is no object", { ...ok, inputSchema: { type: "string" } }], ["a null schema", { ...ok, inputSchema: null }],
  ] as Loose[]) await r.step(`register ${label}`, () => ctx.tools.register(tool));
  let off: Loose;
  await r.step("a name and a description exactly at their limits", () => {
    const longest = "a".repeat(64 - "mcp__dispatch-plugin-me__".length);
    ctx.tools.register({ ...ok, name: longest, description: "x".repeat(4000) })();
    return longest.length;
  });
  await r.step("register", () => (off = ctx.tools.register(ok)));
  await r.step("register it again", () => ctx.tools.register(ok));
  await r.step("register one with a schema", () => ctx.tools.register({ ...ok, name: "another", inputSchema: { type: "object", properties: { a: {} } } }));
  await r.step("get", () => t.tools.get("ok"));
  await r.step("get one with a schema", () => t.tools.get("another"));
  await r.step("get one that is not there", () => t.tools.get("nope"));
  await r.step("call", () => t.tools.call("ok"));
  await r.step("call with arguments and a chat", () => t.tools.call("ok", { a: 1 }, { chatId: "c1", extra: true } as Loose));
  await r.step("call one that is not there", () => t.tools.call("nope"));
  await r.step("unregister", () => off());
  await r.step("unregister again", () => off());
  await r.step("register the name anew", () => void ctx.tools.register({ ...ok }));
  await r.step("the first unregister leaves the new one", () => off());
  const results: [string, () => unknown][] = [
    ["nothing", () => undefined], ["a number", () => 5], ["text content", () => ({ content: [{ type: "text", text: "hi" }] })], ["an error result", () => ({ content: [{ type: "text", text: "no" }], isError: true })],
    ["content it cannot show", () => ({ content: [{ type: "video" }] })], ["very long text", () => "x".repeat(200_001)], ["a promise", async () => "later"], ["a throw", () => { throw new Error("broke"); }],
    ["a thrown string", () => { throw "broke"; }], ["a rejection", () => Promise.reject(new Error("broke"))],
  ];
  for (const named of [true, false]) {
    r.title(named ? "results, with a display name" : "failures, with the id for a name");
    for (const [label, handler] of named ? results : results.slice(4, 8)) {
      const one = only(r, ["tools"], named ? { name: "My Plugin" } : {});
      one.ctx.tools.register({ name: "x", description: "d", handler });
      await r.step(`a handler giving ${label}`, () => one.t.tools.call("x"));
    }
  }
  r.title("one tool too many");
  const many = only(r, ["tools"]);
  for (let i = 0; i < 32; i++) many.ctx.tools.register({ ...ok, name: `t${i}` });
  await r.step("the 33rd", () => many.ctx.tools.register({ ...ok, name: "t32" }));
});

story("shared", async (r) => {
  const clock = { now: 1_000 };
  const store = createTestSharedStore({ now: () => clock.now });
  const a = only(r, ["shared"], { sharedStore: store, instance: { id: "A", role: "stable" as Loose } }, "a").ctx.shared;
  const b = only(r, ["shared"], { sharedStore: store, instance: { id: "B", role: "dev" as Loose } }, "b").ctx.shared;
  const nobody = only(r, ["shared"], { sharedStore: store, instance: null }, "nobody").ctx.shared;
  const other = only(r, ["shared"], { id: "me2", sharedStore: store }, "other").ctx.shared;
  const stored = () => r.write(`    store ${show(store)}`);
  r.title("values");
  await r.step("get, nothing there", () => a.get("k"));
  await r.step("entry, nothing there", () => a.entry("k"));
  const value = { deep: [1, undefined, new Date(0)] };
  await r.step("set", () => a.set("k", value));
  await r.step("get", () => a.get("k"));
  await r.step("entry from the other instance", () => b.entry("k"));
  await r.step("each read is a copy", async () => (await a.get("k")) === (await a.get("k")));
  await r.step("another plugin does not see it", () => other.get("k"));
  await r.step("another plugin counts its own versions", () => other.set("k", "theirs"));
  await r.step("set without an instance", () => nobody.set("n", 1));
  await r.step("entry", () => a.entry("n"));
  await r.step("compareAndSet, right version", () => b.compareAndSet("k", 1, "two"));
  await r.step("compareAndSet, old version", () => a.compareAndSet("k", 1, "three"));
  await r.step("compareAndSet, not there but a version expected", () => a.compareAndSet("new", 4, 1));
  await r.step("compareAndSet, there but none expected", () => a.compareAndSet("k", null, 1));
  await r.step("compareAndSet, create", () => a.compareAndSet("new", null, 1));
  await r.step("compareAndSet to undefined", () => a.compareAndSet("new", 4, undefined));
  await r.step("set to undefined", () => a.set("n", undefined));
  await r.step("set after a delete: the version is not reused", () => a.set("n", 1));
  await r.step("list, sorted", async () => (await a.set("a", 1), await a.list()));
  await r.step("list a prefix", () => a.list("k"));
  await r.step("another plugin's list", () => other.list());
  await r.step("delete", () => a.delete("k"));
  await r.step("delete again", () => a.delete("k"));
  stored();
  r.title("what the host refuses");
  for (const key of ["", 5, "x".repeat(257)]) for (const op of ["get", "entry", "set", "compareAndSet", "delete"]) await r.step(`${op}(${show(key)})`, () => a[op](key, null, 1));
  await r.step("a value with no JSON", () => a.set("k", () => 1));
  await r.step("a value too big", () => a.set("k", "x".repeat(1024 * 1024)));
  await r.step("the refused write used up a version", () => a.set("k", 1));
  await r.step("a key and a value exactly at their limits", async () => {
    const key = "x".repeat(256);
    return [await a.set(key, "x".repeat(PLUGIN_SHARED_LIMITS.valueBytes - 2)), await a.delete(key)];
  });
  await r.step("a lock name and lease times exactly at their limits", async () => {
    const name = "x".repeat(128), leases = [];
    for (const ttlMs of [PLUGIN_SHARED_LIMITS.minTtlMs, PLUGIN_SHARED_LIMITS.maxTtlMs]) {
      const lease = await a.lock(name, { ttlMs });
      leases.push(lease.expiresAt - lease.acquiredAt);
      await lease.release();
    }
    return leases;
  });
  for (const name of ["", 5, "x".repeat(129)]) for (const op of ["lock", "holder"]) await r.step(`${op}(${show(name)})`, () => a[op](name));
  for (const ttlMs of [999, 3_600_001, NaN, "5000"]) await r.step(`lock for ${show(ttlMs)}`, () => a.lock("l", { ttlMs }));
  r.title("locks");
  const got: Record<string, Loose> = {};
  const take = (who: Loose, as: string, name: string, o?: Loose) => async () => (got[as] = await who.lock(name, o));
  await r.step("holder, nobody", () => a.holder("l"));
  await r.step("lock", take(a, "a", "l", { ttlMs: 10_000, onLost: r.fn("a.onLost") }));
  await r.step("holder, asked by it", () => a.holder("l"));
  await r.step("holder, asked by the other", () => b.holder("l"));
  await r.step("holder, asked without an instance", () => nobody.holder("l"));
  await r.step("lock, taken", take(b, "no", "l"));
  await r.step("a free lock, already withdrawn: not taken", async () => [await b.lock("free", { signal: AbortSignal.abort() }), await b.holder("free")]);
  clock.now += 5_000;
  await r.step("renew", () => got.a.renew());
  await r.step("the lease, for as long as it was taken", () => got.a);
  await r.step("renew for longer", () => got.a.renew(20_000));
  await r.step("renew for too short a time", () => got.a.renew(PLUGIN_SHARED_LIMITS.minTtlMs - 1));
  await r.step("renew for too long", () => got.a.renew(PLUGIN_SHARED_LIMITS.maxTtlMs + 1));
  await r.step("the lease", () => got.a);
  const p = r.begin("lock, waiting", () => b.lock("l", { waitMs: 60_000 }).then((l: Loose) => (got.b = l)));
  await r.waiting(p);
  await r.step("release", () => got.a.release());
  await r.end(p!);
  await r.step("release again: the new holder keeps it", async () => (await got.a.release(), await a.holder("l")));
  await r.step("renew a released one", () => got.a.renew());
  clock.now += 40_000;
  await r.step("holder of a lease that ran out", () => a.holder("l"));
  await r.step("lock it over", take(nobody, "c", "l", { ttlMs: 10_000, onLost: r.fn("c.onLost") }));
  await r.step("holder without an instance", () => a.holder("l"));
  await r.step("holder without an instance, asked without one: still not mine", () => nobody.holder("l"));
  await r.step("the one before renews: lost, nobody to tell", () => got.b.renew());
  await r.step("and reads as lost", () => got.b.lost);
  await r.step("and releases: the new holder keeps it", async () => (await got.b.release(), await a.holder("l")));
  clock.now += 10_000;
  await r.step("renew one that ran out", () => got.c.renew());
  await r.step("again: told once", () => got.c.renew());
  await r.step("lock with the default ttl", take(a, "d", "l"));
  const ac = new AbortController();
  const q = r.begin("lock, waiting, then withdrawn", () => b.lock("l", { waitMs: 60_000, signal: ac.signal }));
  await r.waiting(q);
  await r.step("abort", () => ac.abort());
  await r.end(q!);
  const s = r.begin("lock, waiting until time is up", () => b.lock("l", { waitMs: 50 }));
  await r.waiting(s);
  clock.now += 50;
  await r.end(s!);
  stored();
  r.title("a store of its own");
  const x = only(r, ["shared"], {}, "x").ctx.shared;
  await r.step("set", () => x.set("k", 1));
  await r.step("entry", () => x.entry("k"));
  await r.step("another context does not see it", () => only(r, ["shared"], {}, "y").ctx.shared.get("k"));
});

story("routes", async (r) => {
  r.title("nothing registered");
  await r.step("call", () => only(r, ["routes"]).t.routes.call("get", "/"));
  r.title("some routes");
  const { t, ctx } = only(r, ["routes"]);
  await r.step("define", () =>
    ctx.routes((router: Loose) => {
      r.write(`    router ${show(router)}`);
      router.get("/", r.fn("root", () => "root"));
      router.get("/chats/:chatId/x", r.fn("chat", () => ({ ok: true })));
      router.get("chats/fixed/x", r.fn("never", () => "shadowed"));
      router.post("/items", r.fn("items", async (_req: Loose, reply: Loose) => {
        reply.code(201).header("X-One", "1").type("text/plain");
        return reply.statusCode;
      }));
      router.put("/items/:id", r.fn("put", (_req: Loose, reply: Loose) => { reply.send({ sent: true }); return "ignored"; }));
      router.delete("/items/:id", r.fn("delete", (_req: Loose, reply: Loose) => { reply.send(undefined); return "ignored"; }));
      router.get("/throws", () => { throw new Error("handler broke"); });
      router.get("/rejects", () => Promise.reject(new Error("handler broke")));
      return "what define returns";
    }));
  await r.step("root", () => t.routes.call("GET", "/"));
  await r.step("root, no path", () => t.routes.call("GET", ""));
  await r.step("a parameter, encoded", () => t.routes.call("get", "/chats/a%20b/x/"));
  await r.step("a path two routes match: the first registered answers", () => t.routes.call("get", "/chats/fixed/x"));
  await r.step("a query in the path and beside it", () => t.routes.call("get", "/chats/1/x?a=1&b=2&a=3", { query: { b: "given", c: ["x", "y"] }, params: { chatId: "given", more: "1" }, headers: { "X-Up": "1" }, body: { b: 1 } }));
  await r.step("status and headers, value returned", () => t.routes.call("post", "/items", { body: "b" }));
  await r.step("sent wins over returned", () => t.routes.call("put", "/items/7"));
  await r.step("sent nothing, and that wins over returned", () => t.routes.call("delete", "/items/7"));
  await r.step("a throw", () => t.routes.call("get", "/throws"));
  await r.step("a rejection", () => t.routes.call("get", "/rejects"));
  await r.step("a parameter that does not decode", () => t.routes.call("get", "/chats/%/x"));
  await r.step("no such path", () => t.routes.call("get", "/nope?x=1"));
  await r.step("no such method", () => t.routes.call("patch", "/items"));
});

story("secrets", async (r) => {
  for (const [title, caps, opts] of [
    ["read only, no list in the manifest", ["secrets"], {}], ["read only, some listed", ["secrets"], { manifestSecrets: ["B", "MY_*"] }], ["read only, none listed", ["secrets"], { manifestSecrets: [] }],
    ["write only", ["secrets:write"], {}], ["write, some listed", ["secrets", "secrets:write"], { manifestSecrets: ["B", "MY_*"] }], ["write, no list", ["secrets", "secrets:write"], {}],
  ] as Loose[]) {
    r.title(title);
    const { t, ctx } = only(r, caps, { secrets: { B: "b", A: "a", MY_ONE: "1" }, ...opts });
    r.write(`  ctx.secrets ${show(ctx.secrets)}`);
    if (!ctx.secrets) continue;
    await r.step("list", () => ctx.secrets.list());
    for (const name of ["A", "B", "MY_ONE", "NOPE"]) await r.step(`get ${name}`, () => ctx.secrets.get(name));
    await r.step("one the test adds", () => (t.secrets.set("MY_TWO", "2"), ctx.secrets.get("MY_TWO")));
    if (!ctx.secrets.set) continue;
    for (const [name, value] of [["bad name", "x"], ["", "x"], ["A", "x"], ["B", ""], ["B", 5], ["B", undefined], ["B", "x".repeat(SECRET_VALUE_MAX + 1)], ["B", "x".repeat(SECRET_VALUE_MAX)], ["B", "new"], ["MY_NEW", "n"]] as Loose[]) await r.step(`set ${show(name)} to ${show(value)}`, () => ctx.secrets.set(name, value));
    for (const name of ["bad name", "A", "B", "B"]) await r.step(`delete ${show(name)}`, () => ctx.secrets.delete(name));
  }
});

story("kv", async (r) => {
  const { t, ctx } = only(r, ["kv"], { kv: { b: { x: 1 }, a: 1 } });
  await r.step("get", () => ctx.kv.get("b"));
  await r.step("get, not there", () => ctx.kv.get("nope"));
  await r.step("a read is not a copy", async () => (await ctx.kv.get("b")) === t.kv.get("b"));
  await r.step("set stores what JSON keeps", () => ctx.kv.set("c", { d: new Date(0), u: undefined, n: NaN }));
  await r.step("set to undefined", () => ctx.kv.set("a", undefined));
  await r.step("set to null", () => ctx.kv.set("a", null));
  await r.step("set to a function", () => ctx.kv.set("f", () => 1));
  await r.step("set to a loop", () => { const loop: Loose = {}; loop.self = loop; return ctx.kv.set("f", loop).catch((e: Error) => { throw new Error(e.name); }); });
  await r.step("list", () => ctx.kv.list());
  await r.step("list a prefix", () => ctx.kv.list("b"));
  await r.step("delete", () => ctx.kv.delete("b"));
  await r.step("delete, not there", () => ctx.kv.delete("b"));
});

const CHATS = [
  { id: "c1", title: "First Chat", projectId: "p1", status: "idle", archived: false, updatedAt: 10, prs: [{ number: 1 }] },
  { id: "c2", title: "second", projectId: "p2", status: "running", archived: true, updatedAt: 20 },
  { id: "c3", title: "third", projectId: "p1", status: "running", archived: false, updatedAt: 30 },
] as Loose[];

story("chats", async (r) => {
  r.title("reading");
  const { t, ctx } = only(r, ["chats:read"], { chats: CHATS });
  for (const q of [undefined, {}, { projectId: "p1" }, { archived: true }, { status: "running" }, { since: 20 }, { limit: 1 }, { limit: 0 }, { archived: true, projectId: "p2", status: "running", since: 20, limit: 5 }]) await r.step(`list(${show(q)})`, () => ctx.chats.list(q));
  await r.step("at most 50", async () => (await only(r, ["chats:read"], { chats: Array.from({ length: 60 }, () => ({ id: "x" })) as Loose }).ctx.chats.list()).length);
  await r.step("find", () => ctx.chats.find({ query: "CHAT" }));
  await r.step("find without a query", () => ctx.chats.find({}));
  await r.step("read", () => ctx.chats.read("c1"));
  await r.step("read a view", () => ctx.chats.read("c1", "full"));
  await r.step("state", () => ctx.chats.state("c1"));
  await r.step("state without PRs", () => ctx.chats.state("c3"));
  await r.step("state, no such chat", () => ctx.chats.state("nope"));
  await r.step("attention.list", async () => (t.attention.push({ id: "q1", kind: "question" } as Loose), await ctx.attention.list()));
  await r.step("it is a copy", async () => (await ctx.attention.list()) === t.attention);
  r.title("the test's own answers");
  const own = only(r, ["chats:read"], { readChat: r.fn("readChat", () => "text"), stateOf: r.fn("stateOf", (id: string) => (id === "c1" ? ({ chatId: id } as Loose) : null)) });
  await r.step("read", () => own.ctx.chats.read("c1"));
  await r.step("state", () => own.ctx.chats.state("c1"));
  await r.step("state, null", () => own.ctx.chats.state("c2"));
  r.title("writing");
  const w = only(r, ["chats:write"], { answerAsk: r.fn("answerAsk", (_chat: string, q: string) => (q === "known?" ? "yes" : q === "empty?" ? "" : undefined)) });
  await r.step("send", () => w.ctx.chats.send("c1", "hi"));
  await r.step("send with everything", () => w.ctx.chats.send("c1", "hi", { delivery: "queue", sender: "Bot", other: 1 }));
  await r.step("ask, answered", () => w.ctx.chats.ask("c1", "known?"));
  await r.step("ask, answered with nothing", () => w.ctx.chats.ask("c1", "empty?", { timeoutSeconds: 0, sender: "" }));
  await r.step("ask, not answered", () => w.ctx.chats.ask("c1", "unknown?", { timeoutSeconds: 5, sender: "Bot" }));
  await r.step("ask with nobody to answer", () => only(r, ["chats:write"]).ctx.chats.ask("c1", "known?"));
  await r.step("reply", () => w.ctx.chats.reply("ask-1", "ok"));
  await r.step("answer, no such item", () => w.ctx.attention.answer("q1", { answer: "a" }));
  w.t.attention.push({ id: "q1", kind: "question" } as Loose, { id: "p1", kind: "permission" } as Loose);
  await r.step("answer a question", () => w.ctx.attention.answer("q1", { answer: "a" }));
  await r.step("answer something else", () => w.ctx.attention.answer("p1", { decline: true }));
});

story("small-ones", async (r) => {
  r.title("memory");
  const m = only(r, ["memory"]);
  await r.step("recall, nothing there", () => m.ctx.memory.recall("p1"));
  await r.step("remember", () => m.ctx.memory.remember("p1", { name: "one", description: "First", body: "Body A" }));
  await r.step("remember another", () => m.ctx.memory.remember("p1", { name: "two", description: "Second", body: "Body B" }));
  await r.step("remember the first anew", () => m.ctx.memory.remember("p1", { name: "one", description: "First", body: "Body C" }));
  await r.step("recall all", () => m.ctx.memory.recall("p1"));
  for (const word of ["body b", "BODY B", "SECOND", "Two"]) await r.step(`recall by ${word}`, () => m.ctx.memory.recall("p1", word));
  await r.step("recall, no match", () => m.ctx.memory.recall("p1", "zzz"));
  await r.step("recall for another project", () => m.ctx.memory.recall("p2"));
  await r.step("forget", () => m.ctx.memory.forget("p1", "one"));
  await r.step("forget, no such project", () => m.ctx.memory.forget("p9", "one"));
  r.title("processes");
  const p = only(r, ["process"]);
  await r.step("start, not there", () => p.ctx.processes.start("web"));
  await r.step("stop, not there", () => p.ctx.processes.stop("web"));
  p.t.processes.set("web", { id: "web", status: "idle", ports: [1] }).set("db", { id: "db", status: "idle" });
  await r.step("start", () => p.ctx.processes.start("web"));
  await r.step("stop", () => p.ctx.processes.stop("web"));
  await r.step("list", () => p.ctx.processes.list());
  await r.step("a row is a copy, its ports are not", async () => { const [row] = await p.ctx.processes.list(); return [row === p.t.processes.get("web"), row.ports === p.t.processes.get("web")!.ports]; });
  r.title("runner");
  const n = only(r, ["runner"]);
  n.t.runnerProcesses.push({ id: "r1", ports: [5] } as Loose);
  n.t.reservedPorts.push({ port: 80, owner: "me", reason: "why" });
  await r.step("list", () => n.ctx.runner.list());
  await r.step("a row and its ports are copies", async () => { const [row] = await n.ctx.runner.list(); return [row === n.t.runnerProcesses[0], row.ports === n.t.runnerProcesses[0]!.ports]; });
  await r.step("reservedPorts", () => n.ctx.runner.reservedPorts());
  r.title("oauth");
  const o = only(r, ["oauth"]);
  o.t.oauthTokens.set("gh", "tok").set("gl", "tok2");
  await r.step("connectUrl", () => o.ctx.oauth.connectUrl("a b"));
  await r.step("token", () => o.ctx.oauth.token("gh"));
  await r.step("token, not there", () => o.ctx.oauth.token("x"));
  await r.step("disconnect", () => o.ctx.oauth.disconnect("gh"));
  r.title("providers");
  const v = only(r, ["providers"]);
  for (const [kind, id] of [["a", "b"], ["claude", "claude"], ["mine", "mine"], ["mine", "mine"], ["more", "more"]]) await r.step(`register ${kind} as ${id}`, () => v.ctx.providers.register({ kind }, { id }));
});

story("terminals", async (r) => {
  const { t, ctx } = only(r, ["terminals"]);
  const back = (id: string, more: Loose = {}) => ({ id, spawn: r.fn(`${id}.spawn`, async () => "handle"), ...more });
  r.title("registering");
  for (const id of ["", "Bad", "a_b", "-a", "local", "other/x", "me/x/y", "x".repeat(49)]) await r.step(`register ${show(id)}`, () => ctx.terminals.registerBackend(back(id)));
  await r.step("register with a wrong fallback", () => ctx.terminals.registerBackend(back("f", { fallback: "maybe" })));
  await r.step("spawn, none registered", () => t.terminals.spawn("box", { chatId: "c1" }));
  await r.step("register box", () => ctx.terminals.registerBackend(back("box", { fallback: "local", dispose: r.fn("box.dispose", async () => "disposed") })));
  await r.step("register box again", () => ctx.terminals.registerBackend(back("box")));
  await r.step("register me/x", () => ctx.terminals.registerBackend(back("me/x", { fallback: "refuse" })));
  r.title("ports");
  const port = (over: Loose = {}) => ({ chatId: "c1", remotePort: 5173, localPort: 9, url: "http://127.0.0.1:9/a?b#c", ...over });
  await r.step("publishPort, not its backend", () => ctx.terminals.publishPort("nope", port()));
  await r.step("publishPort, a remoteUrl that is none", () => ctx.terminals.publishPort("box", port({ remoteUrl: "ftp://x" })));
  let off: Loose;
  await r.step("publishPort", () => (off = ctx.terminals.publishPort("box", port())));
  await r.step("publishPort, the same one anew", () => void ctx.terminals.publishPort("me/x", port({ remoteUrl: "https://given/" })));
  await r.step("unpublish the replaced one", () => off());
  for (const url of ["https://[::1]:4/p", "HTTP://h", "ws://h:1/x", "", "http://h?q=1"]) await r.step(`publishPort for ${show(url)}`, () => (off = ctx.terminals.publishPort("box", port({ url, remotePort: url.length }))));
  await r.step("unpublish", () => off());
  await r.step("ports", () => ctx.terminals.ports("c1"));
  await r.step("ports of another chat", () => ctx.terminals.ports("c2"));
  r.title("status and updates");
  for (const [id, status] of [["nope", { state: "online" }], ["box", undefined], ["box", {}], ["box", { state: "odd" }], ["box", { state: "offline", detail: "d" }], ["box", { state: "online" }]] as Loose[]) await r.step(`setStatus ${id} ${show(status)}`, () => ctx.terminals.setStatus(id, status));
  for (const [id, update] of [["nope", {}], ["box", { label: "" }], ["box", { label: " " }], ["box", { label: 5 }], ["box", { label: "Box" }], ["box", { shell: "zsh" }], ["box", undefined]] as Loose[]) await r.step(`updateBackend ${id} ${show(update)}`, () => ctx.terminals.updateBackend(id, update));
  r.title("runs in flight");
  const offRun = ctx.terminals.onRun(r.fn("onRun"));
  ctx.terminals.onRun(() => { throw new Error("listener broke"); });
  ctx.terminals.onRun(r.fn("onRun after the throw"));
  await r.step("startRun", () => t.terminals.startRun({ chatId: "c1" }));
  await r.step("startRun on its backend", () => t.terminals.startRun({ chatId: "c2", projectId: "p1", backend: "box", command: "ls", startedAt: 5 }));
  await r.step("startRun, an id in use", () => t.terminals.startRun({ chatId: "c1", runId: "test-run-1" }));
  await r.step("startRun, an id of its own", () => t.terminals.startRun({ chatId: "c1", runId: "own" }));
  for (const f of [undefined, {}, { chatId: "c1" }, { projectId: "p1" }, { backend: "box" }, { chatId: "c1", backend: "box" }]) await r.step(`runs(${show(f)})`, () => ctx.terminals.runs(f));
  await r.step("endRun", () => t.terminals.endRun("own"));
  await r.step("endRun, not there", () => t.terminals.endRun("own"));
  const offAdder = ctx.terminals.onRun(() => void ctx.terminals.onRun(r.fn("added while telling")));
  await r.step("a listener that adds another: it is told from the next time on", () => t.terminals.startRun({ chatId: "c3", runId: "adds" }).runId);
  offAdder();
  await r.step("the next time", () => t.terminals.endRun("adds"));
  await r.step("stop listening", () => offRun());
  await r.step("stop listening again", () => offRun());
  await r.step("endRun unheard", () => t.terminals.endRun("test-run-2"));
  r.title("core's calls");
  await r.step("spawn", () => t.terminals.spawn("box", { chatId: "c1" }));
  await r.step("spawn with more", () => t.terminals.spawn("box", { chatId: "c1", name: "other", cwd: "/x" }));
  await r.step("spawn, not registered", () => t.terminals.spawn("nope", { chatId: "c1" }));
  const run = { chatId: "c1", command: "ls" };
  for (const [label, hook] of [
    ["no hook", undefined], ["a hook that says nothing", () => undefined], ["a refusal", () => ({ refuse: "no", notices: ["n"] })], ["an empty refusal", () => ({ refuse: "" })], ["notices", async () => ({ notices: ["n"] })],
    ["a throw", () => { throw new Error("broke"); }], ["a thrown string", () => { throw "broke"; }],
  ] as Loose[]) {
    const h = only(r, ["terminals"]);
    h.ctx.terminals.registerBackend(back("h", hook ? { beforeRun: r.fn("beforeRun", hook), afterRun: r.fn("afterRun", hook) } : {}));
    await r.step(`beforeRun, ${label}`, () => h.t.terminals.beforeRun("h", run));
    await r.step(`afterRun, ${label}`, () => h.t.terminals.afterRun("h", { ...run, runId: "given", exitCode: 1 } as Loose));
  }
  const c = only(r, ["terminals"]);
  c.ctx.terminals.registerBackend(back("c", { beforeRun: r.fn("beforeRun"), afterRun: r.fn("afterRun") }));
  await r.step("one counter for all runs: startRun", () => c.t.terminals.startRun({ chatId: "c1" }).runId);
  await r.step("beforeRun, with core's defaults", () => c.t.terminals.beforeRun("c", run));
  await r.step("afterRun, with core's defaults", () => c.t.terminals.afterRun("c", run));
  await r.step("startRun again", () => c.t.terminals.startRun({ chatId: "c1" }).runId);
  await r.step("beforeRun, not registered", () => t.terminals.beforeRun("nope", run));
  await r.step("afterRun, not registered", () => t.terminals.afterRun("nope", run));
  await r.step("spawnProcess, no such hook", () => t.terminals.spawnProcess("box", { chatId: "c1" }));
  await r.step("spawnProcess, not registered", () => t.terminals.spawnProcess("nope", { chatId: "c1" }));
  const handle = { stdout: { on: r.fn("stdout.on") }, stdin: { write: r.fn("stdin.write") }, on: r.fn("handle.on") };
  ctx.terminals.registerBackend(back("proc", { spawnProcess: r.fn("proc.spawnProcess", async () => handle), onChatIdle: r.fn("proc.onChatIdle"), onChatDeleted: r.fn("proc.onChatDeleted", () => Promise.reject(new Error("still busy"))) }));
  await r.step("spawnProcess, with core's defaults", () => t.terminals.spawnProcess("proc", { chatId: "c1" }));
  await r.step("spawnProcess with more", () => t.terminals.spawnProcess("proc", { chatId: "c1", name: "srv", cwd: "/x" }));
  ctx.terminals.registerBackend(back("last", { onChatIdle: r.fn("last.onChatIdle"), onChatDeleted: r.fn("last.onChatDeleted") }));
  void ctx.terminals.publishPort("box", port({ chatId: "c2" }));
  await r.step("chatIdle", () => t.terminals.chatIdle("c1", "p1"));
  await r.step("chatDeleted, one hook fails", () => t.terminals.chatDeleted("c1", "p1"));
  r.title("unregistering");
  void ctx.terminals.publishPort("box", port({ chatId: "c7" }));
  void ctx.terminals.publishPort("last", port({ chatId: "c8" }));
  ctx.terminals.setStatus("last", { state: "online" });
  ctx.terminals.updateBackend("last", { label: "Last" });
  await r.step("unregister, not there", () => ctx.terminals.unregisterBackend("nope"));
  await r.step("unregister box", () => ctx.terminals.unregisterBackend("box"));
  await r.step("unregister one with nothing to dispose", () => ctx.terminals.unregisterBackend("me/x"));
  ctx.terminals.registerBackend(back("bad", { dispose: () => Promise.reject(new Error("dispose broke")) }));
  await r.step("unregister one that fails to dispose", () => ctx.terminals.unregisterBackend("bad"));
  r.title("without the capability");
  const none = only(r, []);
  await r.step("startRun", () => none.t.terminals.startRun({ chatId: "c1", command: "ls" }));
  await r.step("beforeRun", () => none.t.terminals.beforeRun("x", run));
  await r.step("chatDeleted", () => none.t.terminals.chatDeleted("c1"));
});

/**
 * The recorder prints values, and a copy prints like its original. So every object
 * that goes into the kit or comes out of it is here once more, by identity: true
 * means the caller holds the very object, and sees or makes changes through it.
 */
story("shared-or-copied", async (r) => {
  r.title("options");
  const nested = { x: 1 };
  const given = {
    settings: { nested }, kv: { obj: nested }, secrets: { A: "a" }, projects: [{ id: "p1" }], chats: [{ ...CHATS[0] }], sshKeys: [KEYS[0]],
    instance: { id: "i" }, sharedStore: createTestSharedStore({ now: () => 1 }), dependents: [{ id: "d", uses: ["api@1"] }], provides: { api: [1] },
  } as Loose;
  const { t, ctx } = only(r, [...PLUGIN_CAPABILITIES], given);
  await r.step("settings", () => ({ whole: t.settings.get() === given.settings, nested: t.settings.get().nested === nested }));
  await r.step("a kv value", () => ({ value: t.kv.get("obj") === nested }));
  await r.step("ssh keys", async () => ({ list: t.ssh.keys === given.sshKeys, row: t.ssh.keys[0] === given.sshKeys[0], listed: (await ctx.ssh.keys())[0] === given.sshKeys[0] }));
  await r.step("instance", () => ({ whole: ctx.instance === given.instance }));
  await r.step("projects", async () => ({ row: (await ctx.projects.list())[0] === given.projects[0], got: (await ctx.projects.get("p1")) === given.projects[0] }));
  await r.step("chats", async () => ({ row: (await ctx.chats.list())[0] === given.chats[0], found: (await ctx.chats.find({}))[0] === given.chats[0], prs: (await ctx.chats.state("c1")).prs === given.chats[0].prs }));
  await r.step("dependents", () => ({ row: ctx.provides.dependents()[0] === given.dependents[0], uses: ctx.provides.dependents()[0].uses === given.dependents[0].uses }));
  r.title("changed by the test after the context was made: does the plugin see it?");
  await r.step("projects", async () => (given.projects.push({ id: "p2" }), (await ctx.projects.list()).length));
  await r.step("chats", async () => (given.chats.push({ ...CHATS[2] }), [(await ctx.chats.list()).length, (await ctx.chats.find({})).length, (await ctx.chats.state("c3"))?.title]));
  await r.step("ssh keys", async () => (given.sshKeys.push(KEYS[1]), (await ctx.ssh.keys()).length));
  await r.step("settings", () => ((given.settings.late = 1), ctx.settings.get()));
  await r.step("kv", () => ((given.kv.late = 1), ctx.kv.get("late")));
  await r.step("secrets", () => ((given.secrets.LATE = "1"), ctx.secrets.get("LATE")));
  r.title("handed in by a call");
  const next = { a: 1 };
  await r.step("t.settings.set", () => (t.settings.set(next), { whole: t.settings.get() === next }));
  await r.step("ctx.settings.set", async () => ({ returned: (await ctx.settings.set({ b: 1 })) === ctx.settings.get() }));
  const payload = {};
  await r.step("emit", () => (ctx.emit(payload), { payload: t.emitted[0]!.payload === payload }));
  const err = new Error("x");
  await r.step("log.error", () => (ctx.log.error("m", err), { err: t.log[0]!.err === err }));
  await r.step("kv.set", async () => (await ctx.kv.set("k", nested), { value: t.kv.get("k") === nested }));
  const fact = { name: "n", description: "d", body: "b" };
  await r.step("memory.remember", async () => (await ctx.memory.remember("p", fact), { fact: t.memory.get("p")!.get("n") === fact }));
  const request = { title: "t" };
  await r.step("approvals.request", async () => { const result = await ctx.approvals.request("c", request); return { request: t.approvals[0]!.request === request, result: t.approvals[0]!.result === result }; });
  const harness = { kind: "h" }, descriptor = { id: "h" };
  await r.step("providers.register", () => (ctx.providers.register(harness, descriptor), { harness: t.providers[0]!.harness === (harness as Loose), descriptor: t.providers[0]!.descriptor === (descriptor as Loose) }));
  const answer = { answer: "a" };
  t.attention.push({ id: "q", kind: "question" } as Loose);
  await r.step("attention", async () => (await ctx.attention.answer("q", answer), { answer: t.answered[0]!.answer === answer, row: (await ctx.attention.list())[0] === t.attention[0] }));
  const inputSchema = { type: "object" }, args = {};
  await r.step("tools", async () => {
    let got: unknown;
    ctx.tools.register({ name: "x", description: "d", inputSchema, handler: (a: unknown) => void (got = a) });
    await t.tools.call("x", args);
    return { schema: t.tools.get("x")!.inputSchema === (inputSchema as Loose), args: got === args };
  });
  await r.step("routes", async () => {
    const init = { body: {}, params: { a: "1" }, query: { q: "1" }, headers: { h: "1" } };
    let req: Loose;
    ctx.routes((router: Loose) => router.get("/x", (q: Loose) => (req = q).body));
    const res = await t.routes.call("get", "/x?z=1", init);
    return { body: req.body === init.body, params: req.params === init.params, query: req.query === init.query, headers: req.headers === init.headers, returned: res.body === init.body, init };
  });
  r.title("shared state");
  const stored = { deep: {} };
  await r.step("set", async () => (await ctx.shared.set("k", stored), { stored: [...given.sharedStore.values.values()][0].value === stored }));
  await r.step("get, entry and a refused compareAndSet", async () => {
    const inside = [...given.sharedStore.values.values()][0];
    const entry = await ctx.shared.entry("k");
    const { current } = await ctx.shared.compareAndSet("k", null, 1);
    return { get: (await ctx.shared.get("k")) === inside.value, entry: entry === inside, entryValue: entry.value === inside.value, current: current === inside, currentValue: current.value === inside.value };
  });
  r.title("terminals, processes and ports");
  const backend = { id: "box", spawn: async () => ({}) }, port = { chatId: "c", remotePort: 1, localPort: 2, url: "http://h" }, status = { state: "online" }, update = { label: "L" };
  await r.step("a backend", () => (ctx.terminals.registerBackend(backend), { backend: t.terminalBackends.get("box") === (backend as Loose) }));
  await r.step("a port", () => (ctx.terminals.publishPort("box", port), { given: t.terminalPorts[0] === (port as Loose), listed: ctx.terminals.ports("c")[0] === t.terminalPorts[0] }));
  await r.step("a status and an update", () => (ctx.terminals.setStatus("box", status), ctx.terminals.updateBackend("box", update), { status: t.terminalStatus.get("box") === (status as Loose), update: t.terminalUpdates.get("box") === (update as Loose) }));
  await r.step("a run", () => {
    let told: unknown;
    ctx.terminals.onRun((e: Loose) => (told = e.run));
    const mine = { chatId: "c", backend: "box" };
    const run = t.terminals.startRun(mine);
    run.command = "changed by the test";
    return { given: run === (mine as Loose), told: told === run, listed: ctx.terminals.runs()[0] === run, seen: ctx.terminals.runs()[0].command };
  });
  t.runnerProcesses.push({ id: "r", ports: [1] } as Loose);
  t.processes.set("w", { id: "w", status: "idle", ports: [1] });
  await r.step("runner and processes", async () => {
    const [row] = await ctx.runner.list(), [proc] = await ctx.processes.list();
    const reserved = await ctx.runner.reservedPorts();
    return { row: row === t.runnerProcesses[0], ports: row.ports === t.runnerProcesses[0]!.ports, reserved: reserved[0] === t.reservedPorts[0], proc: proc === t.processes.get("w"), procPorts: proc.ports === t.processes.get("w")!.ports };
  });
});

story("lifecycle", async (r) => {
  const { t } = only(r, []);
  const mod = (over: Loose = {}): Loose => ({ activate: () => {}, onShutdown: r.fn("onShutdown"), deactivate: r.fn("deactivate"), reconcile: r.fn("reconcile"), ...over });
  await r.step("shutdown", () => t.lifecycle.shutdown(mod(), "restart" as Loose));
  await r.step("shutdown without hooks", () => t.lifecycle.shutdown({ activate: () => {} } as Loose, "disable" as Loose));
  await r.step("shutdown waits for a deactivate that takes a while", () => t.lifecycle.shutdown(mod({ deactivate: () => new Promise((done) => setTimeout(done, 70)) }), "stop" as Loose));
  await r.step("shutdown, the hook throws: deactivate still runs", () => t.lifecycle.shutdown(mod({ onShutdown: () => { throw new Error("hook broke"); } }), "stop" as Loose));
  await r.step("shutdown, deactivate throws", () => t.lifecycle.shutdown(mod({ deactivate: () => { throw new Error("deactivate broke"); } }), "stop" as Loose));
  const slow = (e: { signal: AbortSignal }) => new Promise(() => void e.signal.addEventListener("abort", () => r.write(`    aborted: ${show(e.signal)}`)));
  await r.step("shutdown over a given budget", () => t.lifecycle.shutdown(mod({ onShutdown: slow }), "stop" as Loose, { budgetMs: 25 }));
  await r.step("shutdown over the host's budget", () => t.lifecycle.shutdown(mod({ onShutdown: slow }), "stop" as Loose));
  await r.step("reconcile", () => t.lifecycle.reconcile(mod(), [{ id: "c1" }] as Loose));
  await r.step("reconcile without the hook", () => t.lifecycle.reconcile({ activate: () => {} } as Loose, []));
  await r.step("reconcile, the hook fails", () => t.lifecycle.reconcile(mod({ reconcile: () => Promise.reject(new Error("hook broke")) }), []));
  await r.step("reconcile over a given budget", () => t.lifecycle.reconcile(mod({ reconcile: slow }), [], { budgetMs: 25 }));
  await r.step("reconcile over the host's budget", () => t.lifecycle.reconcile(mod({ reconcile: slow }), []));
});

story("links", async (r) => {
  r.title("a plugin that uses others");
  const { t, ctx } = only(r, ["kv"], { name: "Me", version: "2.0.0", dependencies: { dep: { api: { 1: (caller: Loose) => (r.write(`    made for ${show(caller)}`), { hi: () => "hi" }), 2: null } } }, optionalDependencies: ["dep"] });
  await r.step("get", () => typeof ctx.dependencies.get("dep", "api", 1).hi);
  await r.step("state", () => ctx.dependencies.state("dep"));
  await r.step("get one not declared", () => ctx.dependencies.get("nope", "api", 1));
  ctx.dependencies.onLost("dep", r.fn("onLost"));
  await r.step("lose", () => t.lose("dep"));
  await r.step("get afterwards", () => ctx.dependencies.get("dep", "api", 1));
  const again = only(r, [], { dependencies: { dep: { api: { 1: { hi: () => "hi" } } } } });
  again.ctx.dependencies.onLost("dep", () => { throw new Error("listener broke"); });
  await r.step("lose, the listener throws", () => again.t.lose("dep"));
  await r.step("and is lost all the same", () => again.ctx.dependencies.state("dep"));
  await r.step("revoke", () => only(r, [], { dependencies: { dep: { api: { 1: {} } } } }).t.revoke("dep"));
  const unheard = only(r, [], { dependencies: { dep: { api: { 1: {} } } } });
  unheard.ctx.dependencies.onLost("dep", r.fn("onLost"));
  await r.step("revoke does not tell a listener", () => unheard.t.revoke("dep"));
  r.title("a plugin others use");
  const p = only(r, [], { provides: { mine: [1] } });
  await r.step("serve", () => p.ctx.provides.serve("mine", 1, r.fn("factory", () => ({ hi: () => "hi" }))));
  await r.step("callAs", () => (p.t.callAs("other", "mine", 1) as Loose).hi());
  await r.step("callAs somebody in particular", () => typeof (p.t.callAs("third", "mine", 1, { name: "Third", version: "3.0.0", capabilities: ["kv"] }) as Loose).hi);
  await r.step("callAs what is not served", () => p.t.callAs("other", "mine", 2));
  await r.step("serve too late", () => p.ctx.provides.serve("mine", 1, () => ({})));
  await r.step("callAs once it is gone", () => (p.t.revoke("me"), p.t.callAs("other", "mine", 1)));
  r.title("under createTestHost");
  const host = createTestHost([
    { manifest: { id: "b", provides: { api: [1] } }, module: { activate: (c: Loose) => void c.provides.serve("api", 1, () => ({ hi: () => "from b" })) } },
    { manifest: { id: "a", dependencies: { b: { uses: ["api@1"] } } }, module: { activate: (c: Loose) => r.write(`    a got ${show(c.dependencies.get("b", "api", 1).hi())}, ctx has ${Object.keys(c).join(", ")}`) } },
  ] as Loose);
  await r.step("start", () => host.start());
});
