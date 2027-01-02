/**
 * What the app does for every event the server can send. A new event type does
 * not compile until it has a scenario here (`ALL` below).
 * How to read and rewrite the recordings: ./rig.testkit.ts.
 */
import { expect, it, vi } from "vitest";
import { WsServerEventSchema, type ChatStatus, type WsServerEvent } from "@dispatch/shared";
import * as fx from "./fixtures.testkit.js";
import { expectRecording, FIRST_CONNECT, type Scenario } from "./rig.testkit.js";

vi.setConfig({ testTimeout: 120_000 });

type Type = WsServerEvent["type"];
type Scenarios = Partial<Record<Type, Scenario[]>>;

/** Events sent one after another to an app that is connected, with project p1 and chat c1 open. */
function on(title: string, events: WsServerEvent | WsServerEvent[], given?: Scenario["given"]): Scenario {
  const all = [events].flat();
  for (const evt of all) WsServerEventSchema.parse(evt);
  return {
    title,
    given: async (app) => {
      await app.connect();
      // Not awaited: a load in here is answered by the line below.
      void given?.(app);
      await app.settle();
    },
    when: (app) => app.step(all.map((e) => e.type).join(", "), () => all.forEach((e) => app.send(e))),
  };
}

const status = (chatId: string, to: ChatStatus): WsServerEvent => ({ type: "chat-status", chatId, status: to });

/** `done` and not `question`: what an agent is blocked on cannot be hidden. */
const muted: WsServerEvent = { type: "attention-filter", filter: { kinds: { done: false }, reviewKinds: {} } };

const CHATS = {
  "chat-message": [
    on("chat-message: a reply in the open chat", { type: "chat-message", chatId: "c1", message: fx.live }),
    on("chat-message: a reply in another chat, whose window is trimmed here", { type: "chat-message", chatId: "c2", message: fx.liveInBackground }),
    on("chat-message: the echo of something sent from here", { type: "chat-message", chatId: "c1", message: fx.mine }),
    on("chat-message: something the human sent from elsewhere", { type: "chat-message", chatId: "c1", message: fx.mineFromElsewhere }),
  ],
  "message-chunk": [on("message-chunk", { type: "message-chunk", chatId: "c1", messageId: "m", delta: "Hel", channel: "text" })],
  "chat-status": [
    ...(["queued", "running", "waiting", "awaiting-input", "failed"] as const).map((s) => on(`chat-status: ${s}`, status("c1", s))),
    on("chat-status: with everything it can carry", {
      type: "chat-status", chatId: "c1", status: "running", activity: { state: "tool", toolName: "Bash" }, queued: 2, pending: 1, prSettled: true,
    }),
    ...(["idle", "done", "error"] as const).map((s) => on(`chat-status: ${s}, so the panels are read again`, status("c1", s))),
    on("chat-status: turns that end together read the panels once", [status("c1", "idle"), status("c2", "done")]),
    {
      title: "chat-status: turns that end apart, before and after the panels were read",
      given: (app) => app.connect(),
      when: async (app) => {
        await app.start("chat-status", () => app.send(status("c1", "idle")));
        await app.wait(200);
        await app.step("chat-status, 200 ms later", () => app.send(status("c2", "idle")));
        await app.step("chat-status, later still", () => app.send(status("c1", "idle")));
      },
      once: true,
    },
    {
      title: "chat-status: a turn ends in the project opened since the last one did, whose panels are the ones read",
      given: (app) => app.connect(),
      when: async (app) => {
        await app.start("chat-status, in p1", () => app.send(status("c1", "idle")));
        await app.start("open project p2", () => app.stores.projects.getState().setActiveProject("p2"));
        await app.step("chat-status, in p2", () => app.send(status("c3", "idle")));
      },
      once: true,
    },
    on("chat-status: a turn ends in a project that is not open", status("c3", "idle")),
    on("chat-status: a turn ends in a chat nobody has heard of", status("nobody", "idle")),
    {
      title: "chat-status: the project changes between the end of the turn and the reading",
      given: (app) => app.connect(),
      when: async (app) => {
        await app.start("chat-status", () => app.send(status("c1", "idle")));
        await app.step("open project p2", () => app.stores.projects.getState().setActiveProject("p2"));
      },
    },
  ],
  "chat-context": [on("chat-context", { type: "chat-context", chatId: "c1", contextTokens: 10, contextWindow: 200 })],
  "chat-exemptions": [on("chat-exemptions", { type: "chat-exemptions", chatId: "c1", exemptions: [] })],
  "chat-wakes": [on("chat-wakes", { type: "chat-wakes", chatId: "c1", wakes: [] })],
  "chat-browser": [on("chat-browser", { type: "chat-browser", chatId: "c1", servers: ["playwright"] })],
  "chat-update": [on("chat-update", { type: "chat-update", chat: fx.c1Renamed })],
  "chat-deleted": [
    on("chat-deleted: the open one", { type: "chat-deleted", chatId: "c1", projectId: "p1" }),
    on("chat-deleted: one that was waiting for the human", { type: "chat-deleted", chatId: "c2" }),
    on("chat-deleted: another one waits, but the queue hides it", { type: "chat-deleted", chatId: "c1" }, (app) => app.send(muted)),
  ],
  checkpoint: [on("checkpoint", { type: "checkpoint", chatId: "c1", messageId: "m", ref: "r" })],
  "send-ack": [
    on("send-ack", { type: "send-ack", chatId: "c1", clientId: "client-1" }),
    on("send-ack: refused", { type: "send-ack", chatId: "c1", clientId: "client-1", error: "no such chat" }),
  ],
  "artifact-updated": [
    on("artifact-updated", { type: "artifact-updated", chatId: "c1", projectId: "p1", artifactId: "x1", version: 2, meta: fx.artifact, expiresAt: 5 }),
  ],
} satisfies Scenarios;

const ATTENTION = {
  "permission-request": [
    on("permission-request", { type: "permission-request", chatId: "c1", request: fx.card }),
    on("permission-request: the agent asks the human to take the browser", { type: "permission-request", chatId: "c1", request: fx.takeover }),
  ],
  "permission-resolved": [on("permission-resolved", { type: "permission-resolved", chatId: "c1", requestId: "ask-1", decision: "allow" })],
  "attention-add": [
    on("attention-add: a chat's first item, then its second", [{ type: "attention-add", item: fx.asks }, { type: "attention-add", item: fx.alsoAsks }]),
    on("attention-add: of a kind the queue hides, so no notification", { type: "attention-add", item: fx.alsoFinished }, (app) => app.send(muted)),
    on("attention-add: beside one the queue hides, which is not counted", { type: "attention-add", item: fx.asks }, (app) => {
      app.send(muted);
      app.send({ type: "attention-add", item: fx.alsoFinished });
    }),
  ],
  "attention-filter": [on("attention-filter: hides an item already there", muted)],
  "attention-resolve": [
    on("attention-resolve: the chat is named", { type: "attention-resolve", id: "finished", chatId: "c2" }),
    on("attention-resolve: the chat is read off the item, which has another", { type: "attention-resolve", id: "asks" }, (app) => {
      app.send({ type: "attention-add", item: fx.asks });
      app.send({ type: "attention-add", item: fx.alsoAsks });
    }),
    on("attention-resolve: only one the queue hides is left, so no notification stays", { type: "attention-resolve", id: "asks" }, (app) => {
      app.send(muted);
      app.send({ type: "attention-add", item: fx.alsoFinished });
      app.send({ type: "attention-add", item: fx.asks });
    }),
    on("attention-resolve: the chat is read off an item the queue hides", { type: "attention-resolve", id: "finished" }, (app) => app.send(muted)),
    on("attention-resolve: an item this window never had", { type: "attention-resolve", id: "unknown" }),
    on("attention-resolve: an item this window never had, in a chat that is named", { type: "attention-resolve", id: "unknown", chatId: "c2" }),
  ],
  notice: [on("notice", { type: "notice", level: "warn", text: "careful", chatId: "c1" })],
  error: [on("error", { type: "error", message: "it broke", detail: "here", chatId: "c1", code: "x" })],
} satisfies Scenarios;

const PROJECTS = {
  "project-update": [on("project-update", { type: "project-update", project: fx.p2 })],
  "project-config-update": [
    on("project-config-update", { type: "project-config-update", projectId: "p1", sourceDir: "/repos/p1/.dispatch", config: fx.config, errors: [] }),
  ],
  "memory-update": [on("memory-update", { type: "memory-update", projectId: "p1", memory: fx.memory })],
  "memory-deleted": [on("memory-deleted", { type: "memory-deleted", projectId: "p1", name: "m1" })],
  "worktree-update": [
    on("worktree-update", { type: "worktree-update", chatId: "c1", worktree: fx.worktree }),
    on("worktree-update: a new one in a project that is not open", { type: "worktree-update", worktree: fx.worktreeElsewhere }),
  ],
  "pr-update": [
    on("pr-update", { type: "pr-update", chatId: "c1", projectId: "p1", pr: fx.pr }),
    on("pr-update: in a project that is not open", { type: "pr-update", projectId: "p2", pr: fx.prElsewhere }),
  ],
  "pr-record-update": [on("pr-record-update", { type: "pr-record-update", record: fx.prRecord })],
  "workflow-update": [
    on("workflow-update", { type: "workflow-update", chatId: "c1", projectId: "p1", run: fx.run }),
    on("workflow-update: in a project that is not open", { type: "workflow-update", projectId: "p2", run: fx.runElsewhere }),
  ],
} satisfies Scenarios;

const PROCESSES = {
  "runner-log": [on("runner-log", { type: "runner-log", runnerId: "r1", stream: "stderr", line: "ready", ts: 7 })],
  "runner-update": [on("runner-update", { type: "runner-update", runner: fx.runner })],
  "terminal-update": [on("terminal-update", { type: "terminal-update", terminal: fx.terminal })],
  "terminal-output": [on("terminal-output", { type: "terminal-output", terminalId: "t1", chatId: "c1", stream: "stdout", chunk: "ok", ts: 7 })],
  "terminal-closed": [on("terminal-closed", { type: "terminal-closed", terminalId: "t1", chatId: "c1" })],
  "terminal-backends": [
    on("terminal-backends", {
      type: "terminal-backends",
      backends: [{ id: "mac", label: "Mac", shell: "bash" }],
      ports: [{ chatId: "c1", backend: "mac", remotePort: 80, url: "http://x" }],
    }),
  ],
} satisfies Scenarios;

const newBuild = { type: "hello", serverTime: 2, version: "2.0.0" } as const;
const APP = {
  // The connect itself has recordings of its own: ./connect.test.ts.
  hello: [
    on("hello: from a newer build, so the page reloads and reads nothing", newBuild, (app) => {
      app.reloadPlan = "reload";
    }),
    {
      title: "hello: the reload is the updating screen's while an update is on its way",
      given: async (app) => {
        app.reloadPlan = "reload";
        app.stores.update.setState({ flight: { tag: "v2" } as never });
      },
      when: (app) => app.step("hello", () => app.send(newBuild)),
      once: true,
      unlike: FIRST_CONNECT,
    },
  ],
  "server-shutdown": [
    on("server-shutdown", { type: "server-shutdown", reason: "api request" }),
    on("server-shutdown: to start again", { type: "server-shutdown", reason: "restart requested", restarting: true }),
  ],
  "providers-changed": [
    on("providers-changed", { type: "providers-changed" }),
    on("providers-changed: before the accounts were ever read", { type: "providers-changed" }, (app) =>
      app.stores.subscriptions.setState({ loaded: false })),
  ],
  "ssh-keys-changed": [
    on("ssh-keys-changed: nobody has looked at the keys", { type: "ssh-keys-changed" }),
    on("ssh-keys-changed: with the list on screen", { type: "ssh-keys-changed" }, (app) => app.stores.sshKeys.getState().load()),
  ],
  "usage-update": [on("usage-update", { type: "usage-update", usage: fx.usage })],
  "update-available": [on("update-available", { type: "update-available", status: fx.release })],
  "restart-resume": [on("restart-resume", { type: "restart-resume", status: null })],
  scheduler: [on("scheduler", { type: "scheduler", snapshot: fx.schedule })],
  // No store reads these four. The recording shows they still reach the tap.
  pong: [on("pong", { type: "pong", nonce: "n" })],
  "plugin-event": [on("plugin-event", { type: "plugin-event", plugin: "x", payload: { a: 1 } })],
  "plugins-changed": [on("plugins-changed", { type: "plugins-changed" })],
  "plugin-settings": [
    on("plugin-settings", { type: "plugin-settings", plugin: "x", settings: { a: 1 } }),
    // Filed here for want of a type of its own. `ws.ts` drops these before the reducer.
    {
      title: "an event this build does not know",
      given: (app) => app.connect(),
      when: (app) => app.step("from-the-future", () => app.send({ type: "from-the-future" } as never)),
    },
  ],
} satisfies Scenarios;

/** The type is the check: an event type missing from the five lists is a compile error. */
const ALL: Record<Type, Scenario[]> = { ...CHATS, ...ATTENTION, ...PROJECTS, ...PROCESSES, ...APP };

it("has a scenario for every event the schema knows", () => {
  const known = WsServerEventSchema.options.map((o) => o.shape.type.value);
  expect(Object.keys(ALL).sort()).toEqual([...known].sort());
});

// The tables are spread into one, where the second of two handlers for a type would replace the first in silence.
it("handles each event in one file", () => {
  const files = import.meta.glob<Record<string, object>>("../events/*.ts", { eager: true });
  const types = Object.values(files).flatMap((file) => Object.values(file)).flatMap((table) => Object.keys(table));
  expect(types.sort()).toEqual(Object.keys(ALL).sort());
});

// The first is on every object, so a lookup in a plain one finds it, and calling it throws.
it.each(["hasOwnProperty", "from-the-future"])("ignores an event of the unknown type %s", async (type) => {
  const { applyServerEvent } = await import("../index.js");
  expect(() => applyServerEvent({ type } as never)).not.toThrow();
});

// The handler files and `lib/ws.ts` import each other in a circle. Loaded from the wrong end, a table that is
// put together too early is missing handlers, with no error to say so.
it.each(["../events/app.js", "../hydrate.js", "../navigation.js", "../serverEvents.js", "../../lib/ws.js"])(
  "handles a hello when %s is the first module loaded",
  async (first) => {
    vi.resetModules();
    await import(/* @vite-ignore */ first);
    const { applyServerEvent, useConnection, useUpdate } = await import("../index.js");
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    useUpdate.setState({ flight: {} as never });
    applyServerEvent({ type: "hello", serverTime: 7 });
    expect(useConnection.getState()).toMatchObject({ serverTime: 7, hydrating: true });
    vi.unstubAllGlobals();
  },
);

it.each([
  ["events-chats", CHATS],
  ["events-attention", ATTENTION],
  ["events-projects", PROJECTS],
  ["events-processes", PROCESSES],
  ["events-app", APP],
] as [string, Scenarios][])("%s", (file, scenarios) => expectRecording(file, Object.values(scenarios).flat()));
