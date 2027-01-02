import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../store/index.js";
import { claudeOnlyRegistry } from "../harness/registry.testkit.js";
import { TokenLedger } from "./metrics-tokens.js";
import { EventBus } from "../bus.js";
import { captureLogs } from "../log.js";
import type { WsServerEvent, Chat, Project } from "@dispatch/shared";
import { EMPTY_REFRESH_REPORT, HUMAN_REVIEW_ANSWERS, SECRET_ANSWERS, SSH_KEY_ANSWERS, isPrSettledIdle, readSentContext } from "@dispatch/shared";
import { SecretsService, plainKeyProtector } from "./secrets.js";
import { EXEMPTION_ANSWERS, createManagerTools, type ManagerMcpContext } from "./mcp/manager-mcp.js";
import {
  buildManagerToolsDirective,
  SessionBroker,
  makeDirResolver,
  makePrCreateBinding,
  makeRepoResolver,
  MCP_REFRESH_WAIT_MS,
  statusForTool,
  type SessionDirs,
} from "./session-broker.js";
import { EFFORT_THINKING_TOKENS, type QueryFn } from "@dispatch/plugin-claude/harness";
import { GitHubService } from "./github.js";
import { ArtifactService } from "./artifacts.js";
import { MemoryService } from "./memory.js";
import { MetricsService } from "./metrics.js";
import { MetricsBackfill } from "./metrics-backfill.js";
import { AuthoredConfigService } from "./authored-config.js";
import { HouseRulesService } from "./house-rules.js";
import { ProjectConfigService } from "./project-config.js";
import { removeTemp } from "../temp.testkit.js";

describe("buildManagerToolsDirective", () => {
  it("injects a bounded server map and delegates tool detail to tool search", () => {
    const directive = buildManagerToolsDirective({
      github: true,
      terminals: true,
      worktrees: true,
      memory: true,
      runner: true,
      mcpConfig: true,
      authoring: true,
      inspect: true,
      bundledServers: ["playwright", "chrome-devtools"],
      projectServers: ["linear", "sentry", "bad\n# override`"],
    });

    expect(directive).toContain("Use tool search for exact tool names");
    expect(directive).toContain("`dispatch-chat`");
    expect(directive).toContain("not a native in-process subagent");
    expect(directive).toContain("`dispatch-github`");
    expect(directive).toContain("`dispatch-project`");
    expect(directive).toContain("`playwright`, `chrome-devtools`");
    expect(directive).toContain("`linear`, `sentry`, `bad# override`");
    expect(directive).not.toContain("\n# override");
    expect(directive).not.toContain("mcp__dispatch-github__watch_pr");
    expect(directive.length).toBeLessThan(2_000);
  });

  it("omits unavailable optional categories", () => {
    const directive = buildManagerToolsDirective({
      github: false,
      terminals: false,
      worktrees: false,
      memory: false,
      runner: false,
    });

    expect(directive).toContain("`dispatch-session`");
    expect(directive).toContain("`dispatch-chat`");
    expect(directive).not.toContain("`dispatch-github`");
    expect(directive).not.toContain("Bundled:");
    expect(directive).not.toContain("Project:");
  });
});

/* ------------------------------------------------------------------ fixtures */

let dir: string;
let store: Store;
let bus: EventBus;
let events: WsServerEvent[];
let brokers: SessionBroker[];
/** Extra temp dirs (e.g. managed-repo `.dispatch/` roots) to clean up. */
let tempDirs: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-broker-"));
  store = new Store(dir);
  await store.init();
  bus = new EventBus();
  events = [];
  brokers = [];
  tempDirs = [];
  bus.subscribe((e) => events.push(e));
});
afterEach(async () => {
  // Dispose every broker BEFORE removing the temp dir. A still-live session keeps
  // issuing fire-and-forget store writes (patchChat / appendMessage) that race
  // the rm below — surfacing as flaky ENOENT/EPERM/ENOTEMPTY and, before the bus
  // fix, a process-killing unhandled rejection. dispose() closes the inputs and
  // awaits each run loop; the retrying rm absorbs any last straggler on Windows.
  await Promise.all(brokers.map((b) => b.dispose().catch(() => {})));
  store.close();
  await removeTemp(dir);
  for (const d of tempDirs) {
    await removeTemp(d);
  }
});

function chatFor(id: string, projectId = "p1"): Chat {
  return {
    id,
    projectId,
    // Explicit: an absent provider means none now, not Claude (#426).
    harness: "claude",
    title: "Untitled",
    modeId: "auto",
    effort: "medium",
    worktrees: [],
    prs: [],
    createdAt: 1,
  };
}

function makeBroker(
  fn: QueryFn,
  cap = 6,
  extra: Partial<ConstructorParameters<typeof SessionBroker>[0]> = {},
): SessionBroker {
  let idc = 0;
  let clock = 1000;
  const broker = new SessionBroker({
    harnesses: claudeOnlyRegistry(fn),
    store,
    bus,
    maxActiveSessions: cap,
    deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    ...extra,
  });
  brokers.push(broker);
  return broker;
}

/* --------------------------------------------------------- scripted fake SDK */

interface FakeCtl {
  /** Override what `interrupt()` does — e.g. a provider that never answers. */
  interruptImpl?: () => Promise<void>;
  canUseTool?: (
    n: string,
    i: Record<string, unknown>,
    o: Record<string, unknown>,
  ) => Promise<{ behavior: string; [k: string]: unknown }>;
  options?: Record<string, unknown>;
  pushed: string[];
  calls: {
    interrupt: number;
    setPermissionMode: string[];
    setModel: unknown[];
    setMaxThinkingTokens: unknown[];
    applyFlagSettings: Record<string, unknown>[];
  };
}

type PerTurn = (
  text: string,
  ctl: FakeCtl,
) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

function extractText(um: unknown): string {
  const content = (um as { message?: { content?: unknown } })?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (b) => b && typeof b === "object" && (b as { type?: string }).type === "text",
      )
      .map((b) => (b as { text: string }).text)
      .join("");
  }
  return "";
}

function initMsg(sessionId: string, options?: Record<string, unknown>) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-test",
    apiKeySource: "none",
    tools: [],
    mcp_servers: [],
    permissionMode: options?.permissionMode ?? "default",
    uuid: "init-uuid",
  };
}
function assistantText(text: string) {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "a-uuid",
    session_id: "sess-1",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}
function toolUseMsg(name: string, input: Record<string, unknown>, id = "tool-1") {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "t-uuid",
    session_id: "sess-1",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  };
}
function toolResultMsg(toolUseId: string, content: unknown, isError = false) {
  return {
    type: "user",
    parent_tool_use_id: null,
    session_id: "sess-1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }],
    },
  };
}
/** A tool_result whose content carries an inline base64 image block (the shape
 *  a Claude-in-Chrome screenshot / any image-returning MCP produces). */
function toolResultImageMsg(
  toolUseId: string,
  data: string,
  mediaType = "image/png",
  extraText = "screenshot captured",
) {
  return {
    type: "user",
    parent_tool_use_id: null,
    session_id: "sess-1",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          is_error: false,
          content: [
            { type: "text", text: extraText },
            { type: "image", source: { type: "base64", media_type: mediaType, data } },
          ],
        },
      ],
    },
  };
}
function streamStart() {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    uuid: "se-start",
    session_id: "sess-1",
    event: { type: "message_start", message: { role: "assistant", content: [] } },
  };
}
function streamTextDelta(text: string) {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    uuid: "se-text",
    session_id: "sess-1",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  };
}
/** A subagent's partial stream event — tagged with the spawning Task id. The
 *  broker must NOT forward these as top-level `message-chunk`s (they'd clobber
 *  the single main-loop stream slot). */
function subStreamStart(parentToolUseId = "toolu_sub1") {
  return {
    type: "stream_event",
    parent_tool_use_id: parentToolUseId,
    uuid: "se-sub-start",
    session_id: "sess-1",
    event: { type: "message_start", message: { role: "assistant", content: [] } },
  };
}
function subStreamTextDelta(text: string, parentToolUseId = "toolu_sub1") {
  return {
    type: "stream_event",
    parent_tool_use_id: parentToolUseId,
    uuid: "se-sub-text",
    session_id: "sess-1",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  };
}
/** A subagent's finalized assistant message (nested under a Task tool_use). */
function subAssistantText(text: string, parentToolUseId = "toolu_sub1") {
  return {
    type: "assistant",
    parent_tool_use_id: parentToolUseId,
    subagent_type: "Explore",
    uuid: "a-sub-uuid",
    session_id: "sess-1",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}
function resultMsg(subtype = "success") {
  return {
    type: "result",
    subtype,
    is_error: false,
    num_turns: 1,
    result: "ok",
    duration_ms: 5,
    total_cost_usd: 0.001,
    usage: {},
    session_id: "sess-1",
    uuid: "r-uuid",
  };
}

function makeFakeQuery(
  perTurn: PerTurn,
  sessionId = "sess-1",
  opts: { noFlagSettings?: boolean } = {},
) {
  const controllers: FakeCtl[] = [];
  const fn: QueryFn = ({ prompt, options }) => {
    const ctl: FakeCtl = {
      canUseTool: (options as { canUseTool?: FakeCtl["canUseTool"] } | undefined)?.canUseTool,
      options: options as unknown as Record<string, unknown>,
      pushed: [],
      calls: {
        interrupt: 0,
        setPermissionMode: [],
        setModel: [],
        setMaxThinkingTokens: [],
        applyFlagSettings: [],
      },
    };
    controllers.push(ctl);
    async function* gen(): AsyncGenerator<unknown, void> {
      yield initMsg(sessionId, options as unknown as Record<string, unknown>);
      for await (const um of prompt as AsyncIterable<unknown>) {
        const text = extractText(um);
        ctl.pushed.push(text);
        const msgs = await perTurn(text, ctl);
        for (const msg of msgs) yield msg;
      }
    }
    const g = gen() as unknown as Record<string, unknown>;
    g.interrupt = async () => {
      ctl.calls.interrupt += 1;
      await ctl.interruptImpl?.();
    };
    g.setPermissionMode = async (m: string) => {
      ctl.calls.setPermissionMode.push(m);
    };
    g.setModel = async (m: unknown) => {
      ctl.calls.setModel.push(m);
    };
    g.setMaxThinkingTokens = async (n: unknown) => {
      ctl.calls.setMaxThinkingTokens.push(n);
    };
    // Omitted on request, to stand in for a runtime that predates the control.
    if (!opts.noFlagSettings) {
      g.applyFlagSettings = async (settings: Record<string, unknown>) => {
        ctl.calls.applyFlagSettings.push(settings);
      };
    }
    g.setMcpPermissionModeOverride = async () => ({});
    return g as unknown as ReturnType<QueryFn>;
  };
  return { fn, controllers };
}

/* ----------------------------------------------------------------- utilities */

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(pred: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!(await pred())) {
    if (Date.now() - t0 > ms) throw new Error("until: condition never met");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function nextPermissionId(): Promise<string> {
  return new Promise((resolve) => {
    const off = bus.on("permission-request", (e) => {
      off();
      resolve(e.request.id);
    });
  });
}

describe("chat status persistence", () => {
  it("enumerates terminal and subagent waits separately from ordinary tools", () => {
    expect(statusForTool("Bash")).toBe("waiting");
    expect(statusForTool("Task")).toBe("waiting");
    expect(statusForTool("collaboration.wait_agent")).toBe("waiting");
    expect(
      statusForTool("functions.exec", { source: "await tools.mcp__dispatch-workspace__terminal({})" }),
    ).toBe("waiting");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => statusForTool("functions.exec", circular)).not.toThrow();
    expect(() => statusForTool("functions.exec", { value: 1n })).not.toThrow();
    expect(statusForTool("Read")).toBe("running");
  });

  it("re-arms resume on stop, so a reaped chat does not silently forget", async () => {
    // The defect this guards: `stop()` KEEPS the entry in `sessions` (that is the
    // whole difference from `drop()`), so `ensureSession`'s
    // `if (!broker.has(chatId))` never fires and never re-seeds `resumeSessionId`
    // from `chat.sessionId` — and `startTurn` already consumed whatever was
    // there. Without the re-arm the next message builds options with no `resume`
    // and starts a FRESH SDK session: the transcript survives, the model's
    // context does not. Silent, and the whole idle sweep rests on it.
    const resumed: (string | undefined)[] = [];
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker((params) => {
      resumed.push((params.options as { resume?: string } | undefined)?.resume);
      return fn(params);
    });
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    let idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;
    expect(resumed[0]).toBeUndefined(); // a first turn has nothing to resume

    await broker.stop("c1");

    idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "again");
    await idle;

    // The second turn RESUMED the session the first one established.
    expect(resumed[1]).toBeTruthy();
  });

  it("gives the DEFAULT (claude) path a pid seam — the harness adapter is not on it", async () => {
    // The bug this exists for: `sessionPids()` originally read only
    // `harnessSession?.pid?.()`, and `startQuery` short-circuits at
    // `harnessKind !== "claude"` — so an ordinary chat never has a
    // `HarnessSession` and the map came back EMPTY for every normal chat. The
    // session count and the reap button were dead for exactly the trees they
    // were built to reclaim, and nothing caught it because the service's own
    // tests inject `sessionPids` as a fixture.
    //
    // Asserted on the OPTIONS rather than on a real pid, because the fake query
    // never spawns anything — the seam is what has to be there, and the seam is
    // what was missing.
    let opts: Record<string, unknown> | undefined;
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker((params) => {
      opts = params.options as Record<string, unknown>;
      return fn(params);
    });
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    expect(typeof opts?.spawnClaudeCodeProcess).toBe("function");
  });

  it("sweeps a session idle past its window, and leaves a fresh one alone", async () => {
    let clock = 1_000;
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    let idc = 0;
    // Built inline rather than through `makeBroker` because this needs to drive
    // the clock, and `idleSweepMs: 0` keeps the background interval out of it —
    // the sweep is invoked by hand so nothing races the assertions.
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      maxActiveSessions: 6,
      idleSessionMinutes: 30,
      idleSweepMs: 0,
      deps: { genId: () => `id-${++idc}`, now: () => clock },
    });
    brokers.push(broker);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    expect(broker.idleTimeoutMinutes).toBe(30);

    // Spied rather than inferred from status: retiring the subprocess is
    // precisely `stop()`, and every downstream signal it produces is shared with
    // paths that have nothing to do with the sweep.
    const stop = vi.spyOn(broker, "stop");

    // Freshly idle: nothing to sweep.
    broker.sweep();
    expect(stop).not.toHaveBeenCalled();

    // Past the window: the subprocess goes and the chat record stays, which is
    // the whole bargain — `stop()` re-armed resume, so the next message is a
    // spin-up, not an amnesia.
    clock += 31 * 60_000;
    broker.sweep();
    expect(stop).toHaveBeenCalledWith("c1");
    await vi.waitFor(() => expect(broker.has("c1")).toBe(true));
  });

  it("retires QUIETLY — a swept chat must not raise a 'Session ended' notification", async () => {
    // `done` is in the notifier's NOTIFY_KINDS and PushService fans out every
    // attention-add, so without `switching` each swept chat is a webhook and a
    // phone buzz — ten parked chats is ten of them at half-hour offsets, for
    // something that costs nothing but a slower next message.
    let clock = 1_000;
    let idc = 0;
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      maxActiveSessions: 6,
      idleSessionMinutes: 30,
      idleSweepMs: 0,
      deps: { genId: () => `id-${++idc}`, now: () => clock },
    });
    brokers.push(broker);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    events.length = 0;
    clock += 31 * 60_000;
    broker.sweep();
    await vi.waitFor(() => expect(broker.getStatus("c1")).toBe("idle"));

    const ended = events.filter(
      (e) => e.type === "attention-add" && (e as { item?: { kind?: string } }).item?.kind === "done",
    );
    expect(ended).toEqual([]);
  });

  it("sweeps a FAILED session too — a dead turn keeps its whole tree", async () => {
    // `onTurnFailed` only sets the status; it never clears `started`, `query` or
    // `harnessSession`. So a chat whose last turn died on a usage limit holds
    // ~1.3 GB indefinitely, and is the case the sweep most wants.
    let clock = 1_000;
    let idc = 0;
    const { fn } = makeFakeQuery(() => [
      { ...resultMsg("error"), is_error: true, result: "boom" },
    ]);
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      maxActiveSessions: 6,
      idleSessionMinutes: 30,
      idleSweepMs: 0,
      deps: { genId: () => `id-${++idc}`, now: () => clock },
    });
    brokers.push(broker);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const failed = broker.waitFor("c1", "failed");
    await broker.sendMessage("c1", "hello");
    await failed;

    const stop = vi.spyOn(broker, "stop");
    broker.sweep();
    expect(stop).not.toHaveBeenCalled(); // freshly failed, still inside the window

    clock += 31 * 60_000;
    broker.sweep();
    expect(stop).toHaveBeenCalledWith("c1");
  });

  it("never sweeps when the window is 0", async () => {
    let clock = 1_000;
    let idc = 0;
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      maxActiveSessions: 6,
      // 0 is the one value that does NOT mean "use the default" — it is how the
      // sweep is switched off, so it has to survive the `?? default` chain.
      idleSessionMinutes: 0,
      idleSweepMs: 0,
      deps: { genId: () => `id-${++idc}`, now: () => clock },
    });
    brokers.push(broker);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    expect(broker.idleTimeoutMinutes).toBe(0);
    const stop = vi.spyOn(broker, "stop");
    clock += 10 * 60 * 60_000;
    broker.sweep();
    expect(stop).not.toHaveBeenCalled();
  });

  it("persists terminal status changes through the chat record", async () => {
    const { fn } = makeFakeQuery(() => [
      toolUseMsg("Bash", { command: "git status" }),
      toolResultMsg("tool-1", "clean"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "check");
    await idleP;

    const statuses = events
      .filter((e): e is Extract<WsServerEvent, { type: "chat-status" }> => e.type === "chat-status")
      .map((e) => e.status);
    expect(statuses).toContain("waiting");

    await broker.stop("c1");
    await broker.dispose();
    expect((await store.getChat("c1"))?.status).toBe("done");
  });

  it("keeps an unsuccessful turn red until the next turn starts", async () => {
    const { fn } = makeFakeQuery((text) =>
      text === "fail"
        ? [{ ...resultMsg("error"), is_error: true, result: "boom" }]
        : [assistantText("recovered"), resultMsg()],
    );
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const failedP = broker.waitFor("c1", "failed");
    await broker.sendMessage("c1", "fail");
    await failedP;
    for (let i = 0; i < 50 && (await store.getChat("c1"))?.status !== "failed"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await store.getChat("c1"))?.status).toBe("failed");

    const runningP = broker.waitFor("c1", "running");
    await broker.sendMessage("c1", "again");
    await runningP;
    expect(broker.getStatus("c1")).toBe("running");
  });

  it("stamps each result with THIS turn's cost, not the session's running total", async () => {
    // `total_cost_usd` is session-cumulative, and the turn footer prints it
    // beside per-turn numbers, where it read as the price of the turn you just
    // watched. The third total is LOWER than the second — a restarted harness
    // restarting its counter, which happens routinely and must be read as a new
    // baseline rather than booked as a negative turn.
    const totals = [1.5, 4, 0.25];
    let turn = 0;
    const { fn } = makeFakeQuery(() => [
      assistantText("ok"),
      { ...resultMsg(), total_cost_usd: totals[turn++] },
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    for (const text of ["one", "two", "three"]) {
      const idle = broker.waitFor("c1", "idle");
      await broker.sendMessage("c1", text);
      await idle;
    }

    const results = events.flatMap((e) =>
      e.type === "chat-message" && e.message.kind === "result" ? [e.message] : [],
    );
    expect(results.map((r) => r.costUsd)).toEqual(totals);
    expect(results.map((r) => r.turnCostUsd)).toEqual([1.5, 2.5, 0.25]);
  });

  it("persists the cost baseline, so a resumed chat's first turn is still a delta", async () => {
    // The baseline lives in memory, and this broker can be minutes old while the
    // chat is hours old. If the provider carries `total_cost_usd` across the
    // resume, an empty baseline would book the whole chat's spend — 40.00 here —
    // as the first turn back.
    await store.saveChat({ ...chatFor("c1"), sessionId: "sess-1", costBaselineUsd: 40 });

    const { fn } = makeFakeQuery(() => [
      assistantText("ok"),
      { ...resultMsg(), total_cost_usd: 42.5 },
    ]);
    const broker = makeBroker(fn);
    broker.resume((await store.getChat("c1"))!);

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "carry on");
    await idle;

    const result = events.flatMap((e) =>
      e.type === "chat-message" && e.message.kind === "result" ? [e.message] : [],
    )[0];
    expect(result?.costUsd).toBe(42.5);
    expect(result?.turnCostUsd).toBe(2.5);
    // And the new baseline is written back for the turn after this one.
    await vi.waitFor(async () =>
      expect((await store.getChat("c1"))?.costBaselineUsd).toBe(42.5),
    );
  });

  it("books each turn's tokens per MODEL, diffing Claude's session-cumulative modelUsage", async () => {
    // `modelUsage` accumulates across the session like `total_cost_usd`, and it
    // is the only place a subagent's spend on ANOTHER model shows up. Turn two
    // adds Haiku (an Explore subagent) beside Opus; turn three's Opus total is
    // LOWER — a restarted provider counter, which is a fresh start, not a refund.
    const mu = (opus: number, haiku?: number) => ({
      "claude-opus-5-5": {
        inputTokens: opus,
        outputTokens: opus * 2,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: opus / 100,
      },
      ...(haiku !== undefined
        ? {
            "claude-haiku-5-5": {
              inputTokens: haiku,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: haiku / 1000,
            },
          }
        : {}),
    });
    const usage = [mu(100), mu(150, 40), mu(10)];
    let turn = 0;
    const { fn } = makeFakeQuery(() => [
      assistantText("ok"),
      { ...resultMsg(), modelUsage: usage[turn++] },
    ]);
    const tokens = new TokenLedger(store.stateDb);
    const broker = makeBroker(fn, 6, { tokens });
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    for (const text of ["one", "two", "three"]) {
      const idle = broker.waitFor("c1", "idle");
      await broker.sendMessage("c1", text);
      await idle;
    }

    const rows = store.stateDb
      .prepare(
        "SELECT turn, model, input, output, cost_usd, subscription_id FROM metric_tokens ORDER BY seq",
      )
      .all() as {
      turn: number;
      model: string;
      input: number;
      output: number;
      cost_usd: number;
      subscription_id: string;
    }[];
    expect(rows.map((r) => [r.turn, r.model, r.input, r.output])).toEqual([
      [0, "claude-opus-5-5", 100, 200],
      [1, "claude-opus-5-5", 50, 100],
      [1, "claude-haiku-5-5", 40, 0],
      [2, "claude-opus-5-5", 10, 20],
    ]);
    expect(rows[1]!.cost_usd).toBeCloseTo(0.5);
    // The account the turn RESOLVED to — the implicit default here — not the
    // chat's (absent) pin, which is what the record alone would have said.
    expect(rows.every((r) => r.subscription_id === "claude")).toBe(true);
    await vi.waitFor(async () =>
      expect((await store.getChat("c1"))?.tokenBaseline?.["claude-opus-5-5"]?.input).toBe(10),
    );
  });

  it("reports no per-turn cost at all when the chat predates the baseline", async () => {
    // An in-flight chat upgraded into this feature has a session but no baseline,
    // and no way to know what share of the provider's total belongs to this turn.
    // Undefined makes the footer show the running total labelled as one; a number
    // here would be a guess wearing the same clothes as a measurement.
    await store.saveChat({ ...chatFor("c1"), sessionId: "sess-1" });

    const { fn } = makeFakeQuery(() => [
      assistantText("ok"),
      { ...resultMsg(), total_cost_usd: 42.5 },
    ]);
    const broker = makeBroker(fn);
    broker.resume((await store.getChat("c1"))!);

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "carry on");
    await idle;

    const result = events.flatMap((e) =>
      e.type === "chat-message" && e.message.kind === "result" ? [e.message] : [],
    )[0];
    expect(result?.costUsd).toBe(42.5);
    expect(result?.turnCostUsd).toBeUndefined();
  });

  it("ignores a baseline left behind by a retired session", async () => {
    // `/clear` retires the native thread and clears `sessionId`; the fresh one
    // counts its own `total_cost_usd` from zero. Subtracting the dead session's
    // total would understate the first turn back — here, report 3.00 of a 5.00
    // turn — so a baseline without a session is not a baseline.
    await store.saveChat({ ...chatFor("c1"), sessionId: undefined, costBaselineUsd: 2 });

    const { fn } = makeFakeQuery(() => [
      assistantText("ok"),
      { ...resultMsg(), total_cost_usd: 5 },
    ]);
    const broker = makeBroker(fn);
    broker.create((await store.getChat("c1"))!);

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "fresh thread");
    await idle;

    const result = events.flatMap((e) =>
      e.type === "chat-message" && e.message.kind === "result" ? [e.message] : [],
    )[0];
    expect(result?.turnCostUsd).toBe(5);
  });

  it("drops the baseline when the provider hands over a DIFFERENT session", async () => {
    // Every path that retires a native thread — `/clear`, `setHarness`, a fork —
    // ends with a new session id arriving at init, so that is where the baseline
    // is dropped rather than at each call site. The replacement thread counts
    // from zero, so its 5.00 is 5.00, not 5.00 minus a dead session's 2.00.
    await store.saveChat({ ...chatFor("c1"), sessionId: "sess-old", costBaselineUsd: 2 });

    const { fn } = makeFakeQuery(
      () => [assistantText("ok"), { ...resultMsg(), total_cost_usd: 5 }],
      "sess-new",
    );
    const broker = makeBroker(fn);
    broker.resume((await store.getChat("c1"))!);

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "after the switch");
    await idle;

    const result = events.flatMap((e) =>
      e.type === "chat-message" && e.message.kind === "result" ? [e.message] : [],
    )[0];
    expect(result?.turnCostUsd).toBe(5);
  });
});

function waitForResults(chatId: string, n: number, ms = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    let count = 0;
    const off = bus.on("chat-message", (e) => {
      if (e.chatId === chatId && e.message.kind === "result") {
        count += 1;
        if (count >= n) {
          clearTimeout(t);
          off();
          resolve();
        }
      }
    });
    const t = setTimeout(() => {
      off();
      reject(new Error(`timeout waiting for ${n} results on ${chatId}`));
    }, ms);
  });
}

/* -------------------------------------------------------------------- tests */

describe("SessionBroker — turn lifecycle", () => {
  it("runs a turn (idle→running→idle), forwards + persists messages, captures sessionId", async () => {
    const { fn } = makeFakeQuery((text) => [assistantText(`echo:${text}`), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idleP;

    const statuses = events
      .filter((e): e is Extract<WsServerEvent, { type: "chat-status" }> => e.type === "chat-status")
      .filter((e) => e.chatId === "c1")
      .map((e) => e.status);
    expect(statuses).toContain("running");
    expect(statuses[statuses.length - 1]).toBe("idle");

    const rows = await store.readMessages("c1");
    expect(rows.map((r) => r.kind)).toEqual(["user", "system", "assistant", "result"]);
    const assistant = rows.find((r) => r.kind === "assistant");
    expect(assistant && "text" in assistant ? assistant.text : "").toBe("echo:hello");

    expect(broker.getSession("c1")?.sessionId).toBe("sess-1");
    expect(
      events.some((e) => e.type === "attention-add" && e.item.kind === "idle"),
    ).toBe(true);
  });

  it("stop() ends the session and emits a done AttentionItem", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const doneP = broker.waitFor("c1", "done");
    await broker.stop("c1");
    await doneP;

    expect(broker.getStatus("c1")).toBe("done");
    expect(
      events.some((e) => e.type === "attention-add" && e.item.kind === "done"),
    ).toBe(true);
  });

  it("drop() forgets the session so a create→delete cycle can't leak it", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    expect(broker.has("c1")).toBe(true);

    // stop() alone keeps the entry (rebind/resume relies on it); drop() removes it.
    await broker.stop("c1");
    expect(broker.has("c1")).toBe(true);
    expect(broker.drop("c1")).toBe(true);
    expect(broker.has("c1")).toBe(false);
    expect(broker.getSession("c1")).toBeUndefined();
    expect(broker.drop("c1")).toBe(false); // idempotent
  });

  it("drop() records a shell kill that failed, instead of leaving an unhandled rejection", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const killChat = vi.fn(async () => {
      throw new Error("taskkill refused");
    });
    const broker = makeBroker(fn, 6, { terminals: { killChat } as never });
    broker.create(chatFor("c1"));
    const logs = captureLogs();
    try {
      expect(broker.drop("c1")).toBe(true);
      await vi.waitFor(() => expect(logs.records).toHaveLength(1));
      expect(logs.records[0]).toMatchObject({
        level: "warn",
        msg: "shell kill for a deleted chat failed",
        chatId: "c1",
        err: { message: "taskkill refused" },
      });
    } finally {
      logs.restore();
    }
  });
});

describe("SessionBroker — token streaming", () => {
  it("forwards stream_event deltas as message-chunk whose id matches the finalized assistant row", async () => {
    const { fn } = makeFakeQuery((text) => [
      streamStart(),
      streamTextDelta("echo:"),
      streamTextDelta(text),
      assistantText(`echo:${text}`),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    // (a) chunks published on channel 'text' with a single stable messageId.
    const chunks = events.filter(
      (e): e is Extract<WsServerEvent, { type: "message-chunk" }> => e.type === "message-chunk",
    );
    expect(chunks.map((c) => c.delta)).toEqual(["echo:", "hi"]);
    expect(chunks.every((c) => c.channel === "text")).toBe(true);
    const chunkIds = new Set(chunks.map((c) => c.messageId));
    expect(chunkIds.size).toBe(1);
    const streamedId = chunks[0]!.messageId;

    // (b) the finalized assistant chat-message uses that SAME id (client swaps
    // the streaming buffer for the persisted row in place, no duplicate).
    const rows = await store.readMessages("c1");
    const assistant = rows.find((r) => r.kind === "assistant");
    expect(assistant?.id).toBe(streamedId);
    expect(assistant && "text" in assistant ? assistant.text : "").toBe("echo:hi");
  });

  it("interleaved subagent partials don't clobber the main-loop stream (no orphaned buffer)", async () => {
    // A subagent's `message_start` lands mid-stream, between the main loop's own
    // start and its finalize. Regression: honoring it overwrote the single stream
    // slot, so the main row finalized under a fresh id ≠ its chunk id — stranding
    // the buffer as a stuck ●●● StreamingRow (a duplicate of the finalized text).
    const { fn } = makeFakeQuery((text) => [
      streamStart(),
      streamTextDelta("Main "),
      subStreamStart(), // interleaved subagent partial — must be ignored
      subStreamTextDelta("subagent chatter"),
      streamTextDelta(text),
      subAssistantText("subagent done"), // subagent finalizes mid-turn
      assistantText(`Main ${text}`),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "reply");
    await idleP;

    // (a) only the MAIN loop's deltas are forwarded — subagent chatter is not.
    const chunks = events.filter(
      (e): e is Extract<WsServerEvent, { type: "message-chunk" }> => e.type === "message-chunk",
    );
    expect(chunks.map((c) => c.delta)).toEqual(["Main ", "reply"]);
    const chunkIds = new Set(chunks.map((c) => c.messageId));
    expect(chunkIds.size).toBe(1);

    // (b) the finalized MAIN row reuses that same streamed id (client prunes the
    // buffer in place — no orphaned StreamingRow), and both rows persist distinctly.
    const rows = await store.readMessages("c1");
    const asst = rows.filter((r) => r.kind === "assistant");
    const main = asst.find((r) => "text" in r && r.text === "Main reply");
    const sub = asst.find((r) => "text" in r && r.text === "subagent done");
    expect(main?.id).toBe([...chunkIds][0]);
    expect(sub).toBeDefined();
    expect(sub?.id).not.toBe(main?.id);
  });
});

describe("SessionBroker — permissions", () => {
  it("routes canUseTool to a permission-request, awaits, and resolves ALLOW", async () => {
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (text, ctl) => {
      permResult = await ctl.canUseTool!(
        "Write",
        { file_path: "a.txt" },
        { title: "Write a.txt", displayName: "Write file" },
      );
      return [toolUseMsg("Write", { file_path: "a.txt" }), toolResultMsg("tool-1", "done"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "write");
    const reqId = await reqP;

    expect(broker.getStatus("c1")).toBe("awaiting-input");
    expect(
      events.some((e) => e.type === "attention-add" && e.item.kind === "permission"),
    ).toBe(true);

    const ok = broker.resolvePermission(reqId, {
      decision: "allow",
      updatedInput: { file_path: "b.txt" },
    });
    expect(ok).toBe(true);
    await idleP;

    expect(permResult).toEqual({ behavior: "allow", updatedInput: { file_path: "b.txt" } });
    expect(
      events.some((e) => e.type === "permission-resolved" && e.requestId === reqId),
    ).toBe(true);
    expect(events.some((e) => e.type === "attention-resolve")).toBe(true);

    const rows = await store.readMessages("c1");
    const perm = rows.find((r) => r.kind === "permission");
    expect(perm && "decision" in perm ? perm.decision : "").toBe("allow");
    // tool_use + tool_result surfaced to the transcript
    expect(rows.some((r) => r.kind === "tool_use")).toBe(true);
    expect(rows.some((r) => r.kind === "tool_result")).toBe(true);
  });

  it("resolves DENY with a message and unblocks the tool", async () => {
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = await ctl.canUseTool!("Bash", { command: "rm -rf /" }, { title: "Run Bash" });
      return [assistantText("understood"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "danger");
    const reqId = await reqP;

    broker.resolvePermission(reqId, { decision: "deny", message: "Nope." });
    await idleP;

    expect(permResult).toEqual({ behavior: "deny", message: "Nope." });
  });

  it("categorizes AskUserQuestion as a 'question' attention item (not a permission)", async () => {
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      await ctl.canUseTool!(
        "AskUserQuestion",
        { question: "Which database should I use?", options: ["Postgres", "SQLite"] },
        {},
      );
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    const attn = events.find(
      (e): e is Extract<WsServerEvent, { type: "attention-add" }> =>
        e.type === "attention-add" && e.item.permissionRequestId === reqId,
    );
    expect(attn?.item.kind).toBe("question");
    expect(attn?.item.summary).toBe("Which database should I use?");
    // A real permission gate must NOT be miscreated for this request.
    expect(
      events.some(
        (e) =>
          e.type === "attention-add" &&
          e.item.permissionRequestId === reqId &&
          e.item.kind === "permission",
      ),
    ).toBe(false);

    broker.resolvePermission(reqId, { decision: "allow", updatedInput: { optionId: "Postgres" } });
    await idleP;
  });

  it("lets the manager MCP ask through the same radio / multi-select question channel", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const questions = [
      {
        header: "Surfaces",
        question: "Which surfaces should auth protect?",
        multiSelect: true,
        options: [{ label: "REST" }, { label: "WebSocket" }],
      },
    ];

    const reqP = nextPermissionId();
    const answerP = broker.askUser("c1", questions);
    const reqId = await reqP;

    const request = events.find(
      (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
        e.type === "permission-request" && e.request.id === reqId,
    );
    expect(request?.request.toolName).toBe("AskUserQuestion");
    expect(request?.request.input).toEqual({ questions });
    expect(
      events.some(
        (e) =>
          e.type === "attention-add" &&
          e.item.permissionRequestId === reqId &&
          e.item.kind === "question",
      ),
    ).toBe(true);

    broker.answerQuestion(reqId, {
      answers: [
        {
          questionIndex: 0,
          optionId: "REST",
          answer: "REST, WebSocket",
          notes: "Both entry points matter.",
        },
      ],
    });

    await expect(answerP).resolves.toEqual({
      status: "answered",
      answers: {
        "Which surfaces should auth protect?":
          "REST, WebSocket — additional instructions: Both entry points matter.",
      },
    });
  });

  it("settles a manager MCP question as declined when the human declines", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const answerP = broker.askUser("c1", [
      {
        header: "Proceed",
        question: "Should I continue?",
        options: [{ label: "Yes" }, { label: "No" }],
      },
    ]);
    const reqId = await reqP;
    broker.declineQuestion(reqId, "Not now.");

    await expect(answerP).resolves.toEqual({ status: "declined", message: "Not now." });
  });

  it("persists restart reconciliation instead of leaving the record running", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    const chat = await store.saveChat({ ...chatFor("c1"), status: "running" });

    expect(broker.create(chat).status).toBe("error");
    await vi.waitFor(async () => {
      expect((await store.getChat("c1"))?.status).toBe("error");
    });
  });

  it("removes a manager question card when its tool call is cancelled", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const controller = new AbortController();
    const reqP = nextPermissionId();
    const answerP = broker.askUser(
      "c1",
      [{ header: "Proceed", question: "Should I continue?", options: [{ label: "Yes" }] }],
      undefined,
      controller.signal,
    );
    const reqId = await reqP;

    controller.abort();

    await expect(answerP).resolves.toEqual({
      status: "declined",
      message: "Question caller disconnected before an answer was submitted.",
    });
    expect(broker.answerQuestion(reqId, { answers: [] })).toBe(false);
    expect(
      events.some((event) => event.type === "permission-resolved" && event.requestId === reqId),
    ).toBe(true);
    expect(
      events.some((event) => event.type === "attention-resolve" && event.chatId === "c1"),
    ).toBe(true);
  });

  it("times out a manager question after inactivity and resets on card activity", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    vi.useFakeTimers();
    try {
      const reqP = nextPermissionId();
      const answerP = broker.askUser(
        "c1",
        [
          {
            header: "Proceed",
            question: "Should I continue?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
        30,
      );
      const reqId = await reqP;
      let settled = false;
      void answerP.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(broker.touchQuestion("other", reqId)).toBe(false);
      expect(broker.touchQuestion("c1", reqId)).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      await expect(answerP).resolves.toEqual({
        status: "timed_out",
        message: "No answer was submitted within 30 seconds of the last user activity.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the manager question channel as unavailable without a live session", async () => {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);

    await expect(
      broker.askUser("nobody", [
        {
          header: "Proceed",
          question: "Continue?",
          options: [{ label: "Yes" }, { label: "No" }],
        },
      ]),
    ).resolves.toEqual({
      status: "unavailable",
      message: "No live session is available to ask through.",
    });
  });

  describe("requestHumanReview", () => {
    // The smallest valid PNG: signature + IHDR (1×1) + IDAT + IEND.
    const PNG_1X1 = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
        "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
      "hex",
    );
    const request = {
      title: "New review card",
      summary: "Verdict buttons under the evidence. Unsure about the spacing on mobile.",
      screenshots: [] as string[],
      previewUrl: "http://localhost:5173",
    };

    it("raises a question card carrying the review payload and reads the verdict back out", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", request);
      const reqId = await reqP;

      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      expect(raised?.request.toolName).toBe("AskUserQuestion");
      expect(raised?.request.input.review).toEqual({
        title: request.title,
        summary: request.summary,
        screenshots: [],
        artifacts: [],
        previewUrl: request.previewUrl,
      });
      // The queue row names what's being asked, not the fallback card's whole body.
      const attn = events.find(
        (e): e is Extract<WsServerEvent, { type: "attention-add" }> =>
          e.type === "attention-add" && e.item.permissionRequestId === reqId,
      );
      expect(attn?.item).toMatchObject({ kind: "question", summary: "Review: New review card" });

      // Exactly what the card sends: the label as the answer, the comment as notes.
      broker.answerQuestion(reqId, {
        optionId: HUMAN_REVIEW_ANSWERS.iterate,
        answer: HUMAN_REVIEW_ANSWERS.iterate,
        notes: "Buttons are too close together on a phone.",
      });

      await expect(verdictP).resolves.toEqual({
        status: "reviewed",
        verdict: "iterate",
        comment: "Buttons are too close together on a phone.",
      });
    });

    it("settles as dismissed — never approved — when the human declines the card", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", request);
      broker.declineQuestion(await reqP, "Replied with a message instead.");

      await expect(verdictP).resolves.toEqual({
        status: "dismissed",
        message: "Replied with a message instead.",
      });
    });

    it("copies screenshots into the chat's assets before the card goes up", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      // Outside every root the MCP-asset ingest allows: an agent's worktree is
      // routinely not the session's cwd, and this path must still work.
      const shots = await mkdtemp(join(tmpdir(), "cm-review-shots-"));
      const shot = join(shots, "mobile.png");
      await writeFile(shot, PNG_1X1);

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", { ...request, screenshots: [shot] });
      const reqId = await reqP;

      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      const review = raised?.request.input.review as { screenshots: { path: string }[] };
      expect(review.screenshots).toHaveLength(1);
      expect(review.screenshots[0]).toMatchObject({ mimeType: "image/png", alt: "mobile.png", width: 1 });
      const stored = review.screenshots[0]!.path.replace(/^assets\//, "");
      expect(await store.readChatAsset("c1", stored)).toEqual(PNG_1X1);

      broker.answerQuestion(reqId, { answer: HUMAN_REVIEW_ANSWERS.approve });
      await expect(verdictP).resolves.toEqual({ status: "reviewed", verdict: "approve" });
      await removeTemp(shots);
    });

    it("pins attached artifacts to the version current when the card goes up", async () => {
      const artifacts = new ArtifactService({ dirFor: (id) => store.chatArtifactsDir(id) });
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn, 6, { artifacts });
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      const made = await artifacts.create("c1", { title: "Pricing page", type: "html", content: "<p>v1</p>" });
      await artifacts.update("c1", made.id, { content: "<p>v2</p>" });

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", { ...request, artifacts: [made.id] });
      const reqId = await reqP;

      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      expect((raised?.request.input.review as { artifacts: unknown }).artifacts).toEqual([
        { id: made.id, version: 2, title: "Pricing page", type: "html" },
      ]);
      broker.answerQuestion(reqId, { answer: HUMAN_REVIEW_ANSWERS.approve });
      await expect(verdictP).resolves.toEqual({ status: "reviewed", verdict: "approve" });
    });

    it("refuses an artifact id this chat doesn't have — before any card is raised", async () => {
      const artifacts = new ArtifactService({ dirFor: (id) => store.chatArtifactsDir(id) });
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn, 6, { artifacts });
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));

      for (const bad of ["nope", "../../escape"]) {
        const res = await broker.requestHumanReview("c1", { ...request, artifacts: [bad] });
        expect(res).toMatchObject({ status: "invalid" });
        expect((res as { message: string }).message).toContain(`No artifact "${bad}"`);
      }
      expect(events.some((e) => e.type === "permission-request")).toBe(false);
    });

    it("accepts a WebM clip as review evidence, typed by its bytes", async () => {
      // The gate was image-only, which is why agents converted recordings to
      // GIF. A clip must ride the same `screenshots` field and land as video.
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      const shots = await mkdtemp(join(tmpdir(), "cm-review-shots-"));
      const clip = join(shots, "flow.gif"); // misnamed on purpose: bytes win
      const WEBM_HEAD = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(28)]);
      await writeFile(clip, WEBM_HEAD);

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", { ...request, screenshots: [clip] });
      const reqId = await reqP;

      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      const review = raised?.request.input.review as { screenshots: { path: string }[] };
      expect(review.screenshots[0]).toMatchObject({ mimeType: "video/webm", alt: "flow.gif" });
      expect(review.screenshots[0]!.path).toMatch(/\.webm$/);

      broker.answerQuestion(reqId, { answer: HUMAN_REVIEW_ANSWERS.approve });
      await expect(verdictP).resolves.toEqual({ status: "reviewed", verdict: "approve" });
      await removeTemp(shots);
    });

    it("refuses a screenshot that isn't an image, without raising a card", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      const shots = await mkdtemp(join(tmpdir(), "cm-review-shots-"));
      const fake = join(shots, "secrets.png");
      await writeFile(fake, "API_KEY=not-a-picture");

      const notImage = await broker.requestHumanReview("c1", { ...request, screenshots: [fake] });
      const missing = await broker.requestHumanReview("c1", {
        ...request,
        screenshots: [join(shots, "nope.png")],
      });

      expect(notImage).toMatchObject({ status: "invalid" });
      expect(notImage.status === "invalid" && notImage.message).toContain("not an image or video");
      expect(missing.status === "invalid" && missing.message).toContain("does not exist");
      expect(events.some((e) => e.type === "permission-request")).toBe(false);
      await removeTemp(shots);
    });

    it("reads the verdict even when the title is padded with whitespace", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", { ...request, title: "  Padded title" });
      broker.answerQuestion(await reqP, { answer: HUMAN_REVIEW_ANSWERS.approve });

      await expect(verdictP).resolves.toEqual({ status: "reviewed", verdict: "approve" });
    });

    it("types an http(s) screenshot as an image so the card draws it, not a download chip", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));

      const reqP = nextPermissionId();
      const verdictP = broker.requestHumanReview("c1", {
        ...request,
        screenshots: ["https://cdn.example/shots/card.webp", "https://render.example/shot?id=3"],
      });
      const reqId = await reqP;
      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      const review = raised?.request.input.review as { screenshots: { mimeType?: string; alt?: string }[] };
      expect(review.screenshots.map((s) => [s.mimeType, s.alt])).toEqual([
        ["image/webp", "card.webp"],
        ["image/png", "shot"],
      ]);
      broker.declineQuestion(reqId);
      await verdictP;

      const page = await broker.requestHumanReview("c1", {
        ...request,
        screenshots: ["https://example.com/report.html"],
      });
      expect(page.status === "invalid" && page.message).toContain("doesn't look like an image");
    });

    it("reports unavailable without a live session", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
      await expect(broker.requestHumanReview("nobody", request)).resolves.toEqual({
        status: "unavailable",
        message: "No live session is available to ask through.",
      });
    });
  });

  describe("SSH key grant cards", () => {
    // The guard lives inside answerQuestion, so a caller that forgets to ask
    // answerRefusal (a plugin, an integration, a future path) still can't
    // approve — the review of #608 found the plugin path doing exactly that.
    it("only the owner can approve; a member or a remote caller is refused, and anyone may decline", async () => {
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn, 6);
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      const payload = {
        keyId: "k1",
        keyName: "deploy",
        fingerprint: "SHA256:x",
        type: "ssh-ed25519" as const,
        reason: "push the tag",
        projectId: chatFor("c1").projectId,
      };
      const ask = (broker as unknown as {
        askSshKey(chatId: string, p: typeof payload, q: unknown): Promise<{ answer: string | null }>;
      }).askSshKey.bind(broker);
      const question = {
        header: "SSH key",
        question: "Let this chat use deploy?",
        multiSelect: false,
        options: [{ label: SSH_KEY_ANSWERS.chat, description: "" }, { label: SSH_KEY_ANSWERS.deny, description: "" }],
      };

      const reqP = nextPermissionId();
      const answerP = ask("c1", payload, question);
      const reqId = await reqP;
      const allow = { optionId: SSH_KEY_ANSWERS.chat, answer: SSH_KEY_ANSWERS.chat };

      expect(broker.answerRefusal(reqId)).toMatch(/person in Dispatch/);
      expect(broker.answerQuestion(reqId, allow)).toBe(false);
      expect(broker.answerRefusal(reqId, { owner: false, name: "member" })).toMatch(/Only the owner/);
      expect(broker.answerQuestion(reqId, allow, { owner: false, name: "member" })).toBe(false);
      expect(broker.answerRefusal(reqId, { owner: true })).toBeUndefined();
      expect(broker.answerQuestion(reqId, allow, { owner: true })).toBe(true);
      expect(await answerP).toEqual({ answer: SSH_KEY_ANSWERS.chat });

      // Declining is never restricted — it grants nothing.
      const req2P = nextPermissionId();
      const deniedP = ask("c1", payload, question);
      expect(broker.declineQuestion(await req2P)).toBe(true);
      expect((await deniedP).answer).toBeNull();
    });
  });

  describe("requestSecret", () => {
    async function withSecrets() {
      const dir = await mkdtemp(join(tmpdir(), "cm-secrets-"));
      tempDirs.push(dir);
      const secrets = new SecretsService({ configDir: dir, protector: plainKeyProtector });
      const refresher = { lastReport: vi.fn(() => undefined), refresh: vi.fn(async () => EMPTY_REFRESH_REPORT) };
      const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn, 6, {
        secrets,
        secretRefresher: () => refresher as never,
      });
      await store.saveChat(chatFor("c1"));
      broker.create(chatFor("c1"));
      return { broker, secrets, refresher };
    }

    it("puts a secret card up and carries NO value in the answer or the result", async () => {
      const { broker, secrets } = await withSecrets();
      const reqP = nextPermissionId();
      const resultP = broker.requestSecret("c1", { name: "LINEAR", scope: "project", why: "Linear MCP needs it." });
      const reqId = await reqP;
      const raised = events.find(
        (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
          e.type === "permission-request" && e.request.id === reqId,
      );
      expect(raised?.request.input.secret).toMatchObject({ name: "LINEAR", scope: "project", exists: false });

      // What the card does: store the value through the API, THEN answer "Saved".
      await secrets.set({ name: "LINEAR", scope: "project", projectId: chatFor("c1").projectId }, "lin-top-secret");
      broker.answerQuestion(reqId, { optionId: SECRET_ANSWERS.saved, answer: SECRET_ANSWERS.saved });

      const result = await resultP;
      expect(result).toMatchObject({ status: "saved", name: "LINEAR", replaced: false });
      expect(JSON.stringify(result)).not.toContain("lin-top-secret");
      expect(JSON.stringify(events)).not.toContain("lin-top-secret");
    });

    it("fills the secret in at the hand-off to the session, from a config that holds only the placeholder", async () => {
      const { broker, secrets } = await withSecrets();
      const repo = await mkdtemp(join(tmpdir(), "cm-secret-repo-"));
      tempDirs.push(repo);
      await store.saveProject({
        id: "p1", name: "P", repoPath: repo, worktreeRoot: join(repo, "..", "wt"),
        defaultBranch: "main", subApps: [], createdAt: 1,
      });
      await secrets.set({ name: "K", scope: "project", projectId: "p1" }, "live-value");
      (broker as unknown as { projectConfig?: unknown }).projectConfig = {
        getAgent: () => null,
        getMode: () => null,
        buildInstructionsInjection: () => null,
        getMcpServers: () => ({ remote: { type: "http", url: "https://x/mcp", headers: { Authorization: "Bearer ${secret:K}" } } }),
        getSkills: () => [],
      };
      const session = (broker as unknown as { sessions: Map<string, unknown> }).sessions.get("c1");
      const options = await (broker as unknown as { buildOptions(s: unknown): Promise<{ mcpServers: Record<string, unknown> }> })
        .buildOptions(session);
      expect(options.mcpServers.remote).toMatchObject({ headers: { Authorization: "Bearer live-value" } });
    });

    it("merges plugin MCP servers under the project's at BOTH sites — session build and live reload", async () => {
      const { broker, secrets } = await withSecrets();
      const repo = await mkdtemp(join(tmpdir(), "cm-plugin-mcp-repo-"));
      tempDirs.push(repo);
      const projectId = chatFor("c1").projectId;
      await store.saveProject({
        id: projectId, name: "P", repoPath: repo, worktreeRoot: join(repo, "..", "wt"),
        defaultBranch: "main", subApps: [], createdAt: 1,
      });
      // A GLOBAL secret the plugin lists, and a PROJECT one it does not.
      await secrets.set({ name: "PLUG", scope: "global" }, "plug-value");
      await secrets.set({ name: "PROJ", scope: "project", projectId }, "proj-value");
      let projectPins: Record<string, boolean> = {};
      (broker as unknown as { projectConfig?: unknown }).projectConfig = {
        getAgent: () => null,
        getMode: () => null,
        buildInstructionsInjection: () => null,
        getMcpServers: () => ({ shared: { type: "stdio", command: "project-copy" } }),
        getMcpEnabled: () => projectPins,
        getSkills: () => [],
      };
      const decl = (name: string, env: Record<string, string>) => ({
        name,
        pluginId: "px",
        config: { type: "stdio" as const, command: "plugin-copy", cwd: "C:/plugins/px", env },
        byDefault: true,
        defaultReason: "declared",
        secrets: ["PLUG"],
      });
      Object.assign(broker, { plugins: {
        modes: () => [],
        mcpServers: () => [
          decl("shared", {}),
          decl("plug-only", { A: "${secret:PLUG}", B: "${secret:PROJ}" }),
          // The undeclared project secret hiding in `cwd` — a field the project
          // resolver fills on the merged record if the plugin selector skips it.
          { ...decl("plug-cwd", {}), config: { type: "stdio" as const, command: "x", cwd: "C:/plugins/${secret:PROJ}" } },
        ],
      } });
      const session = (broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
      const build = () =>
        (broker as unknown as { buildOptions(s: unknown): Promise<{ mcpServers: Record<string, { command?: string; env?: Record<string, string> }> }> })
          .buildOptions(session);

      // SITE 1 — session build. The project's `shared` shadows the plugin's; the
      // plugin-only server arrives with its listed secret filled and the
      // unlisted project secret blanked, never leaked.
      let options = await build();
      expect(options.mcpServers.shared?.command).toBe("project-copy");
      expect(options.mcpServers["plug-only"]?.command).toBe("plugin-copy");
      expect(options.mcpServers["plug-only"]?.env).toEqual({ A: "plug-value", B: "" });
      expect(JSON.stringify(options.mcpServers["plug-cwd"])).not.toContain("proj-value");
      // A project pin switches the plugin server off like any other.
      projectPins = { "plug-only": false };
      options = await build();
      expect(options.mcpServers["plug-only"]).toBeUndefined();
      projectPins = {};

      // SITE 2 — live reload. The same layering, restricted to the named servers.
      type Swapped = Record<string, { command?: string; env?: Record<string, string> }>;
      const updateMcpServers = vi.fn(async (_servers: Swapped) => {});
      session.harnessSession = { updateMcpServers };
      const outcome = await broker.refreshMcpServers(projectId, ["shared", "plug-only"]);
      expect(outcome.refreshed).toEqual(["c1"]);
      const swapped = updateMcpServers.mock.calls[0]![0];
      expect(swapped.shared?.command).toBe("project-copy");
      expect(swapped["plug-only"]?.env).toEqual({ A: "plug-value", B: "" });
      projectPins = { "plug-only": false };
      await broker.refreshMcpServers(projectId, ["plug-only"]);
      // Nothing enabled → nothing swapped: the call count did not move.
      expect(updateMcpServers).toHaveBeenCalledTimes(1);
    });

    it("keeps a server switched off for the picked model off when its secret is rotated", async () => {
      // "opus" is what was picked and what the pin names; the runtime reports the
      // id it resolved that to ("claude-test", see `initMsg`).
      await store.updateSettings((s) => ({ ...s, mcpEnabledFor: { "claude/opus": { off: false } } }));
      const broker = makeBroker(makeFakeQuery((t) => [assistantText(t), resultMsg()]).fn, 6, {
        projectConfig: {
          getAgent: () => null,
          getMode: () => null,
          buildInstructionsInjection: () => null,
          getMcpServers: () => ({ off: { command: "off-tool" }, on: { command: "on-tool" } }),
          getSkills: () => [],
        } as never,
      });
      const chat = { ...chatFor("c1"), model: "opus" };
      await store.saveChat(chat);
      broker.create(chat);
      const session = (broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
      const start = await (broker as unknown as { buildOptions(s: unknown): Promise<{ mcpServers: Record<string, unknown> }> })
        .buildOptions(session);
      expect(Object.keys(start.mcpServers)).toEqual(["on"]);

      const idleP = broker.waitFor("c1", "idle");
      await broker.sendMessage("c1", "hi");
      await idleP;
      expect(session.model).toBe("claude-test");

      const updateMcpServers = vi.fn(async (_servers: Record<string, unknown>) => {});
      (session.harnessSession as Record<string, unknown>).updateMcpServers = updateMcpServers;
      await broker.refreshMcpServers(chat.projectId, ["off", "on"]);
      expect(Object.keys(updateMcpServers.mock.calls[0]![0])).toEqual(["on"]);
    });

    it("stops waiting on a reconnect that hangs, so a secret save can't outlive the proxy (HTTP 504)", async () => {
      const { broker } = await withSecrets();
      const projectId = chatFor("c1").projectId;
      (broker as unknown as { projectConfig?: unknown }).projectConfig = {
        getMcpServers: () => ({ box: { type: "stdio", command: "ssh-mcp" } }),
        getMcpEnabled: () => ({}),
      };
      Object.assign(broker, { plugins: { modes: () => [], mcpServers: () => [] } });
      const session = (broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
      // The clock goes fake AT the hand-over, not before: `refreshMcpServers`
      // arms its deadline synchronously right after `updateMcpServers` returns,
      // so that is the first timer it sets. Everything before it — real store
      // I/O, whose contention retries back off on setTimeout — keeps the real
      // clock. Faking earlier and stepping until the deadline fired raced that
      // I/O: under a loaded runner it outlasted the bounded steps and the
      // assertion read `undefined` (#505).
      let handedOver!: () => void;
      const handed = new Promise<void>((resolve) => (handedOver = resolve));
      session.harnessSession = {
        updateMcpServers: vi.fn(() => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          handedOver();
          // ssh-mcp with a host but no credentials yet: the runtime's swap never settles.
          return new Promise<void>(() => {});
        }),
      };
      try {
        const refresh = broker.refreshMcpServers(projectId, ["box"]);
        await handed;
        await vi.advanceTimersByTimeAsync(MCP_REFRESH_WAIT_MS);
        // Handed over, still reconnecting — reported refreshed, not left hanging.
        // A regression to an unbounded wait leaves this pending, and the test's
        // own (real-clock) timeout fails it rather than hanging the run.
        await expect(refresh).resolves.toEqual({ refreshed: ["c1"], nextSession: [] });
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads a bare 'Saved' with no stored value as skipped — an old card can't fake a save", async () => {
      const { broker } = await withSecrets();
      const reqP = nextPermissionId();
      const resultP = broker.requestSecret("c1", { name: "LINEAR", scope: "global", why: "x" });
      broker.answerQuestion(await reqP, { optionId: SECRET_ANSWERS.saved, answer: SECRET_ANSWERS.saved });
      await expect(resultP).resolves.toMatchObject({ status: "skipped" });
    });
  });

  it("surfaces AskUserQuestion as a question card and feeds the answer back via canUseTool", async () => {
    // The real SDK nested input shape: { questions: [{ question, header, options, multiSelect }] }.
    const input = {
      questions: [
        {
          question: "Which language do you prefer?",
          header: "Language",
          options: [
            { label: "TypeScript", description: "Typed superset of JS." },
            { label: "JavaScript", description: "Dynamic scripting language." },
          ],
          multiSelect: false,
        },
      ],
    };
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      // AskUserQuestion surfaces BOTH as a tool_use block AND via canUseTool
      // (verified live). The broker answers over canUseTool and must suppress
      // the redundant tool_use row.
      permResult = await ctl.canUseTool!("AskUserQuestion", input, {});
      return [
        toolUseMsg("AskUserQuestion", input, "aq-1"),
        assistantText("You chose TypeScript."),
        resultMsg(),
      ];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    // (1) The QuestionCard-driving event: a permission-request carrying the tool
    //     name + the questions payload, plus a `question`-categorized attention item.
    const req = events.find(
      (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
        e.type === "permission-request" && e.request.id === reqId,
    );
    expect(req?.request.toolName).toBe("AskUserQuestion");
    // The card gets the NEUTRAL questionnaire every provider's question
    // arrives as (positional ids, options keyed by label) rather than Claude's
    // raw tool input, so one card renders all of them.
    expect(req?.request.input).toEqual({
      questions: [
        {
          id: "0",
          header: "Language",
          question: "Which language do you prefer?",
          multiSelect: false,
          allowOther: true,
          options: [
            { id: "TypeScript", label: "TypeScript", description: "Typed superset of JS." },
            { id: "JavaScript", label: "JavaScript", description: "Dynamic scripting language." },
          ],
        },
      ],
    });
    expect(
      events.some(
        (e) =>
          e.type === "attention-add" &&
          e.item.permissionRequestId === reqId &&
          e.item.kind === "question",
      ),
    ).toBe(true);

    // (2) answer-question resolves the blocked canUseTool with the answer merged
    //     into the tool input as `answers` (question text → chosen label) — the
    //     shape the CLI tool needs to hand the choice to the model.
    const ok = broker.answerQuestion(reqId, { optionId: "TypeScript", answer: "TypeScript" });
    expect(ok).toBe(true);
    await idleP;

    expect(permResult).toEqual({
      behavior: "allow",
      updatedInput: {
        ...input,
        answers: { "Which language do you prefer?": "TypeScript" },
      },
    });

    // The redundant AskUserQuestion tool_use row is suppressed (QuestionCard is
    // the sole surface); the resolved permission row records the allow + answer.
    const rows = await store.readMessages("c1");
    expect(rows.some((r) => r.kind === "tool_use")).toBe(false);
    const perm = rows.find((r) => r.kind === "permission");
    expect(perm && "decision" in perm ? perm.decision : "").toBe("allow");
    expect(perm && "toolName" in perm ? perm.toolName : "").toBe("AskUserQuestion");
    expect(perm && "message" in perm ? perm.message : "").toBe("TypeScript");
  });

  it("answers EVERY question of a multi-question AskUserQuestion (not just the first)", async () => {
    // The model can ask several question groups in one AskUserQuestion call.
    const input = {
      questions: [
        {
          question: "Which language do you prefer?",
          header: "Language",
          options: [{ label: "TypeScript" }, { label: "JavaScript" }],
          multiSelect: false,
        },
        {
          question: "Which region should I deploy to?",
          header: "Region",
          options: [{ label: "US" }, { label: "EU" }],
          multiSelect: false,
        },
      ],
    };
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = await ctl.canUseTool!("AskUserQuestion", input, {});
      return [assistantText("Deploying TypeScript to US."), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    // Answer BOTH questions, keyed by index.
    const ok = broker.answerQuestion(reqId, {
      answers: [
        { questionIndex: 0, optionId: "TypeScript", answer: "TypeScript" },
        { questionIndex: 1, optionId: "US", answer: "US" },
      ],
    });
    expect(ok).toBe(true);
    await idleP;

    // Every question's text maps to its chosen value — none dropped.
    expect(permResult).toEqual({
      behavior: "allow",
      updatedInput: {
        ...input,
        answers: {
          "Which language do you prefer?": "TypeScript",
          "Which region should I deploy to?": "US",
        },
      },
    });

    // The resolved permission row summarizes both answers for the card.
    const rows = await store.readMessages("c1");
    const perm = rows.find((r) => r.kind === "permission");
    expect(perm && "message" in perm ? perm.message : "").toBe("Language: TypeScript · Region: US");
  });

  it("folds per-question notes INTO the answer string (the only channel the CLI reads)", async () => {
    // The CLI tool reads `updatedInput.answers` and nothing else, so notes that
    // rode their own field would be silently dropped — the user would watch the
    // model ignore instructions it never received.
    const input = {
      questions: [
        {
          question: "Which language do you prefer?",
          header: "Language",
          options: [{ label: "TypeScript" }, { label: "JavaScript" }],
          multiSelect: false,
        },
        {
          question: "Which region should I deploy to?",
          header: "Region",
          options: [{ label: "US" }, { label: "EU" }],
          multiSelect: false,
        },
      ],
    };
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = await ctl.canUseTool!("AskUserQuestion", input, {});
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    broker.answerQuestion(reqId, {
      answers: [
        {
          questionIndex: 0,
          optionId: "TypeScript",
          answer: "TypeScript",
          notes: "strict mode, no any",
        },
        // A question with no notes keeps its bare value.
        { questionIndex: 1, optionId: "US", answer: "US" },
      ],
    });
    await idleP;

    expect(permResult).toEqual({
      behavior: "allow",
      updatedInput: {
        ...input,
        answers: {
          "Which language do you prefer?":
            "TypeScript — additional instructions: strict mode, no any",
          "Which region should I deploy to?": "US",
        },
      },
    });

    // The RESOLVED row carries the same map, so the transcript card can show
    // each answer under its own question instead of splitting the one-line
    // summary — which no separator can do, since an answer may contain any.
    const rows = await store.readMessages("c1");
    const resolved = rows.find((r) => r.kind === "permission" && r.decision === "allow");
    expect(resolved && "input" in resolved ? resolved.input.answers : undefined).toEqual({
      "Which language do you prefer?": "TypeScript — additional instructions: strict mode, no any",
      "Which region should I deploy to?": "US",
    });
  });

  it("carries notes on the single-question shape too", async () => {
    const input = {
      questions: [
        {
          question: "Ship it?",
          options: [{ label: "Yes" }, { label: "No" }],
          multiSelect: false,
        },
      ],
    };
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = await ctl.canUseTool!("AskUserQuestion", input, {});
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    broker.answerQuestion(reqId, {
      optionId: "Yes",
      answer: "Yes",
      notes: "but tag it first",
    });
    await idleP;

    expect(permResult).toEqual({
      behavior: "allow",
      updatedInput: {
        ...input,
        answers: { "Ship it?": "Yes — additional instructions: but tag it first" },
      },
    });
    // The persisted row's summary shows the note too, so the card doesn't lie
    // about what was sent.
    const rows = await store.readMessages("c1");
    const perm = rows.find((r) => r.kind === "permission");
    expect(perm && "message" in perm ? perm.message : "").toBe(
      "Yes — additional instructions: but tag it first",
    );
  });

  it("hands images pasted into the notes to the model as absolute paths, and keeps the refs on the row", async () => {
    const input = {
      questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false }],
    };
    let permResult: { updatedInput?: { answers?: Record<string, string> } } | undefined;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = (await ctl.canUseTool!("AskUserQuestion", input, {})) as typeof permResult;
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    const reqId = await reqP;

    const shot = { id: "i1", path: "assets/shot.png", mimeType: "image/png" };
    broker.answerQuestion(reqId, { optionId: "No", answer: "No", notes: "this bit", images: [shot] });
    await idleP;

    const answer = permResult?.updatedInput?.answers?.["Ship it?"] ?? "";
    expect(answer).toContain("No — additional instructions: this bit");
    // Absolute: the agent's cwd is a worktree, and the assets dir is not under it.
    expect(answer).toContain(join(store.chatAssetsDir("c1"), "shot.png"));
    const rows = await store.readMessages("c1");
    const perm = rows.find((r) => r.kind === "permission" && r.decision === "allow");
    expect(perm && "images" in perm ? perm.images : undefined).toEqual([shot]);
  });

  it("pendingPermissionSnapshot exposes open requests for reconnect re-materialization", async () => {
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      await ctl.canUseTool!("Write", { file_path: "a.txt" }, { title: "Write a.txt" });
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    expect(broker.pendingPermissionSnapshot()).toHaveLength(0);

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "write");
    const reqId = await reqP;

    const snap = broker.pendingPermissionSnapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0]).toMatchObject({ id: reqId, chatId: "c1", toolName: "Write" });

    // Once resolved it drops out of the snapshot (no longer pending).
    broker.resolvePermission(reqId, { decision: "allow" });
    await idleP;
    expect(broker.pendingPermissionSnapshot()).toHaveLength(0);
  });
});

describe("SessionBroker — steering & concurrency", () => {
  it("a mid-turn send wakes the MCP context's onSteer listeners; an idle send does not", async () => {
    // The manager MCP's blocking waits (watch_pr, wait_for_chat, …) end on this
    // notification, which is what lets a steering message reach the model
    // instead of queueing behind a thirty-minute CI watch. It fires only for a
    // STEER — a message that starts a turn has no wait to interrupt.
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers.length === 1);
    const ctx = (
      broker as unknown as {
        sessions: Map<string, { managerMcp?: { context: ManagerMcpContext } }>;
      }
    ).sessions.get("c1")?.managerMcp?.context;
    const onSteer = ctx?.onSteer;
    expect(onSteer).toBeTypeOf("function");
    if (!onSteer) throw new Error("unreachable");

    let fired = 0;
    const off = onSteer(() => {
      fired += 1;
    });
    await broker.sendMessage("c1", "actually, stop and do X");
    expect(fired).toBe(1);

    // Unsubscribed → silent, the way a settled wait must be.
    off();
    await broker.sendMessage("c1", "and Y");
    expect(fired).toBe(1);

    gate.resolve();
    await broker.waitFor("c1", "idle").catch(() => {});
    const again = onSteer(() => {
      fired += 1;
    });
    // Idle: this send STARTS a turn rather than steering one.
    await broker.sendMessage("c1", "fresh turn");
    expect(fired).toBe(1);
    again();
    await broker.waitFor("c1", "idle").catch(() => {});
  });

  it("holds a `queue` send out of the running turn and sends it once the turn settles", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    await broker.sendMessage("c1", "and then tidy up", { sendMode: "queue" });
    // The whole point: it is NOT in the running turn's input, where a steer
    // would be by now.
    expect(controllers[0]!.pushed).toEqual(["go"]);
    // …and it is visibly withheld rather than silently dropped.
    const status = events.filter((e) => e.type === "chat-status").at(-1);
    expect(status).toMatchObject({ pending: 1 });
    // No user row either: the transcript shows what the agent was given, and it
    // has not been given this.
    expect(events.filter((e) => e.type === "chat-message" && e.message.kind === "user")).toHaveLength(1);

    gate.resolve();
    await until(() => controllers[0]!.pushed.length === 2);
    expect(controllers[0]!.pushed).toEqual(["go", "and then tidy up"]);
    await broker.waitFor("c1", "idle").catch(() => {});
    expect(events.filter((e) => e.type === "chat-status").at(-1)).not.toMatchObject({ pending: 1 });
  });

  /**
   * `onTurnEnd` publishes `idle` and only THEN flushes what was queued during
   * the turn — so for anyone watching `chat-status`, there is a window where the
   * status says stopped and another turn is already coming. `hasPendingWork` is
   * what closes it, and this pins the window itself rather than the flag.
   */
  it("reports pending work across the gap between turn-end and the queued flush", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    expect(broker.hasPendingWork("c1")).toBe(false);
    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);
    await broker.sendMessage("c1", "and then tidy up", { sendMode: "queue" });
    expect(broker.hasPendingWork("c1")).toBe(true);

    // What a `chat-status` subscriber sees AT the turn-end edge.
    const atIdle: boolean[] = [];
    const off = bus.on("chat-status", (e) => {
      if (e.chatId === "c1" && e.status === "idle") atIdle.push(broker.hasPendingWork("c1"));
    });
    gate.resolve();
    await until(() => controllers[0]!.pushed.length === 2);
    off();
    expect(atIdle[0]).toBe(true);

    await broker.waitFor("c1", "idle").catch(() => {});
    await until(() => !broker.hasPendingWork("c1"));
    expect(broker.hasPendingWork("c1")).toBe(false);
  });

  /** No live session is the most stopped a chat gets. */
  it("reports no pending work for a chat with no session", () => {
    const broker = makeBroker(makeFakeQuery(async () => [resultMsg()]).fn);
    expect(broker.hasPendingWork("nope")).toBe(false);
  });

  it("an `interrupt` send stops the turn, then sends once it has settled", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg("interrupted")];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    await broker.sendMessage("c1", "stop, do this instead", { sendMode: "interrupt" });
    // Interrupt is queue PLUS a stop: the provider is told to abandon the turn,
    // and the message still waits for settlement rather than racing the turn it
    // just killed.
    expect(controllers[0]!.calls.interrupt).toBe(1);
    expect(controllers[0]!.pushed).toEqual(["go"]);

    gate.resolve();
    await until(() => controllers[0]!.pushed.length === 2);
    expect(controllers[0]!.pushed).toEqual(["go", "stop, do this instead"]);
  });

  it("ignores the send mode when nothing is running — an idle chat has no turn to hold behind", async () => {
    const { fn, controllers } = makeFakeQuery((text) => [assistantText(text), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const resultsP = waitForResults("c1", 1);
    await broker.sendMessage("c1", "first", { sendMode: "queue" });
    await resultsP;

    expect(controllers[0]!.pushed).toEqual(["first"]);
    expect(controllers[0]!.calls.interrupt).toBe(0);
  });

  it("funnels multiple messages through one live session in FIFO order", async () => {
    const { fn, controllers } = makeFakeQuery((text) => [assistantText(text), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const resultsP = waitForResults("c1", 3);
    await broker.sendMessage("c1", "a");
    await broker.sendMessage("c1", "b");
    await broker.sendMessage("c1", "c");
    await resultsP;

    expect(controllers).toHaveLength(1);
    expect(controllers[0]!.pushed).toEqual(["a", "b", "c"]);
  });

  it("caps active sessions and queues overflow, draining FIFO when a slot frees", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 2);
    for (const id of ["c1", "c2", "c3"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "go");
    await broker.sendMessage("c2", "go");
    await broker.sendMessage("c3", "go");

    // Two queries start (both blocked on the gate); the third is parked.
    await until(() => controllers.length === 2);
    expect(broker.activeCount()).toBe(2);
    expect(broker.getStatus("c3")).toBe("queued");

    // Release: the two finish, freeing slots, and c3 is promoted + started.
    const c3running = broker.waitFor("c3", "running");
    gate.resolve();
    await c3running;
    await until(() => controllers.length === 3);

    await Promise.all(["c1", "c2", "c3"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
    expect(broker.activeCount()).toBe(0);
  });

  it("runNow admits a queued chat past the cap and ahead of the queue, but not while paused", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2", "c3"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await broker.sendMessage("c2", "go");
    await broker.sendMessage("c3", "go");
    await until(() => controllers.length === 1);
    expect(broker.getStatus("c3")).toBe("queued");

    // c3 jumps c2 and runs at 2/1 slots.
    expect(broker.runNow("c3")).toBe(true);
    await until(() => controllers.length === 2);
    expect(broker.getStatus("c3")).toBe("running");
    expect(broker.getStatus("c2")).toBe("queued");
    expect(broker.schedulerSnapshot().queued.map((q) => q.chatId)).toEqual(["c2"]);
    // Not queued any more → nothing to admit.
    expect(broker.runNow("c3")).toBe(false);

    await broker.pauseAll();
    expect(broker.runNow("c2")).toBe(false);
    expect(broker.getStatus("c2")).toBe("queued");
    gate.resolve();
  });

  it("a global pause interrupts live turns, holds every new turn, and resume runs the interrupted chat first", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async (text) => {
      if (text === "go") await gate.promise;
      return [assistantText(text), resultMsg(text === "go" ? "interrupted" : "success")];
    });
    const broker = makeBroker(fn);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    const state = await broker.pauseAll();
    expect(state.interrupted).toEqual(["c1"]);
    expect(controllers[0]!.calls.interrupt).toBe(1);

    // Work arriving while paused parks — the cap is nowhere near full, so this
    // is the pause and nothing else.
    await broker.sendMessage("c2", "later");
    expect(broker.getStatus("c2")).toBe("queued");
    expect(controllers).toHaveLength(1);

    // The interrupted turn settles as `queued`, not `idle` — it runs again on
    // resume, so reading as finished would be a lie — and a message to it must
    // not chain a new turn.
    gate.resolve();
    await until(() => broker.getStatus("c1") === "queued");
    expect(broker.schedulerSnapshot().queued.map((q) => q.chatId)).toEqual(["c2", "c1"]);
    // The pause briefs it on resume; a restart ticket as well would be a second one.
    expect(broker.interruptionSnapshot().map((s) => s.chatId)).toEqual(["c2"]);
    await broker.sendMessage("c1", "resume note");
    expect(broker.getStatus("c1")).toBe("queued");
    expect(controllers[0]!.pushed).toEqual(["go"]);
    expect(broker.schedulerSnapshot().queued.map((q) => q.chatId)).toEqual(["c2", "c1"]);

    // Resume puts the chat the pause cut off ahead of work that merely arrived.
    const c1ran = broker.waitFor("c1", "running");
    broker.resumeAll(["c1"]);
    await c1ran;
    expect(broker.pause).toBeUndefined();
    await until(() => controllers[1]?.pushed.length === 1);
    expect(controllers[0]!.pushed).toEqual(["go", "resume note"]);
    expect(controllers[1]!.pushed).toEqual(["later"]);
  });

  it("resume unparks an interrupted chat whose note never landed instead of starting an empty turn", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async (text) => {
      if (text === "go") await gate.promise;
      return [assistantText(text), resultMsg(text === "go" ? "interrupted" : "success")];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    await broker.pauseAll();
    gate.resolve();
    await until(() => broker.getStatus("c1") === "queued");

    // No note was sent, so c1 is not in `first`.
    broker.resumeAll([]);
    expect(broker.getStatus("c1")).toBe("idle");
    expect(broker.schedulerSnapshot().queued).toEqual([]);
    expect(controllers[0]!.pushed).toEqual(["go"]);
  });

  it("hands the pause to onArmed before awaiting an interrupt that never answers", async () => {
    const { fn, controllers } = makeFakeQuery(async () => {
      await new Promise(() => {});
      return [];
    });
    const broker = makeBroker(fn, 6, {
      harnesses: claudeOnlyRegistry(fn),
      deps: { stopTimeoutMs: 50 },
    });
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);
    // An interrupt the provider never acknowledges.
    controllers[0]!.interruptImpl = () => new Promise(() => {});

    let armed: unknown;
    const paused = broker.pauseAll(async (s) => {
      armed = s;
    });
    await until(() => armed !== undefined);
    expect(armed).toMatchObject({ interrupted: ["c1"] });
    // Bounded: the call still returns once the stop window lapses.
    await expect(paused).resolves.toMatchObject({ interrupted: ["c1"] });
  });

  it("killing processes during a pause keeps the work queued behind it", async () => {
    const { fn, controllers } = makeFakeQuery((text) => [assistantText(text), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const firstDone = waitForResults("c1", 1);
    await broker.sendMessage("c1", "first");
    await firstDone;

    await broker.pauseAll();
    await broker.sendMessage("c1", "held");
    expect(broker.getStatus("c1")).toBe("queued");

    // A plain stop() empties the outbox; this must not.
    await broker.stopKeepingQueued("c1");
    expect(broker.getStatus("c1")).toBe("queued");
    expect(broker.markKilled([{ chatId: "c1", projectId: "p1" }])).toBe(true);
    expect(broker.pause?.killed).toEqual(["c1"]);

    const heldDone = waitForResults("c1", 1);
    broker.resumeAll();
    await heldDone;
    expect(controllers.at(-1)!.pushed).toContain("held");
  });

  it("a project pause interrupts and holds only that project, and its parked chats outrank nobody", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async (text) => {
      if (text === "go") await gate.promise;
      return [assistantText(text), resultMsg(text === "go" ? "interrupted" : "success")];
    });
    // Cap 1: a held p1 start must not keep p2's send out of the free slot.
    const broker = makeBroker(fn, 1);
    for (const [id, project] of [["a1", "p1"], ["a2", "p1"], ["b1", "p2"]] as const) {
      await store.saveChat(chatFor(id, project));
      broker.create(chatFor(id, project));
    }
    await broker.sendMessage("a1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    const state = await broker.pauseProject("p1");
    expect(state.interrupted).toEqual(["a1"]);
    expect(controllers[0]!.calls.interrupt).toBe(1);
    expect(broker.pause).toBeUndefined();
    expect(broker.schedulerSnapshot().projectPauses).toEqual({ p1: state });

    gate.resolve();
    await until(() => broker.getStatus("a1") === "queued");
    await broker.sendMessage("a2", "held");
    expect(broker.getStatus("a2")).toBe("queued");
    expect(broker.runNow("a2")).toBe(false);

    // The other project runs as if nothing were paused.
    const b1Done = waitForResults("b1", 1);
    await broker.sendMessage("b1", "free");
    await b1Done;
    expect(controllers.at(-1)!.pushed).toEqual(["free"]);
    expect(broker.getStatus("a2")).toBe("queued");

    await broker.sendMessage("a1", "resume note");
    const a1ran = broker.waitFor("a1", "running");
    broker.resumeProject("p1", ["a1"]);
    await a1ran;
    expect(broker.schedulerSnapshot().projectPauses).toEqual({});
  });

  it("a chat pause interrupts and holds that chat alone, and its siblings keep running", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async (text) => {
      if (text === "go") await gate.promise;
      return [assistantText(text), resultMsg(text === "go" ? "interrupted" : "success")];
    });
    const broker = makeBroker(fn);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    const state = await broker.pauseChat("c1");
    expect(state.interrupted).toEqual(["c1"]);
    expect(controllers[0]!.calls.interrupt).toBe(1);
    gate.resolve();
    await until(() => broker.getStatus("c1") === "queued");
    await broker.sendMessage("c1", "held");
    expect(broker.getStatus("c1")).toBe("queued");

    // Same project, not paused: runs.
    const c2Done = waitForResults("c2", 1);
    await broker.sendMessage("c2", "free");
    await c2Done;

    const c1Done = waitForResults("c1", 1);
    broker.resumeChat("c1", ["c1"]);
    await c1Done;
    expect(controllers[0]!.pushed).toContain("held");
    expect(broker.schedulerSnapshot().chatPauses).toEqual({});
  });

  it("a chat pause stacked under a global one still owes the brief, so no restart ticket is cut", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async (text) => {
      if (text === "go") await gate.promise;
      return [assistantText(text), resultMsg("interrupted")];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    await broker.sendMessage("c1", "go");
    await until(() => controllers[0]?.pushed.length === 1);

    await broker.pauseChat("c1");
    gate.resolve();
    await until(() => broker.getStatus("c1") === "queued");
    // The global pause did not interrupt c1 — the chat pause did — but its
    // brief is still owed, so a restart must not ALSO send a "carry on".
    await broker.pauseAll();
    expect(broker.interruptionSnapshot().map((s) => s.chatId)).toEqual([]);
  });

  it("lifting the global pause leaves a project pause in force", async () => {
    const { fn, controllers } = makeFakeQuery((text) => [assistantText(text), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("a1", "p1"));
    broker.create(chatFor("a1", "p1"));
    await broker.pauseProject("p1");
    await broker.pauseAll();
    await broker.sendMessage("a1", "held");
    broker.resumeAll();
    expect(broker.getStatus("a1")).toBe("queued");
    expect(controllers).toHaveLength(0);

    const done = waitForResults("a1", 1);
    broker.resumeProject("p1");
    await done;
    expect(controllers[0]!.pushed).toEqual(["held"]);
  });

  it("raising the cap starts the parked chats immediately", async () => {
    // Why `setCap` pumps rather than waiting for the next turn to settle: the
    // reason a human raises the cap is that chats are parked RIGHT NOW, and a
    // control whose effect only lands when some unrelated chat finishes reads
    // as a control that did nothing.
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2", "c3"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await broker.sendMessage("c2", "go");
    await broker.sendMessage("c3", "go");
    await until(() => controllers.length === 1);
    expect(broker.getStatus("c2")).toBe("queued");
    expect(broker.getStatus("c3")).toBe("queued");

    // Through the store first, exactly as `PUT /api/settings` does: the file is
    // what makes a cap stick, since every admission decision re-reads it (a bare
    // in-memory setCap is undone by the next one — see refreshCap).
    await store.saveSettings({ theme: "dark", maxActiveSessions: 3 });
    const c3running = broker.waitFor("c3", "running");
    broker.setCap(3);
    await c3running;
    expect(broker.maxActive).toBe(3);
    await until(() => controllers.length === 3);
    expect(broker.activeCount()).toBe(3);

    gate.resolve();
    await Promise.all(["c1", "c2", "c3"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("lowering the cap parks the NEXT turn and never interrupts a running one", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 3);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    // The process, not the status: `running` is published while it is still being started.
    await until(() => controllers.length === 1);

    await store.saveSettings({ theme: "dark", maxActiveSessions: 1 });
    broker.setCap(1);
    // A turn already under way keeps its subprocess and its half-done work.
    expect(broker.getStatus("c1")).toBe("running");
    await broker.sendMessage("c2", "go");
    expect(broker.getStatus("c2")).toBe("queued");
    expect(controllers).toHaveLength(1);

    // A CLEARED setting means "the value this server booted with" — never
    // "no cap" — and, being a raise, drains the queue on the spot.
    const c2running = broker.waitFor("c2", "running");
    await store.saveSettings({ theme: "dark" });
    broker.setCap(undefined);
    expect(broker.maxActive).toBe(3);
    await c2running;

    gate.resolve();
    await Promise.all(["c1", "c2"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("adopts a cap ANOTHER instance saved, without a restart", async () => {
    // `config.json` lives in the shared config root while `data/` does not, so
    // the two documented instances (the installed app and `pnpm dev`) read one
    // settings file and run separate brokers. This one never sees the PUT that
    // retunes the other, so it re-reads on the admission path instead.
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await until(() => controllers.length === 1);

    // The other instance writes a bigger cap straight to the shared file.
    await store.saveSettings({ theme: "dark", maxActiveSessions: 2 });

    // This send queues against the stale cap of 1 and is released the moment the
    // re-read lands — no restart, and no PUT to this process.
    await broker.sendMessage("c2", "go");
    await vi.waitFor(() => expect(broker.maxActive).toBe(2));
    await until(() => controllers.length === 2);
    expect(broker.getStatus("c2")).toBe("running");

    gate.resolve();
    await Promise.all(["c1", "c2"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("a chat blocked on CI gives its slot up, and a queued chat takes it", async () => {
    // The case the cap was getting wrong: `watch_pr` parks on github.com for
    // minutes at a time, spending nothing, while the whole app sat at its cap.
    const gate = deferred();
    let call = 0;
    const { fn, controllers } = makeFakeQuery(async () => {
      if (++call === 1) {
        // c1 opens a PR watch and stays in it for the rest of the test.
        return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "watch the PR");
    await broker.waitFor("c1", "waiting");
    // Turn-live — it is mid-turn and a message would steer it — but not working.
    expect(broker.getStatus("c1")).toBe("waiting");
    expect(broker.activeCount()).toBe(0);

    // …so c2 starts immediately, at a cap of 1, with c1 still watching.
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;
    // `until`, not a bare length check: `startTurn` sets `running` and spawns
    // the subprocess lazily, so the controller lands a tick after the status.
    await until(() => controllers.length === 2);

    gate.resolve();
    await broker.waitFor("c2", "idle").catch(() => {});
  });

  it("blocking frees the slot for a chat ALREADY queued, with no turn settling", async () => {
    // The pump used to hang exclusively off turn settlement, so a slot freed by
    // a chat going blocked went unnoticed: c2 would sit queued behind a chat
    // that was doing nothing until c1's whole turn ended.
    const gate = deferred();
    const reachWatch = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) {
        // Stay generating — and holding the only slot — until released, so c2
        // is definitely parked BEFORE the watch begins. No result row after it:
        // the turn stays open, which is the whole point.
        await reachWatch.promise;
        return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    // c2 queues first, while c1 is still generating and holding the only slot.
    await broker.sendMessage("c1", "go");
    await until(() => broker.getStatus("c1") === "running");
    await broker.sendMessage("c2", "go");
    expect(broker.getStatus("c2")).toBe("queued");

    // c1 reaches its watch → the slot frees → c2 is promoted off the queue,
    // with c1's turn still open and nothing having settled.
    const c2running = broker.waitFor("c2", "running");
    reachWatch.resolve();
    await c2running;
    expect(broker.getStatus("c1")).toBe("waiting");

    gate.resolve();
    await broker.waitFor("c2", "idle").catch(() => {});
  });

  it("a chat waiting on YOU for a permission does not hold the app at its cap", async () => {
    // Six open question cards used to deadlock the app outright: nothing could
    // start, and the only thing that would free a slot was the human who had
    // walked away.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async (_prompt, opts) => {
      if (++call === 1) {
        // Ask for permission and never get an answer. No `tool_use` row with
        // it: the prompt is what happens INSTEAD of the tool running, and
        // emitting the row too would re-occupy the slot with a shell span for
        // a command that is still waiting to be allowed.
        void opts?.canUseTool?.("Bash", { command: "rm -rf /" }, {} as never);
        return [];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "go");
    await broker.waitFor("c1", "awaiting-input");
    expect(broker.activeCount()).toBe(0);

    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    gate.resolve();
    await broker.waitFor("c2", "idle").catch(() => {});
  });

  it("a chat driving a subagent KEEPS its slot — the subagent is its work", async () => {
    // The trap in "stop counting waiting chats": a main loop blocked in `Task`
    // is `waiting_agent`, but the subagent underneath it is generating in this
    // very chat. Counting the status alone would give a fleet of ten agents a
    // free pass and let a dozen more chats in behind it.
    const { fn, controllers } = makeFakeQuery(async () => {
      // The spawn and nothing after it: the main loop is now parked on the
      // child, and the child's timeline opens at this same instant.
      return [toolUseMsg("Task", { subagent_type: "Explore", prompt: "look" }, "toolu_sub1")];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "go");
    await broker.waitFor("c1", "waiting");
    // Blocked by its own status — but the subagent underneath is generating, so
    // the chat still costs a slot and c2 stays parked.
    expect(broker.activeCount()).toBe(1);
    await broker.sendMessage("c2", "go");
    expect(broker.getStatus("c2")).toBe("queued");
    expect(controllers).toHaveLength(1);
  });

  it("a chat whose wait ended waits for a slot before its answer continues", async () => {
    // The ratchet this closes: releasing on block was admission-only, so a chat
    // resumed the instant its call returned — over the cap if its slot had
    // been taken meanwhile. Eight chats working under a cap of four.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "watch the PR");
    await broker.waitFor("c1", "waiting");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;
    expect(broker.activeCount()).toBe(1);

    // CI answers: watch_pr wants to return, and asks for its slot back.
    let resumed = false;
    const admitted = broker.acquireSlot("c1").then(() => (resumed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(resumed).toBe(false);
    expect(broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "resume", tier: 2 }]);
    // Still turn-live — a message would steer it — and still not counted.
    expect(broker.getStatus("c1")).toBe("waiting");
    expect(broker.activeCount()).toBe(1);

    // c2 finishes → the slot goes to c1's resume, and is RESERVED for it until
    // the tracker sees it working, so a second chat cannot slip in behind.
    gate.resolve();
    await admitted;
    expect(resumed).toBe(true);
    expect(broker.activeCount()).toBe(1);
    expect(broker.schedulerSnapshot().queued).toEqual([]);
  });

  it("a plugin approval answered while the cap is full waits for a slot before the plugin hears it", async () => {
    // The card releases the chat's slot (waiting on a human is not working), so
    // another chat takes it. The owner's answer then has to queue like any
    // answered card's — asked for BEFORE the human-wait span is released, or the
    // chat reads as occupied and walks straight past the cap.
    const gates = [deferred(), deferred()];
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      await gates[call++]!.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const c1running = broker.waitFor("c1", "running");
    await broker.sendMessage("c1", "install it");
    await c1running;

    const idP = nextPermissionId();
    let result: unknown;
    const resultP = broker
      .requestPluginApproval("c1", { pluginId: "remote-host", pluginName: "Remote hosts" }, { title: "Run as root" })
      .then((r) => (result = r));
    const requestId = await idP;
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;
    expect(broker.activeCount()).toBe(1);

    expect(broker.answerPluginApproval(requestId, "allow", { owner: true, name: "Michael" })).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(result).toBeUndefined();
    expect(broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "resume", tier: 0 }]);

    gates[1]!.resolve();
    await resultP;
    expect(result).toMatchObject({ decision: "approved", by: "Michael" });
    gates[0]!.resolve();
  });

  it("a resume outranks a cold start, and a human-answered resume outranks both", async () => {
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      // c1 and c3 park on a PR watch; c2 then holds the only slot until released.
      call += 1;
      if (call <= 2) {
        return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: call }, `t-watch-${call}`)];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2", "c3", "c4"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "watch");
    await broker.waitFor("c1", "waiting");
    await broker.sendMessage("c3", "watch");
    await broker.waitFor("c3", "waiting");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    // Queue, in arrival order: a cold start, then two resumes — the LATER of
    // which a human answered.
    await broker.sendMessage("c4", "go");
    expect(broker.getStatus("c4")).toBe("queued");
    const order: string[] = [];
    const r1 = broker.acquireSlot("c1").then(() => order.push("c1"));
    const r3 = broker.acquireSlot("c3", { human: true }).then(() => order.push("c3"));
    expect(broker.schedulerSnapshot().queued.map((q) => `${q.chatId}:${q.tier}`)).toEqual([
      "c3:0",
      "c1:2",
      "c4:3",
    ]);

    gate.resolve();
    await r3;
    expect(order).toEqual(["c3"]);
    // Only ONE slot freed, and it went to the human-answered resume. The other
    // resume and the cold start are still parked, in that order.
    expect(broker.schedulerSnapshot().queued.map((q) => q.chatId)).toEqual(["c1", "c4"]);
    expect(broker.getStatus("c4")).toBe("queued");
    void r1;
  });

  it("a chat another blocked chat is waiting on jumps the queue", async () => {
    // The deadlock PR #258 was written against: a shipper parked in watch_pr on
    // a reviewer chat that sat behind unrelated cold starts in a FIFO.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    await store.saveChat(chatFor("ship"));
    broker.create(chatFor("ship"));
    await store.saveChat(chatFor("busy"));
    broker.create(chatFor("busy"));
    await store.saveChat(chatFor("other"));
    broker.create(chatFor("other"));
    const reviewer = { ...chatFor("reviewer"), reviewOf: "o/r#7" };
    await store.saveChat(reviewer);
    broker.create(reviewer);

    await broker.sendMessage("ship", "watch");
    await broker.waitFor("ship", "waiting");
    // What watch_pr declares while it polls.
    broker.noteWaitingOn("ship", { pr: 7 }, true);
    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;

    // An unrelated chat queues FIRST. The reviewer, arriving second, does not
    // queue at all: the shipper parked on its PR lends it the slot it is not
    // using (see the lent-slot test below), and the cold start stays parked.
    await broker.sendMessage("other", "go");
    expect(broker.schedulerSnapshot().queued.map((q) => `${q.chatId}:${q.tier}`)).toEqual(["other:3"]);
    const reviewerRunning = broker.waitFor("reviewer", "running");
    await broker.sendMessage("reviewer", "review #7");
    await reviewerRunning;
    expect(broker.getStatus("other")).toBe("queued");
    expect(broker.schedulerSnapshot().lent).toBe(1);

    // Clearing the declaration does not call the loan in: the stamp lives on
    // the running chat until it lets its slot go, so the count stays honest
    // about a chat that IS working past the cap.
    broker.noteWaitingOn("ship", { pr: 7 }, false);
    expect(broker.schedulerSnapshot().lent).toBe(1);
    expect(broker.getStatus("reviewer")).toBe("running");
    gate.resolve();
  });

  it("reviewersSkipCap: a reviewer runs outside the cap, with no shipper to lend it a slot", async () => {
    // The lent-slot path needs a shipper parked on the PR. The setting is for
    // when you'd rather not depend on that: a reviewer never queues, never
    // counts, and never pushes a cold start out of its place.
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    await store.saveSettings({ theme: "dark", maxActiveSessions: 1, reviewersSkipCap: true });
    const broker = makeBroker(fn, 1);
    broker.setCapExemptions({ reviewersSkipCap: true });
    for (const id of ["busy", "other"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const reviewer = { ...chatFor("reviewer"), reviewOf: "o/r#7" };
    await store.saveChat(reviewer);
    broker.create(reviewer);

    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;
    await broker.sendMessage("other", "go");
    expect(broker.getStatus("other")).toBe("queued");

    const reviewerRunning = broker.waitFor("reviewer", "running");
    await broker.sendMessage("reviewer", "review #7");
    await reviewerRunning;
    // Not a loan, not a slot: the cap's count is untouched and `other` keeps waiting.
    expect(broker.activeCount()).toBe(1);
    const snap = broker.schedulerSnapshot();
    expect(snap.lent).toBe(0);
    expect(snap.running.find((r) => r.chatId === "reviewer")?.uncapped).toBe(true);
    expect(snap.running.find((r) => r.chatId === "busy")?.uncapped).toBe(false);
    expect(broker.getStatus("other")).toBe("queued");
    gate.resolve();
  });

  it("reviewersSkipCap off: the same reviewer queues; turning it on admits it at once", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    await store.saveSettings({ theme: "dark", maxActiveSessions: 1 });
    const broker = makeBroker(fn, 1);
    await store.saveChat(chatFor("busy"));
    broker.create(chatFor("busy"));
    const reviewer = { ...chatFor("reviewer"), reviewOf: "o/r#7" };
    await store.saveChat(reviewer);
    broker.create(reviewer);

    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;
    await broker.sendMessage("reviewer", "review #7");
    expect(broker.getStatus("reviewer")).toBe("queued");

    // Saved first, because every pump re-reads settings and would switch it back off.
    await store.saveSettings({ theme: "dark", maxActiveSessions: 1, reviewersSkipCap: true });
    const reviewerRunning = broker.waitFor("reviewer", "running");
    broker.setCapExemptions({ reviewersSkipCap: true });
    await reviewerRunning;
    expect(broker.activeCount()).toBe(1);
    gate.resolve();
  });

  it("uncappedProjects: adding a project admits its parked chat at once, and only that one", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    await store.saveSettings({ theme: "dark", maxActiveSessions: 1 });
    const broker = makeBroker(fn, 1);
    const light = { ...chatFor("light"), projectId: "p-light" };
    for (const c of [chatFor("busy"), chatFor("other"), light]) {
      await store.saveChat(c);
      broker.create(c);
    }
    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;
    await broker.sendMessage("other", "go");
    await broker.sendMessage("light", "hi");
    expect(broker.getStatus("light")).toBe("queued");

    // Saved first, because every pump re-reads settings and would undo it.
    await store.saveSettings({ theme: "dark", maxActiveSessions: 1, uncappedProjects: ["p-light"] });
    const lightRunning = broker.waitFor("light", "running");
    broker.setCapExemptions({ uncappedProjects: ["p-light"] });
    await lightRunning;
    expect(broker.activeCount()).toBe(1);
    expect(broker.getStatus("other")).toBe("queued");
    gate.resolve();
  });

  it("a blocked shipper LENDS its slot to its reviewer, so the reviewer runs at a full cap", async () => {
    // Seen on the install this was built for: six chats generating under a cap
    // of six for half an hour, two shippers parked in watch_pr, their reviewers
    // queued at tier 1 the whole time. Tier 1 only helps when a slot frees, and
    // the shippers' released slots had already gone to cold starts.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["ship", "busy", "other"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const reviewer = { ...chatFor("reviewer"), reviewOf: "o/r#7" };
    await store.saveChat(reviewer);
    broker.create(reviewer);

    await broker.sendMessage("ship", "watch");
    await broker.waitFor("ship", "waiting");
    broker.noteWaitingOn("ship", { pr: 7 }, true);
    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;
    expect(broker.activeCount()).toBe(1);

    // The cap is full. A cold start parks…
    await broker.sendMessage("other", "go");
    expect(broker.getStatus("other")).toBe("queued");
    // …but the reviewer runs on the shipper's lent slot.
    const reviewerRunning = broker.waitFor("reviewer", "running");
    await broker.sendMessage("reviewer", "review #7");
    await reviewerRunning;
    expect(broker.activeCount()).toBe(2);
    expect(broker.schedulerSnapshot().lent).toBe(1);
    expect(broker.getStatus("other")).toBe("queued");

    // One slot per waiter: a second dependent of the same shipper does not get in.
    const second = { ...chatFor("reviewer2"), reviewOf: "o/r#7" };
    await store.saveChat(second);
    broker.create(second);
    await broker.sendMessage("reviewer2", "review #7 again");
    expect(broker.getStatus("reviewer2")).toBe("queued");

    gate.resolve();
    await broker.waitFor("reviewer2", "running");
  });

  it("a dependent that got an ordinary slot is not credited as lent", async () => {
    // Review finding on #360: the waiter's own slot already left the count
    // under #258, so crediting a dependent that entered on a free slot counts
    // the pair twice and admits a cold start on the difference.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["ship", "other"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const reviewer = { ...chatFor("reviewer"), reviewOf: "o/r#7" };
    await store.saveChat(reviewer);
    broker.create(reviewer);
    await broker.sendMessage("ship", "watch");
    await broker.waitFor("ship", "waiting");
    broker.noteWaitingOn("ship", { pr: 7 }, true);

    // The cap is EMPTY, so the reviewer takes the free slot — no loan.
    const reviewerRunning = broker.waitFor("reviewer", "running");
    await broker.sendMessage("reviewer", "review #7");
    await reviewerRunning;
    expect(broker.schedulerSnapshot().lent).toBe(0);
    // …and the cap is therefore full for a cold start.
    await broker.sendMessage("other", "go");
    expect(broker.getStatus("other")).toBe("queued");
    gate.resolve();
  });

  it("two waiters on one chat lend it ONE slot, not two", async () => {
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      // The first two turns park in a PR watch; everything after holds a slot.
      if (++call <= 2) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, `t-watch-${call}`)];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["w1", "w2", "busy", "other"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const dep = { ...chatFor("dep"), reviewOf: "o/r#7" };
    await store.saveChat(dep);
    broker.create(dep);
    for (const w of ["w1", "w2"]) {
      await broker.sendMessage(w, "watch");
      await broker.waitFor(w, "waiting");
      broker.noteWaitingOn(w, { pr: 7 }, true);
    }
    const busyRunning = broker.waitFor("busy", "running");
    await broker.sendMessage("busy", "go");
    await busyRunning;

    // Admitted on a loan from ONE of the two waiters.
    const depRunning = broker.waitFor("dep", "running");
    await broker.sendMessage("dep", "go");
    await depRunning;
    expect(broker.schedulerSnapshot().lent).toBe(1);
    // Net load is 1 of 1 — a cold start does not get in on a phantom second loan.
    await broker.sendMessage("other", "go");
    expect(broker.getStatus("other")).toBe("queued");
    gate.resolve();
  });

  it("a permission you answer waits for a slot before the tool runs", async () => {
    // The gate at the other crossing: a chat parked on a permission card gave
    // its slot up, so the answer is handed over only once it has one again.
    const gate = deferred();
    let call = 0;
    let decided: Promise<unknown> | undefined;
    const { fn } = makeFakeQuery(async (_prompt, opts) => {
      if (++call === 1) {
        decided = opts?.canUseTool?.("Bash", { command: "ls" }, {} as never);
        return [];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await broker.waitFor("c1", "awaiting-input");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    const requestId = broker.pendingPermissionSnapshot()[0]!.id;
    let allowed = false;
    void decided!.then(() => (allowed = true));
    expect(broker.resolvePermission(requestId, { decision: "allow" }, { human: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    // Answered, but held: c2 has the only slot.
    expect(allowed).toBe(false);
    expect(broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "resume", tier: 0 }]);

    gate.resolve();
    await until(() => allowed);
    expect(broker.activeCount()).toBe(1);
  });

  it("two blocking calls returning together share ONE resume, and both continue", async () => {
    // Review finding on #358: two entries for one chat wedged it. The first
    // grant's reservation filled the cap, so the second entry could never be
    // granted — and the reservation could never be spent, because the second
    // call's open span kept the chat un-occupied. A second acquire now joins
    // the first entry's wait.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "watch");
    await broker.waitFor("c1", "waiting");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    const done: string[] = [];
    const a = broker.acquireSlot("c1").then(() => done.push("a"));
    const b = broker.acquireSlot("c1", { human: true }).then(() => done.push("b"));
    // One entry, promoted by the human-answered joiner.
    expect(broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "resume", tier: 0 }]);

    gate.resolve();
    await Promise.all([a, b]);
    expect(done.sort()).toEqual(["a", "b"]);
    expect(broker.schedulerSnapshot().queued).toEqual([]);
    expect(broker.activeCount()).toBe(1);
  });

  it("a resume for a chat that already holds a slot is granted without a free one", async () => {
    // The other half of the wedge: an acquire that lands AFTER a reservation
    // (or while a subagent keeps the chat occupied) is a held answer with
    // nothing to wait for, not an admission.
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("Task", { subagent_type: "Explore", prompt: "look" }, "toolu_sub1")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    await broker.sendMessage("c1", "go");
    await broker.waitFor("c1", "waiting");
    expect(broker.activeCount()).toBe(1);
    // Holds its slot through the subagent → resolves at once, nothing queued.
    await broker.acquireSlot("c1");
    expect(broker.schedulerSnapshot().queued).toEqual([]);
  });

  it("a timed-out or retired question does not buy the human tier", async () => {
    const gate = deferred();
    let call = 0;
    let decided: Promise<unknown> | undefined;
    const { fn } = makeFakeQuery(async (_prompt, opts) => {
      if (++call === 1) {
        decided = opts?.canUseTool?.("Bash", { command: "ls" }, {} as never);
        return [];
      }
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "go");
    await broker.waitFor("c1", "awaiting-input");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    const requestId = broker.pendingPermissionSnapshot()[0]!.id;
    // No `human` flag: the resolver was reached by a timeout, not a person.
    expect(broker.resolvePermission(requestId, { decision: "deny", message: "timed out" })).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "resume", tier: 2 }]);
    gate.resolve();
    await decided;
  });

  it("stopping a chat releases a resume it was waiting on", async () => {
    const gate = deferred();
    let call = 0;
    const { fn } = makeFakeQuery(async () => {
      if (++call === 1) return [toolUseMsg("mcp__dispatch-github__watch_pr", { pr: 7 }, "t-watch")];
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "watch");
    await broker.waitFor("c1", "waiting");
    const c2running = broker.waitFor("c2", "running");
    await broker.sendMessage("c2", "go");
    await c2running;

    let resumed = false;
    const admitted = broker.acquireSlot("c1").then(() => (resumed = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(resumed).toBe(false);
    // The answer is returning into a torn-down turn: let the handler go.
    await broker.stop("c1");
    await admitted;
    expect(resumed).toBe(true);
    expect(broker.schedulerSnapshot().queued).toEqual([]);
    gate.resolve();
  });
});

describe("SessionBroker — live controls", () => {
  it("applies setMode / setEffort / interrupt to the running query", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("x"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers.length === 1);

    expect(await broker.setMode("c1", "plan")).toBe("plan");
    await broker.setEffort("c1", "max");
    expect(await broker.interrupt("c1")).toBe(true);

    const ctl = controllers[0]!;
    expect(ctl.calls.setPermissionMode).toContain("plan");
    // The live effort lever is the flag-settings layer, NOT a thinking budget.
    expect(ctl.calls.applyFlagSettings).toContainEqual({ effortLevel: "max" });
    expect(ctl.calls.setMaxThinkingTokens).toHaveLength(0);
    expect(ctl.calls.interrupt).toBe(1);

    gate.resolve();
    await broker.waitFor("c1", "idle");
    expect(broker.getSession("c1")?.effort).toBe("max");
  });

  // The DEFAULT harness runs on this legacy in-broker loop, so this is the
  // common Stop, not an edge case.
  it("settles a Stop on the default harness as a stopped turn, not an error", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      // What the Claude SDK reports for an interrupt: a failed turn with no
      // message, which used to render as "Turn ended with an error".
      return [{ ...resultMsg("error_during_execution"), is_error: true, result: undefined }];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "long job");
    await until(() => controllers.length === 1);
    expect(await broker.interrupt("c1")).toBe(true);
    gate.resolve();

    // Idle, not failed: there is no error for the user to clear.
    await broker.waitFor("c1", "idle");
    const rows = await store.readMessages("c1");
    expect(rows.find((r) => r.kind === "result")).toMatchObject({
      subtype: "interrupted",
      isError: false,
    });
    // The attention list is the same claim as the transcript row, so it must
    // not call a stopped turn complete.
    expect(
      events.find((e) => e.type === "attention-add" && e.item.kind === "idle"),
    ).toMatchObject({ item: { summary: "Stopped — awaiting your input" } });
  });

  it("starts the query at the chat's effort as a level, not a thinking budget", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("x"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers.length === 1);

    const ctl = controllers[0]!;
    expect(ctl.options?.effort).toBe("medium");
    expect(ctl.options?.thinking).toBeUndefined();

    gate.resolve();
    await broker.waitFor("c1", "idle");
  });

  // The tri-state pins. A chat row with no `effort`/`modeId`/`model` inherits
  // project → app → built-in AT SESSION BUILD, so a setting changed after the
  // chat was created still reaches its next session — the exact thing the old
  // create-time snapshot could not do.
  describe("inherited posture", () => {
    const unpinned = (): Chat => {
      const c = chatFor("c1");
      delete (c as Partial<Chat>).effort;
      delete (c as Partial<Chat>).modeId;
      return c;
    };

    it("resolves an unpinned chat's effort, mode and model from the app defaults at start", async () => {
      await store.saveSettings({
        theme: "dark",
        defaultModeId: "plan",
        harness: { defaultHarness: "claude", defaults: { claude: { effort: "high", model: "claude-opus-5" } } },
      });
      const gate = deferred();
      const { fn, controllers } = makeFakeQuery(async () => {
        await gate.promise;
        return [assistantText("x"), resultMsg()];
      });
      const broker = makeBroker(fn);
      await store.saveChat(unpinned());
      broker.create(unpinned());

      await broker.sendMessage("c1", "go");
      await until(() => controllers.length === 1);

      const ctl = controllers[0]!;
      expect(ctl.options?.effort).toBe("high");
      expect(ctl.options?.model).toBe("claude-opus-5");
      expect(ctl.options?.permissionMode).toBe("plan");
      gate.resolve();
      await broker.waitFor("c1", "idle");
    });

    // Caught in review: the user row is written BEFORE the session is built,
    // so turn one of an unpinned chat was stamped with `create()`'s placeholder
    // while the session started at the resolved level.
    it("stamps the FIRST user row of a session with the resolved effort, not the placeholder", async () => {
      await store.saveSettings({
        theme: "dark",
        harness: { defaultHarness: "claude", defaults: { claude: { effort: "high" } } },
      });
      const { fn } = makeFakeQuery(async () => [assistantText("x"), resultMsg()]);
      const broker = makeBroker(fn);
      await store.saveChat(unpinned());
      broker.create(unpinned());

      await broker.sendMessage("c1", "go");
      await broker.waitFor("c1", "idle");

      const rows = await store.readMessages("c1");
      const user = rows.find((r) => r.kind === "user");
      expect(user && "effort" in user ? user.effort : undefined).toBe("high");
    });

    it("lets the project manifest's defaults win over the app's", async () => {
      await store.saveSettings({
        theme: "dark",
        defaultModeId: "plan",
        harness: { defaultHarness: "claude", defaults: { claude: { effort: "high" } } },
      });
      const gate = deferred();
      const { fn, controllers } = makeFakeQuery(async () => {
        await gate.promise;
        return [assistantText("x"), resultMsg()];
      });
      const broker = makeBroker(fn, 6, {
        projectConfig: {
          getAgent: () => null,
          getMode: () => null,
          buildInstructionsInjection: () => null,
          getMcpServers: () => ({}),
          getSkills: () => [],
          getDefaults: () => ({ effort: "low", mode: "edit" }),
        },
      });
      await store.saveChat(unpinned());
      broker.create(unpinned());

      await broker.sendMessage("c1", "go");
      await until(() => controllers.length === 1);

      expect(controllers[0]!.options?.effort).toBe("low");
      expect(controllers[0]!.options?.permissionMode).toBe("acceptEdits");
      gate.resolve();
      await broker.waitFor("c1", "idle");
    });

    it("setEffort(null) clears the pin, drops to the inherited level, and persists the absence", async () => {
      await store.saveSettings({
        theme: "dark",
        harness: { defaultHarness: "claude", defaults: { claude: { effort: "xhigh" } } },
      });
      const gate = deferred();
      const { fn, controllers } = makeFakeQuery(async () => {
        await gate.promise;
        return [assistantText("x"), resultMsg()];
      });
      const broker = makeBroker(fn);
      await store.saveChat(chatFor("c1")); // pinned medium
      broker.create(chatFor("c1"));
      await broker.sendMessage("c1", "go");
      await until(() => controllers.length === 1);
      expect(controllers[0]!.options?.effort).toBe("medium");

      await broker.setEffort("c1", null);
      expect(broker.getSession("c1")?.effort).toBe("xhigh");
      expect(controllers[0]!.calls.applyFlagSettings).toContainEqual({ effortLevel: "xhigh" });
      await until(async () => (await store.getChat("c1"))?.effort === undefined);

      gate.resolve();
      await broker.waitFor("c1", "idle");
    });
  });

  it("falls back to the thinking budget when the runtime has no flag-settings control", async () => {
    const gate = deferred();
    const { fn, controllers } = makeFakeQuery(
      async () => {
        await gate.promise;
        return [assistantText("x"), resultMsg()];
      },
      "sess-1",
      { noFlagSettings: true },
    );
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await until(() => controllers.length === 1);

    await broker.setEffort("c1", "max");
    const ctl = controllers[0]!;
    await until(() => ctl.calls.setMaxThinkingTokens.length > 0);
    expect(ctl.calls.setMaxThinkingTokens).toContain(EFFORT_THINKING_TOKENS.max);

    gate.resolve();
    await broker.waitFor("c1", "idle");
  });
});

describe("SessionBroker — teardown hygiene", () => {
  it("settles an intentional legacy abort even after onError clears the runtime first", async () => {
    const entered = deferred();
    const fn: QueryFn = ({ prompt, options }) => {
      const controller = (options as { abortController?: AbortController }).abortController!;
      async function* gen(): AsyncGenerator<unknown, void> {
        yield initMsg("sess-1");
        for await (const _ of prompt as AsyncIterable<unknown>) {
          entered.resolve();
          await new Promise<void>((_resolve, reject) => {
            controller.signal.addEventListener(
              "abort",
              () => reject(new Error("intentional abort")),
              { once: true },
            );
          });
        }
      }
      const g = gen() as unknown as Record<string, unknown>;
      g.interrupt = async () => {};
      g.setPermissionMode = async () => {};
      g.setModel = async () => {};
      g.setMaxThinkingTokens = async () => {};
      g.setMcpPermissionModeOverride = async () => ({});
      return g as unknown as ReturnType<QueryFn>;
    };
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    await broker.sendMessage("c1", "go");
    await entered.promise;
    await broker.stop("c1");

    expect(broker.getStatus("c1")).toBe("done");
    expect(
      events.some((e) => e.type === "attention-add" && e.item.kind === "done"),
    ).toBe(true);
  });

  it("stop() while awaiting a permission clears the card + attention item (deny)", async () => {
    let permResult: Promise<{ behavior: string }> | undefined;
    const { fn } = makeFakeQuery(async (_t, ctl) => {
      // Block the turn on a permission we never answer via resolvePermission.
      permResult = ctl.canUseTool!("Write", { file_path: "a.txt" }, { title: "Write a.txt" }) as Promise<{
        behavior: string;
      }>;
      await permResult;
      return [assistantText("ok"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    await broker.sendMessage("c1", "write");
    const reqId = await reqP;
    expect(broker.getStatus("c1")).toBe("awaiting-input");

    // Stop mid-permission: the promise must deny AND the UI state must clear.
    await broker.stop("c1");

    await expect(permResult).resolves.toMatchObject({ behavior: "deny" });
    expect(
      events.some(
        (e) => e.type === "permission-resolved" && e.requestId === reqId && e.decision === "deny",
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.type === "attention-resolve" && e.id === `att-perm-${reqId}`),
    ).toBe(true);
    // The now-cleared request can't be answered late (map was drained).
    expect(broker.resolvePermission(reqId, { decision: "allow" })).toBe(false);
  });

  it("dispose() does not emit a second 'done' for an already-finished session", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const doneP = broker.waitFor("c1", "done");
    await broker.stop("c1");
    await doneP;

    const doneItems = () =>
      events.filter((e) => e.type === "attention-add" && e.item.kind === "done").length;
    expect(doneItems()).toBe(1);
    // dispose() iterates ALL sessions incl. the finished one — must not re-run onDone.
    await broker.dispose();
    expect(doneItems()).toBe(1);
  });
});

describe("SessionBroker — tool_result images (screenshot-to-UI)", () => {
  // A 1x1 transparent PNG, base64 — stand-in for a screenshot an MCP returns.
  const PNG_1PX =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  it("persists a tool_result image to the chat assets + emits a render event with an ImageRef", async () => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("mcp__claude-in-chrome__computer", { action: "screenshot" }, "tool-1"),
      toolResultImageMsg("tool-1", PNG_1PX),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "take a screenshot");
    await idleP;

    // A `chat-message` render event carrying the tool_result row with an ImageRef.
    const resultEvt = events.find(
      (e): e is Extract<WsServerEvent, { type: "chat-message" }> =>
        e.type === "chat-message" &&
        e.chatId === "c1" &&
        e.message.kind === "tool_result",
    );
    expect(resultEvt).toBeDefined();
    const row = resultEvt!.message;
    if (row.kind !== "tool_result") throw new Error("expected tool_result row");
    expect(row.images).toBeDefined();
    expect(row.images).toHaveLength(1);
    const ref = row.images![0]!;
    expect(ref.mimeType).toBe("image/png");
    expect(ref.path.startsWith("assets/")).toBe(true);

    // The bytes were actually written to the assets store and round-trip.
    const name = ref.path.split("/").pop()!;
    const buf = await store.readChatAsset("c1", name);
    expect(buf).not.toBeNull();
    expect(buf!.equals(Buffer.from(PNG_1PX, "base64"))).toBe(true);

    // The bulky base64 is stripped from the persisted content (lightweight ref).
    const stripped = JSON.stringify(row.content);
    expect(stripped).not.toContain(PNG_1PX);
    expect(stripped).toContain("assets/");

    // The persisted transcript row also carries the ImageRef (survives reload).
    const rows = await store.readMessages("c1");
    const persisted = rows.find((r) => r.kind === "tool_result");
    expect(persisted && "images" in persisted ? persisted.images?.length : 0).toBe(1);
  });

  it.each([
    [
      "a direct Codex MCP image block",
      [{ type: "image", data: PNG_1PX, mimeType: "image/png" }],
    ],
    [
      "a Codex CallToolResult serialized into text",
      [{ type: "text", text: JSON.stringify({ content: [{ type: "image", data: PNG_1PX, mimeType: "image/png" }] }) }],
    ],
  ])("persists %s instead of displaying its base64", async (_label, content) => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("mcp__sim__sim_render", { format: "png" }, "tool-1"),
      toolResultMsg("tool-1", content),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "render the scene");
    await idleP;

    const rows = await store.readMessages("c1");
    const row = rows.find((r) => r.kind === "tool_result");
    if (!row || row.kind !== "tool_result") throw new Error("expected tool_result row");
    expect(row.images).toHaveLength(1);
    expect(row.images![0]!.mimeType).toBe("image/png");
    expect(JSON.stringify(row.content)).not.toContain(PNG_1PX);
  });

  it("leaves an image-free tool_result untouched (no images key)", async () => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("Bash", { command: "ls" }, "tool-1"),
      toolResultMsg("tool-1", "file-a\nfile-b"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "list");
    await idleP;

    const rows = await store.readMessages("c1");
    const row = rows.find((r) => r.kind === "tool_result");
    expect(row && "images" in row ? row.images : undefined).toBeUndefined();
  });
});

describe("SessionBroker — subagent nesting", () => {
  // A subagent (spawned via the Task tool) tags every message it emits with the
  // spawning tool_use id (`parent_tool_use_id`) + its own `subagent_type`.
  function subAssistant(text: string, parentId: string, subagentType: string) {
    return {
      type: "assistant",
      parent_tool_use_id: parentId,
      subagent_type: subagentType,
      uuid: "sa-uuid",
      session_id: "sess-1",
      message: { role: "assistant", content: [{ type: "text", text }] },
    };
  }
  function subToolUse(
    name: string,
    input: Record<string, unknown>,
    id: string,
    parentId: string,
    subagentType: string,
  ) {
    return {
      type: "assistant",
      parent_tool_use_id: parentId,
      subagent_type: subagentType,
      uuid: "st-uuid",
      session_id: "sess-1",
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    };
  }
  function subToolResult(
    toolUseId: string,
    content: unknown,
    parentId: string,
    subagentType: string,
  ) {
    return {
      type: "user",
      parent_tool_use_id: parentId,
      subagent_type: subagentType,
      session_id: "sess-1",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
      },
    };
  }

  it("tags subagent rows with parentToolUseId + subagentType and routes them to the spawning Task", async () => {
    const { fn } = makeFakeQuery((_text) => [
      // The in-chat agent spawns a subagent via the Task tool (top-level).
      toolUseMsg("Task", { subagent_type: "code-reviewer", description: "Review the diff" }, "task-1"),
      // The subagent's own transcript — every row tagged with parent_tool_use_id "task-1".
      subAssistant("Looking at the changes…", "task-1", "code-reviewer"),
      subToolUse("Read", { file_path: "a.ts" }, "sub-tool-1", "task-1", "code-reviewer"),
      subToolResult("sub-tool-1", "file contents", "task-1", "code-reviewer"),
      // The Task tool's own result closes the subagent (top-level, parent null).
      toolResultMsg("task-1", "Review complete."),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "review it");
    await idleP;

    const rows = await store.readMessages("c1");

    // The spawning Task tool_use is a ROOT (no parent) — the nest anchor.
    const task = rows.find((r) => r.kind === "tool_use" && r.name === "Task");
    expect(task && "parentToolUseId" in task ? task.parentToolUseId : "x").toBeFalsy();
    const taskId = task && "toolUseId" in task ? task.toolUseId : "";
    expect(taskId).toBe("task-1");

    // The subagent's assistant row is tagged with the parent + its type.
    const subAsst = rows.find(
      (r) => r.kind === "assistant" && r.text === "Looking at the changes…",
    );
    expect(subAsst && "parentToolUseId" in subAsst ? subAsst.parentToolUseId : null).toBe("task-1");
    expect(subAsst && "subagentType" in subAsst ? subAsst.subagentType : null).toBe("code-reviewer");

    // The subagent's tool_use + tool_result carry the same nesting key.
    const subTool = rows.find((r) => r.kind === "tool_use" && r.name === "Read");
    expect(subTool && "parentToolUseId" in subTool ? subTool.parentToolUseId : null).toBe("task-1");
    expect(subTool && "subagentType" in subTool ? subTool.subagentType : null).toBe("code-reviewer");
    const subRes = rows.find(
      (r) => r.kind === "tool_result" && r.toolUseId === "sub-tool-1",
    );
    expect(subRes && "parentToolUseId" in subRes ? subRes.parentToolUseId : null).toBe("task-1");
    expect(subRes && "subagentType" in subRes ? subRes.subagentType : null).toBe("code-reviewer");

    // The Task's own result is a ROOT (parent null) — it belongs to the parent turn.
    const taskResult = rows.find(
      (r) => r.kind === "tool_result" && r.toolUseId === "task-1",
    );
    expect(taskResult && "parentToolUseId" in taskResult ? taskResult.parentToolUseId : "x").toBeFalsy();

    // Grouping (the client's nest): every row whose parentToolUseId === the Task id
    // is one subagent group; the Task tool_use itself + its result are roots.
    const grouped = rows.filter(
      (r) => "parentToolUseId" in r && r.parentToolUseId === taskId,
    );
    expect(grouped.map((r) => r.kind)).toEqual(["assistant", "tool_use", "tool_result"]);
  });

  it("leaves a top-level (non-subagent) tool_use with a null parentToolUseId", async () => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("Bash", { command: "ls" }, "tool-1"),
      toolResultMsg("tool-1", "ok"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "list");
    await idleP;

    const rows = await store.readMessages("c1");
    const tool = rows.find((r) => r.kind === "tool_use");
    // A plain tool never nests: its parentToolUseId is null (falsy) so it's a root.
    expect(tool && "parentToolUseId" in tool ? tool.parentToolUseId : "x").toBeFalsy();
    const res = rows.find((r) => r.kind === "tool_result");
    expect(res && "subagentType" in res ? res.subagentType : undefined).toBeUndefined();
  });

  it("persists a background task's settle notification as a task_status row", async () => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("Agent", { subagent_type: "Explore", description: "look around" }, "task-1"),
      // The async spawn answers immediately with a launch ack…
      toolResultMsg("task-1", "Async agent launched. agentId: a730258b58505d274"),
      // …and the only word on how it actually went arrives later, out of band.
      {
        type: "system",
        subtype: "task_notification",
        task_id: "a730258b58505d274",
        tool_use_id: "task-1",
        status: "completed",
        output_file: "/tmp/out.jsonl",
        summary: "Mapped the zone system.",
        usage: { total_tokens: 4200, tool_uses: 7, duration_ms: 91000 },
        session_id: "sess-1",
      },
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "explore");
    await idleP;

    const rows = await store.readMessages("c1");
    const row = rows.find((r) => r.kind === "task_status");
    expect(row).toMatchObject({
      kind: "task_status",
      taskId: "a730258b58505d274",
      toolUseId: "task-1",
      status: "completed",
      summary: "Mapped the zone system.",
      totalTokens: 4200,
      toolUses: 7,
      durationMs: 91000,
    });
  });

  it("keeps a failed/stopped verdict as itself and tolerates a missing tool_use_id", async () => {
    const { fn } = makeFakeQuery((_t) => [
      toolUseMsg("Agent", { subagent_type: "Explore" }, "task-1"),
      toolResultMsg("task-1", "Async agent launched. agentId: zzz999888"),
      {
        type: "system",
        subtype: "task_notification",
        task_id: "zzz999888",
        status: "stopped",
        output_file: "/tmp/out.jsonl",
        summary: "Stopped by the user.",
        session_id: "sess-1",
      },
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "explore");
    await idleP;

    const row = (await store.readMessages("c1")).find((r) => r.kind === "task_status");
    expect(row).toMatchObject({ taskId: "zzz999888", status: "stopped" });
    expect(row && "toolUseId" in row ? row.toolUseId : undefined).toBeUndefined();
  });
});

describe("SessionBroker — terminal location choice reaches the prompt", () => {
  it("an UNPINNED chat allowed to choose is told its locations; with no list it is told nothing", async () => {
    const { TerminalBackendRegistry } = await import("./terminal-backends.js");
    const { TerminalService } = await import("./terminal.js");
    const allowed: { app?: string[] } = {};
    const registry = new TerminalBackendRegistry({
      bus,
      chat: async (id) => {
        const c = await store.getChat(id).catch(() => null);
        return c ? { terminalBackend: c.terminalBackend, projectId: c.projectId } : null;
      },
      projectDefault: () => undefined,
      allowedLocations: () => allowed,
    });
    registry.register(
      {
        id: "box",
        label: "Test box",
        shell: "bash",
        spawn: async () => {
          throw new Error("not under test");
        },
        agentNote: () => "BOX NOTE: code syncs before each command.",
      },
      "plug",
    );
    const terminals = new TerminalService({ bus });
    const run = async (chatId: string) => {
      const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
      const broker = makeBroker(fn, 6, { terminals, terminalBackends: registry });
      await store.saveChat(chatFor(chatId, "p1"));
      broker.create(chatFor(chatId, "p1"));
      const idleP = broker.waitFor(chatId, "idle");
      await broker.sendMessage(chatId, "hi");
      await idleP;
      return (controllers[0]!.options as { systemPrompt?: { append?: string } }).systemPrompt?.append ?? "";
    };

    expect(await run("c1")).not.toContain("Where your terminal runs");

    allowed.app = ["local", "box"];
    const append = await run("c2");
    expect(append).toContain("# Where your terminal runs");
    expect(append).toContain("pass `location` the FIRST time");
    expect(append).toContain("- `box` — Test box.");
    expect(append).toContain("BOX NOTE: code syncs before each command.");
    terminals.dispose();
  });

  it("offers `location` when the only other location is offline at session build, and checks each pick live (E29)", async () => {
    const { TerminalBackendRegistry } = await import("./terminal-backends.js");
    const registry = new TerminalBackendRegistry({
      bus,
      chat: async (id) => {
        const c = await store.getChat(id).catch(() => null);
        return c ? { terminalBackend: c.terminalBackend, projectId: c.projectId } : null;
      },
      projectDefault: () => undefined,
      allowedLocations: () => ({ app: ["local", "box"] }),
    });
    registry.register(
      { id: "box", label: "Test box", shell: "bash", spawn: async () => { throw new Error("not under test"); } },
      "plug",
    );
    registry.setStatus("box", { state: "offline", detail: "asleep" });
    // Records what got past the binding's check; nothing here spawns a shell.
    const ran: { name: string; location?: string }[] = [];
    const terminals = {
      run: async (a: { name: string; location?: string }) => {
        ran.push({ name: a.name, ...(a.location ? { location: a.location } : {}) });
        return { output: "ok", exitCode: 0, cwd: "/w" };
      },
      tail: async () => ({ output: "", found: false }),
      catalog: () => [],
      killChat: () => {},
    };
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn, 6, { terminals: terminals as never, terminalBackends: registry });
    await store.saveChat(chatFor("c9", "p1"));
    broker.create(chatFor("c9", "p1"));
    const idleP = broker.waitFor("c9", "idle");
    await broker.sendMessage("c9", "hi");
    await idleP;

    const ctx = (
      broker as unknown as { sessions: Map<string, { managerMcp?: { context: ManagerMcpContext } }> }
    ).sessions.get("c9")!.managerMcp!.context;
    expect(ctx.terminals?.locations?.map((o) => o.id)).toEqual(["local", "box"]);
    expect(Object.keys(createManagerTools(ctx).terminal.inputSchema)).toContain("location");
    const append =
      (controllers[0]!.options as { systemPrompt?: { append?: string } }).systemPrompt?.append ?? "";
    expect(append).toContain("- `box` — Test box. UNAVAILABLE right now: Test box is offline (asleep).");

    const asleep = await ctx.terminals!.run({ name: "b", command: "make", location: "box" });
    expect(asleep.error).toMatch(/"box" is allowed but not available right now — Test box is offline \(asleep\)/);
    expect(ran).toEqual([]);
    registry.setStatus("box", { state: "online" });
    expect((await ctx.terminals!.run({ name: "b", command: "make", location: "box" })).error).toBeUndefined();
    expect(ran).toEqual([{ name: "b", location: "box" }]);
  });
});

describe("SessionBroker — project memory injection", () => {
  /** Build a broker wired to a MemoryService (kept out of the shared makeBroker). */
  function makeMemoryBroker(fn: QueryFn, memory: MemoryService): SessionBroker {
    let idc = 0;
    let clock = 1000;
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      memory,
      deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    });
    brokers.push(broker);
    return broker;
  }

  it("injects the project's memory index (index + descriptions) into the system prompt append", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const memory = new MemoryService({ store, bus });
    await memory.write("p1", {
      name: "deploy-runbook",
      description: "how we ship to prod",
      type: "project",
      body: "run pnpm ship, the bot merges",
    });
    const broker = makeMemoryBroker(fn, memory);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as { systemPrompt?: { append?: string } };
    expect(opts.systemPrompt?.append).toBeDefined();
    const append = opts.systemPrompt!.append!;
    expect(append).toContain("Project memory");
    expect(append).toContain("deploy-runbook");
    expect(append).toContain("how we ship to prod");
    // Bounded — the full body is not injected.
    expect(append).not.toContain("the bot merges");
  });

  it("injects house rules ahead of memory, and no longer injects a rule memory's body", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const memory = new MemoryService({ store, bus });
    await memory.write("p1", {
      name: "be-terse",
      description: "keep peer messages short",
      type: "feedback",
      body: "FEEDBACK BODY must stay out of the prompt",
    });
    const houseRules = new HouseRulesService({
      globalRoot: join(dir, "global"),
      projectDir: (id) => join(dir, "house", id),
    });
    await houseRules.write("global", "GLOBAL RULE: ask before upgrading stable.");
    await houseRules.write("project", "PROJECT RULE: ship through a PR.", "p1");
    const broker = makeBroker(fn, 6, { memory, houseRules });
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as { systemPrompt?: { append?: string } };
    const append = opts.systemPrompt?.append ?? "";
    expect(append).toContain("## House rules");
    expect(append).toContain("GLOBAL RULE: ask before upgrading stable.");
    expect(append).toContain("PROJECT RULE: ship through a PR.");
    expect(append.indexOf("## House rules")).toBeLessThan(append.indexOf("Project memory"));
    expect(append).toContain("be-terse");
    expect(append).not.toContain("FEEDBACK BODY must stay out of the prompt");
  });

  it("discloses the whole system-prompt append on the session's init row, once", async () => {
    // House rules, instructions, the MCP map… all enter through the SYSTEM
    // PROMPT, built once per session — so they are disclosed on the init row,
    // never as a per-turn part that would misreport what turn two carried.
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const houseRules = new HouseRulesService({
      globalRoot: join(dir, "global"),
      projectDir: (id) => join(dir, "house", id),
    });
    await houseRules.write("global", "GLOBAL RULE: ask before upgrading stable.");
    await houseRules.write("project", "PROJECT RULE: ship through a PR.", "p1");
    const broker = makeBroker(fn, 6, { houseRules });
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    await broker.sendMessage("c1", "hi");
    await broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "again");
    await broker.waitFor("c1", "idle");

    const rows = await store.readMessages("c1");
    // Not on the user rows any more — a plain typed message stays partless.
    for (const r of rows.filter((r) => r.kind === "user")) {
      expect((r as { parts?: unknown }).parts).toBeUndefined();
    }
    const inits = rows.filter((r) => r.kind === "system" && r.subtype === "init");
    expect(inits).toHaveLength(1);
    const sent = readSentContext((inits[0] as { data?: unknown }).data)!;
    const rules = sent.sections.find((s) => s.id === "house-rules")!;
    expect(rules.label).toBe("House rules — global + project");
    expect(rules.text).toContain("PROJECT RULE: ship through a PR.");
    // Every section is a verbatim slice of what was actually sent, in order —
    // the disclosure and the prompt are the same text, not two renderings.
    const append =
      (controllers[0]!.options as { systemPrompt?: { append?: string } }).systemPrompt?.append ?? "";
    expect(sent.sections.filter((s) => s.id !== "agent").map((s) => s.text).join("\n\n")).toBe(
      append,
    );
    expect(sent.sections[0]!.id).toBe("mcp-map");
    for (const s of sent.sections) expect(s.chars).toBe(s.text.length);
    expect(sent.mcpServers.some((m) => m.origin === "dispatch")).toBe(true);
  });

  it("points a restarted session at the earlier init row when its prompt is unchanged", async () => {
    // The idle sweep stops and resumes sessions all day; each resume rebuilds an
    // identical prompt, and the transcript is append-only.
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const houseRules = new HouseRulesService({
      globalRoot: join(dir, "global"),
      projectDir: (id) => join(dir, "house", id),
    });
    await houseRules.write("global", "GLOBAL RULE: ask before upgrading stable.");
    const broker = makeBroker(fn, 6, { houseRules });
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    await broker.sendMessage("c1", "hi");
    await broker.waitFor("c1", "idle");
    await broker.stop("c1");
    await broker.sendMessage("c1", "again");
    await broker.waitFor("c1", "idle");

    const inits = (await store.readMessages("c1")).filter(
      (r) => r.kind === "system" && r.subtype === "init",
    );
    expect(inits).toHaveLength(2);
    const first = readSentContext((inits[0] as { data?: unknown }).data)!;
    const second = readSentContext((inits[1] as { data?: unknown }).data)!;
    expect(first.sameAs).toBeUndefined();
    expect(first.sections.some((s) => s.text.includes("GLOBAL RULE"))).toBe(true);
    expect(second.sameAs).toBe(inits[0]!.id);
    // Labels and sizes still there for the card; no second copy of the text.
    expect(second.sections.map((s) => s.label)).toEqual(first.sections.map((s) => s.label));
    expect(second.sections.every((s) => s.text === "" && s.chars > 0)).toBe(true);
  });

  it("discloses a peer message's attribution reminder as a context part", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    // Image-only (empty text): the text part must survive, or the row loses the
    // sender card it is drawn from.
    await broker.sendMessage("c1", "", { peer: { chatId: "c9", title: "Other chat" } });
    await broker.waitFor("c1", "idle");

    const user = (await store.readMessages("c1")).find((r) => r.kind === "user") as {
      parts?: { kind: string; label?: string; text: string }[];
    };
    expect(user.parts?.[0]).toMatchObject({ kind: "text", text: "" });
    const ctx = user.parts?.find((p) => p.kind === "context");
    expect(ctx?.label).toBe("Sender attribution — another chat");
    expect(ctx?.text).toContain("ANOTHER CHAT");
  });

  it("injects nothing for a project with no memories", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const memory = new MemoryService({ store, bus });
    const broker = makeMemoryBroker(fn, memory);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    // No mode instructions + no memories → the append is JUST the always-on
    // MCP capability map, with no injected memory section.
    const opts = controllers[0]!.options as { systemPrompt?: { append?: string } };
    const append = opts.systemPrompt?.append ?? "";
    expect(append).toContain("# Injected MCPs");
    expect(append).not.toContain("Project memory");
  });

  it("auto-surfaces a relevant memory body into the SDK message (not the transcript), once per session", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const memory = new MemoryService({ store, bus });
    await memory.write("p1", {
      name: "deploy-runbook",
      description: "how we ship to prod",
      type: "project",
      body: "run pnpm ship, the bot merges",
    });
    const broker = makeMemoryBroker(fn, memory);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    // Capture the visible transcript rows for user turns.
    const userTexts: string[] = [];
    const off = bus.subscribe((e) => {
      if (e.type === "chat-message" && e.message.kind === "user") userTexts.push(e.message.text ?? "");
    });

    const idle1 = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "how do we deploy to prod?");
    await idle1;

    // The SDK saw the full memory body prepended as a system-reminder…
    expect(controllers[0]!.pushed[0]).toContain("<system-reminder>");
    expect(controllers[0]!.pushed[0]).toContain("run pnpm ship, the bot merges");
    expect(controllers[0]!.pushed[0]).toContain("how do we deploy to prod?");
    // …but the visible transcript row is just the user's text.
    expect(userTexts[0]).toBe("how do we deploy to prod?");
    expect(userTexts[0]).not.toContain("system-reminder");

    // Same memory, second matching turn → not pushed again (once per session).
    const idle2 = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "remind me how to deploy?");
    await idle2;
    expect(controllers[0]!.pushed[1]).not.toContain("run pnpm ship, the bot merges");
    off();
  });

  it("puts the SENDING CHAT and the askId into the SDK message, not just the row", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const userRows: { text?: string; origin?: string; peer?: unknown }[] = [];
    const off = bus.subscribe((e) => {
      if (e.type === "chat-message" && e.message.kind === "user") userRows.push(e.message);
    });

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "is it merged?", {
      peer: { chatId: "lead", title: "Team lead", projectId: "p1", askId: "ask_42" },
    });
    await idle;

    // THE POINT OF THIS TEST. The receiving session never sees the transcript
    // row, so attribution that lives only on the row reaches the human and not
    // the model — and `chat_ask` then cannot work at all, because the asked
    // chat has no askId to hand `chat_reply` and every ask runs to its timeout.
    const prompt = controllers[0]!.pushed[0]!;
    expect(prompt).toContain("<system-reminder>");
    expect(prompt).toContain("ANOTHER CHAT");
    expect(prompt).toContain("Team lead");
    expect(prompt).toContain("chat_reply");
    expect(prompt).toContain("ask_42");
    expect(prompt).toContain("is it merged?");

    // …and the visible row keeps just the text, with the peer as structured
    // data for the renderer rather than words in the message body.
    expect(userRows[0]!.text).toBe("is it merged?");
    expect(userRows[0]!.text).not.toContain("system-reminder");
    expect(userRows[0]!.origin).toBe("peer");
    expect(userRows[0]!.peer).toMatchObject({ chatId: "lead", askId: "ask_42" });
    off();
  });

  it("omits the reply instruction for a plain send, which has no ask to answer", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "rebase first", {
      peer: { chatId: "lead", title: "Team lead", projectId: "p1" },
    });
    await idle;

    const prompt = controllers[0]!.pushed[0]!;
    expect(prompt).toContain("ANOTHER CHAT");
    // Nothing is waiting on an answer, so telling it to call `chat_reply` would
    // send it looking for an askId that does not exist.
    expect(prompt).not.toContain("chat_reply");
  });

  it("leaves an ordinary human turn completely unstamped", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const userRows: { origin?: string; peer?: unknown }[] = [];
    const off = bus.subscribe((e) => {
      if (e.type === "chat-message" && e.message.kind === "user") userRows.push(e.message);
    });

    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    // Absence means human. Backfilling `origin: "human"` would be a wide diff
    // for no behaviour, and every row already on disk omits it.
    expect(controllers[0]!.pushed[0]).toBe("hello");
    expect(userRows[0]!.origin).toBeUndefined();
    expect(userRows[0]!.peer).toBeUndefined();
    off();
  });
});

describe("SessionBroker — config-sourced instructions / agents / modes", () => {
  /** Write a file under a repo's `.dispatch/` dir (creating parents). */
  async function writeConfig(repoDir: string, rel: string, body: string): Promise<void> {
    const abs = join(repoDir, ".dispatch", rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, body, "utf8");
  }

  /**
   * Seed a managed repo with an instruction file + agent + mode, register a
   * project pointing at it, and return a loaded ProjectConfigService.
   */
  async function loadedConfig(): Promise<ProjectConfigService> {
    const repoDir = await mkdtemp(join(tmpdir(), "cm-broker-repo-"));
    tempDirs.push(repoDir);
    const project: Project = {
      id: "p1",
      name: "Seed",
      repoPath: repoDir,
      worktreeRoot: join(repoDir, "..", "wt"),
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await writeConfig(
      repoDir,
      "project.yaml",
      ["name: Configured", "instructions:", "  - file: instructions/house.md"].join("\n"),
    );
    await writeConfig(repoDir, "instructions/house.md", "Always run pnpm lint before shipping.");
    await writeConfig(
      repoDir,
      "agents/builder.md",
      ["---", "name: Builder", "permissionMode: plan", "---", "You are the CONFIG builder."].join("\n"),
    );
    // A second agent that pins its OWN reasoning effort — the frontmatter form
    // of `AgentDefinition.effort`.
    await writeConfig(
      repoDir,
      "agents/deep.md",
      ["---", "name: Deep", "effort: xhigh", "---", "Think hard."].join("\n"),
    );
    await writeConfig(repoDir, "modes/careful.yaml", ["name: Careful", "permissionMode: plan"].join("\n"));
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("p1");
    return svc;
  }

  function makeConfigBroker(fn: QueryFn, projectConfig: ProjectConfigService): SessionBroker {
    let idc = 0;
    let clock = 1000;
    const broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      projectConfig,
      deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    });
    brokers.push(broker);
    return broker;
  }

  it("injects the project's authored instructions into the systemPrompt append", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const svc = await loadedConfig();
    const broker = makeConfigBroker(fn, svc);
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as { systemPrompt?: { append?: string } };
    const append = opts.systemPrompt?.append ?? "";
    expect(append).toContain("Project instructions");
    expect(append).toContain("Always run pnpm lint before shipping.");
  });

  it("uses config-sourced agent + mode, winning over identically-id'd .data entries", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const svc = await loadedConfig();
    // A colliding `.data` agent + mode with the SAME ids but different content —
    // the config (source of truth) must win.
    await store.saveAgent({
      id: "builder",
      name: "Store Builder",
      instructions: "You are the STORE builder.",
      permissionMode: "default",
      effort: undefined,
      scope: "global",
    });
    await store.saveMode({ id: "careful", name: "Store Careful", permissionMode: "acceptEdits", scope: "global" });

    const broker = makeConfigBroker(fn, svc);
    const chat = { ...chatFor("c1", "p1"), modeId: "careful", agentId: "builder" };
    await store.saveChat(chat);
    broker.create(chat);

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as {
      permissionMode?: string;
      agent?: string;
      agents?: Record<string, { prompt?: string; permissionMode?: string }>;
    };
    // Mode: the config "careful" (plan) wins over the store's acceptEdits.
    expect(opts.permissionMode).toBe("plan");
    // Agent: the config builder prompt wins over the store's.
    expect(opts.agent).toBe("builder");
    expect(opts.agents?.builder?.prompt).toBe("You are the CONFIG builder.");
    expect(opts.agents?.builder?.permissionMode).toBe("plan");
  });

  it.each([
    ["mode", { modeId: "audit" }, "getMode", 'The mode "audit" could not be read'],
    ["agent", { agentId: "limited" }, "getAgent", 'The agent "limited" could not be read'],
  ] as const)("starts no session when the chat's %s cannot be read, and runs it once it can", async (_what, pin, read, message) => {
    // It used to start as if the chat had none, which drops the tools it denies.
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    const chat = { ...chatFor("c1", "p1"), ...pin };
    await store.saveChat(chat);
    await store.saveMode({ id: "audit", name: "Audit", permissionMode: "plan", scope: "global", disallowedTools: ["Bash"] });
    broker.create(chat);
    const spy = vi.spyOn(store, read).mockRejectedValue(new Error("EBUSY"));
    const failed = broker.waitFor("c1", "error");
    await broker.sendMessage("c1", "hi");
    await failed;
    expect(controllers).toHaveLength(0);
    await vi.waitFor(async () =>
      expect(JSON.stringify(await store.readMessages("c1"))).toContain(message.replaceAll('"', '\\"')),
    );

    spy.mockRestore();
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "again");
    await idle;
    expect(controllers).toHaveLength(1);
  });

  it("does not switch into a mode it cannot read", async () => {
    const broker = makeBroker(makeFakeQuery(() => []).fn);
    const chat = { ...chatFor("c1", "p1"), modeId: "plan" };
    await store.saveChat(chat);
    broker.create(chat);
    const spy = vi.spyOn(store, "getMode").mockImplementation(async (id) => {
      if (id === "audit") throw new Error("EBUSY");
      return null;
    });
    await expect(broker.setMode("c1", "audit")).rejects.toThrow(/could not be read/);
    expect((await store.getChat("c1"))?.modeId).toBe("plan");
    spy.mockRestore();
  });

  it("keeps the chat's own mode when the one it would inherit cannot be read", async () => {
    await store.saveSettings({ ...(await store.getSettings()), defaultModeId: "audit" });
    await store.saveMode({ id: "audit", name: "Audit", permissionMode: "plan", scope: "global" });
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    const chat = { ...chatFor("c1", "p1"), modeId: "acceptEdits" };
    await store.saveChat(chat);
    broker.create(chat);
    const spy = vi.spyOn(store, "getMode").mockRejectedValue(new Error("EBUSY"));
    await expect(broker.setMode("c1", null)).rejects.toThrow(/could not be read/);
    spy.mockRestore();
    // Still pinned, in the live session too: the next turn runs under the old mode.
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idle;
    expect((controllers[0]!.options as { permissionMode?: string }).permissionMode).toBe("acceptEdits");
    expect(await broker.setMode("c1", null)).toBe("plan");
  });

  it("starts a chat whose mode is not an id at all, as it always has", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    const chat = { ...chatFor("c1", "p1"), modeId: "Read Only", agentId: "My Agent" };
    await store.saveChat(chat);
    broker.create(chat);
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idle;
    expect(controllers).toHaveLength(1);
  });

  it("keeps a provider handoff pending when the conversation to hand over cannot be read", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    const chat = { ...chatFor("c1", "p1"), harnessHandoff: { from: "codex", to: "claude", at: 9e12 } } as Chat;
    await store.saveChat(chat);
    broker.create(chat);
    const spy = vi.spyOn(store, "readMessages").mockRejectedValueOnce(new Error("EBUSY"));
    const failed = broker.waitFor("c1", "error");
    await broker.sendMessage("c1", "carry on");
    await failed;
    expect(spy).toHaveBeenCalled();
    expect(controllers).toHaveLength(0);
    expect((await store.getChat("c1"))?.harnessHandoff).toMatchObject({ from: "codex" });
  });

  it("passes an agent's pinned effort to its AgentDefinition and onto its rows", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const svc = await loadedConfig();
    const broker = makeConfigBroker(fn, svc);
    const chat = { ...chatFor("c1", "p1"), agentId: "deep" };
    await store.saveChat(chat);
    broker.create(chat);

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as {
      effort?: string;
      agents?: Record<string, { effort?: string }>;
    };
    // The SESSION still runs at the chat's level — that is what an un-pinned
    // subagent inherits — while the agent itself is pinned higher.
    expect(opts.effort).toBe("medium");
    expect(opts.agents?.deep?.effort).toBe("xhigh");

    // …and the main loop's rows report the pinned level, not the chat's.
    const rows = await store.readMessages("c1");
    const asst = rows.find((r) => r.kind === "assistant");
    expect(asst && "effort" in asst ? asst.effort : undefined).toBe("xhigh");
  });

  it("leaves an agent without a pinned effort inheriting the chat's", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const svc = await loadedConfig();
    const broker = makeConfigBroker(fn, svc);
    const chat = { ...chatFor("c1", "p1"), agentId: "builder" };
    await store.saveChat(chat);
    broker.create(chat);

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as { agents?: Record<string, { effort?: string }> };
    expect(opts.agents?.builder?.effort).toBe("medium");
  });

  it("injects nothing for a project without a .dispatch/ config", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const svc = await loadedConfig();
    const broker = makeConfigBroker(fn, svc);
    // Chat on a DIFFERENT project that has no loaded config.
    await store.saveChat(chatFor("c2", "no-config"));
    broker.create(chatFor("c2", "no-config"));

    const idleP = broker.waitFor("c2", "idle");
    await broker.sendMessage("c2", "hi");
    await idleP;

    // The always-on MCP capability map is still injected; only the
    // config-sourced instructions are absent for a project with no config.
    const opts = controllers[0]!.options as { systemPrompt?: { append?: string } };
    const append = opts.systemPrompt?.append ?? "";
    expect(append).toContain("# Injected MCPs");
    expect(append).not.toContain("Project instructions");
  });

  it("merges the config's external MCP servers into the session alongside Dispatch's own", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    // A managed repo whose `.dispatch/` declares an external MCP server.
    const repoDir = await mkdtemp(join(tmpdir(), "cm-broker-mcp-"));
    tempDirs.push(repoDir);
    const project: Project = {
      id: "pm",
      name: "Seed",
      repoPath: repoDir,
      worktreeRoot: join(repoDir, "..", "wt"),
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await writeConfig(
      repoDir,
      "project.yaml",
      [
        "name: Configured",
        "mcpServers:",
        "  - name: claude-in-chrome",
        "    transport: { type: sse, url: 'http://127.0.0.1:9999/sse' }",
      ].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("pm");
    const broker = makeConfigBroker(fn, svc);

    await store.saveChat(chatFor("c1", "pm"));
    // Pass a project record WITHOUT mcpServers so the only source of the external
    // server is the `.dispatch/` config (via projectConfig.getMcpServers).
    broker.create(chatFor("c1", "pm"), { ...project, mcpServers: undefined });

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as {
      mcpServers?: Record<string, unknown>;
      systemPrompt?: { append?: string };
    };
    expect(opts.mcpServers).toBeDefined();
    // Dispatch's own category servers are always present (never clobbered)…
    expect(Object.keys(opts.mcpServers!).filter((n) => n.startsWith("dispatch-")).length)
      .toBeGreaterThan(0);
    // …and the config-declared external server passes through for the agent.
    expect(opts.mcpServers!["claude-in-chrome"]).toMatchObject({
      url: "http://127.0.0.1:9999/sse",
    });
    expect(opts.systemPrompt?.append).toContain(
      "Project: `claude-in-chrome` — project-specific integrations.",
    );
    // The disclosure names the server and how it connects — and nothing of its
    // config: by the time options are built, URLs, headers and env carry
    // expanded secrets, and the init row is persisted and broadcast.
    const init = (await store.readMessages("c1")).find(
      (r) => r.kind === "system" && r.subtype === "init",
    ) as { data?: unknown };
    const sent = readSentContext(init.data)!;
    expect(sent.mcpServers.find((s) => s.name === "claude-in-chrome")).toMatchObject({
      origin: "project",
      transport: "sse",
    });
    expect(JSON.stringify(sent)).not.toContain("127.0.0.1:9999");
  });

  it("materializes a `.dispatch/skills/` skill into the session cwd + enables skills:'all'", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const repoDir = await mkdtemp(join(tmpdir(), "cm-broker-skill-"));
    tempDirs.push(repoDir);
    const project: Project = {
      id: "ps",
      name: "Seed",
      repoPath: repoDir,
      worktreeRoot: join(repoDir, "..", "wt"),
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await writeConfig(repoDir, "project.yaml", "name: Configured");
    // A skill authored ONLY in `.dispatch/skills/` (the repo has no
    // `.claude/skills/<name>` of its own).
    await writeConfig(
      repoDir,
      "skills/sprite-gen/SKILL.md",
      ["---", "name: Sprite Gen", "description: make sprites", "---", "Do the sprites."].join("\n"),
    );
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("ps");
    const broker = makeConfigBroker(fn, svc);

    await store.saveChat(chatFor("c1", "ps"));
    broker.create(chatFor("c1", "ps"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    // The SDK is told to enable every discovered skill…
    const opts = controllers[0]!.options as { skills?: unknown; cwd?: string };
    expect(opts.skills).toBe("all");
    // …and the config skill was materialized into the effective `<cwd>/.claude/skills/`
    // so the SDK (settingSources project/local) discovers it.
    const materialized = join(repoDir, ".claude", "skills", "sprite-gen", "SKILL.md");
    expect(existsSync(materialized)).toBe(true);
    expect(await readFile(materialized, "utf8")).toContain("Do the sprites.");
  });

  it("materializes the manager's bundled skills even when the project authors none", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const repoDir = await mkdtemp(join(tmpdir(), "cm-broker-skill2-"));
    tempDirs.push(repoDir);
    const project: Project = {
      id: "pn",
      name: "Seed",
      repoPath: repoDir,
      worktreeRoot: join(repoDir, "..", "wt"),
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await writeConfig(repoDir, "project.yaml", "name: Configured");
    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("pn");
    const broker = makeConfigBroker(fn, svc);

    await store.saveChat(chatFor("c1", "pn"));
    broker.create(chatFor("c1", "pn"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    // The manager ships its own skills (how MCP config works here, etc.), so a
    // project with no authored skills still gets them — and still enables skills.
    const opts = controllers[0]!.options as { skills?: unknown };
    expect(opts.skills).toBe("all");
    expect(existsSync(join(repoDir, ".claude", "skills", "mcp-setup", "SKILL.md"))).toBe(true);
  });

  it("never clobbers a repo's own `.claude/skills/<name>` with a bundled skill", async () => {
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const repoDir = await mkdtemp(join(tmpdir(), "cm-broker-skill3-"));
    tempDirs.push(repoDir);
    const project: Project = {
      id: "po",
      name: "Override",
      repoPath: repoDir,
      worktreeRoot: join(repoDir, "..", "wt"),
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await writeConfig(repoDir, "project.yaml", "name: Configured");

    // The repo ships its OWN mcp-setup skill — it must win over the bundled one,
    // and must survive session teardown (only dirs WE created are cleaned up).
    const own = join(repoDir, ".claude", "skills", "mcp-setup");
    await mkdir(own, { recursive: true });
    await writeFile(join(own, "SKILL.md"), "# our own house rules", "utf8");

    const svc = new ProjectConfigService({ store, bus });
    await svc.reload("po");
    const broker = makeConfigBroker(fn, svc);

    await store.saveChat(chatFor("c1", "po"));
    broker.create(chatFor("c1", "po"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    expect(await readFile(join(own, "SKILL.md"), "utf8")).toBe("# our own house rules");
  });
});

describe("SessionBroker — MCP passthrough", () => {
  it("merges a project's configured MCP servers into the session alongside Dispatch's own", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn);
    const project = {
      id: "p1",
      name: "Proj",
      repoPath: dir,
      worktreeRoot: dir,
      mcpServers: {
        "claude-in-chrome": { type: "sse", url: "http://127.0.0.1:9999/sse" },
      },
      subApps: [],
      createdAt: 1,
    };
    await store.saveProject(project);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"), project);

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = controllers[0]!.options as { mcpServers?: Record<string, unknown> };
    expect(opts.mcpServers).toBeDefined();
    // Dispatch's own category servers are preserved (not clobbered)…
    expect(Object.keys(opts.mcpServers!).filter((n) => n.startsWith("dispatch-")).length)
      .toBeGreaterThan(0);
    // …and the project's MCP server passes through for the agent to use.
    expect(opts.mcpServers!["claude-in-chrome"]).toMatchObject({
      url: "http://127.0.0.1:9999/sse",
    });
  });
});

describe("SessionBroker — effort on the transcript", () => {
  /** The observer hook the broker registers for every tool (no matcher). */
  function effortHook(ctl: FakeCtl) {
    const pre = (
      ctl.options?.hooks as
        | { PreToolUse?: { matcher?: string; hooks: ((i: unknown) => Promise<unknown>)[] }[] }
        | undefined
    )?.PreToolUse;
    const entry = pre?.find((e) => e.matcher === undefined);
    return entry!.hooks[0]!;
  }

  it("stamps the chat's effort on main-loop and subagent rows", async () => {
    const { fn } = makeFakeQuery((_t) => [
      assistantText("thinking about it"),
      toolUseMsg("Bash", { command: "ls" }, "tool-1"),
      toolResultMsg("tool-1", "ok"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const rows = await store.readMessages("c1");
    const asst = rows.find((r) => r.kind === "assistant");
    const tool = rows.find((r) => r.kind === "tool_use");
    expect(asst && "effort" in asst ? asst.effort : undefined).toBe("medium");
    expect(tool && "effort" in tool ? tool.effort : undefined).toBe("medium");
  });

  it("prefers the level a hook observed, per thread", async () => {
    // Turn 1 establishes the threads (a subagent tool call under Task "task-1");
    // the hooks then report what each thread REALLY ran at; turn 2's rows must
    // carry those levels rather than the chat's pick.
    const { fn, controllers } = makeFakeQuery((text) =>
      text === "go"
        ? [
            toolUseMsg("Task", { subagent_type: "Explore", description: "look" }, "task-1"),
            {
              type: "assistant",
              parent_tool_use_id: "task-1",
              subagent_type: "Explore",
              session_id: "sess-1",
              message: {
                role: "assistant",
                content: [
                  { type: "tool_use", id: "sub-tool-1", name: "Read", input: { file_path: "a" } },
                ],
              },
            },
            resultMsg(),
          ]
        : [
            assistantText("main again"),
            {
              type: "assistant",
              parent_tool_use_id: "task-1",
              subagent_type: "Explore",
              session_id: "sess-1",
              message: { role: "assistant", content: [{ type: "text", text: "sub again" }] },
            },
            resultMsg(),
          ],
    );
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    let idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hook = effortHook(controllers[0]!);
    // Main loop: no agent_id. Subagent: agent_id + the tool call it is gating.
    await hook({ tool_use_id: "tool-x", effort: { level: "xhigh" } });
    await hook({ agent_id: "a1", tool_use_id: "sub-tool-1", effort: { level: "low" } });

    idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "again");
    await idleP;

    const rows = await store.readMessages("c1");
    const main = rows.filter((r) => r.kind === "assistant" && !r.parentToolUseId).pop();
    const sub = rows.filter((r) => r.kind === "assistant" && r.parentToolUseId === "task-1").pop();
    expect(main && "effort" in main ? main.effort : undefined).toBe("xhigh");
    expect(sub && "effort" in sub ? sub.effort : undefined).toBe("low");
  });

  it("ignores a hook it cannot attribute to a thread", async () => {
    const { fn, controllers } = makeFakeQuery((_t) => [assistantText("hi"), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    let idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    // A subagent call whose tool id we never saw: nothing to key it to, so the
    // main loop must NOT inherit it.
    const hook = effortHook(controllers[0]!);
    await hook({ agent_id: "a1", tool_use_id: "unknown-tool", effort: { level: "low" } });

    idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "again");
    await idleP;

    const rows = await store.readMessages("c1");
    const main = rows.filter((r) => r.kind === "assistant").pop();
    expect(main && "effort" in main ? main.effort : undefined).toBe("medium");
  });
});

describe("SessionBroker — the wrong-worktree guard", () => {
  /**
   * The cwd guard lives in the composed tool guard, which is the SECOND
   * unmatched PreToolUse entry the broker registers (the effort observer is
   * the first). Both are unmatched because both have to see every call, not
   * just the ones they act on.
   *
   * Taken by that INDEX rather than as the last unmatched entry, which is
   * what this did and is not the same thing. It was only ever equivalent
   * because the entries that follow — the background-shell and worktree
   * guards — are conditional on services this suite does not wire. The first
   * unconditional hook appended after the cwd guard silently stole the
   * selection and the expected denial vanished, with the test still passing
   * its earlier assertions.
   */
  function cwdHook(ctl: FakeCtl) {
    const pre = (
      ctl.options?.hooks as
        | {
            PreToolUse?: {
              matcher?: string;
              hooks: ((i: unknown) => Promise<Record<string, unknown>>)[];
            }[];
          }
        | undefined
    )?.PreToolUse;
    const unmatched = pre!.filter((e) => e.matcher === undefined);
    return unmatched[1]!.hooks[0]!;
  }

  /** Every unmatched PreToolUse hook, for the assertions about what is installed. */
  function unmatchedHooks(ctl: FakeCtl) {
    const pre = (
      ctl.options?.hooks as
        | { PreToolUse?: { matcher?: string; hooks: unknown[] }[] }
        | undefined
    )?.PreToolUse;
    return (pre ?? []).filter((e) => e.matcher === undefined);
  }

  /** Two sibling worktrees on disk, as in the 2026-08-07 incident. */
  async function twoWorktrees(): Promise<{ home: string; other: string }> {
    const base = await mkdtemp(join(tmpdir(), "cm-wt-"));
    tempDirs.push(base);
    const home = join(base, "dispatch-config-subapps");
    const other = join(base, "agent-ae028addf8d56daf9");
    for (const wt of [home, other]) {
      await mkdir(wt, { recursive: true });
      // A linked worktree's `.git` is a FILE — what makes it its own root.
      await writeFile(join(wt, ".git"), `gitdir: ${join(base, ".bare", "worktrees", "x")}`);
    }
    return { home, other };
  }

  /** Spawn a subagent ("task-1") that makes one tool call, so threads correlate. */
  const spawnScript = (_t: string) => [
    toolUseMsg("Task", { subagent_type: "general-purpose", description: "work" }, "task-1"),
    {
      type: "assistant",
      parent_tool_use_id: "task-1",
      subagent_type: "general-purpose",
      session_id: "sess-1",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "sub-1", name: "Edit", input: { file_path: "a" } }],
      },
    },
    resultMsg(),
  ];

  it("hands a Claude chat the mode tool policy as an unconditional PreToolUse veto", async () => {
    // The spec's `toolGuard` reaches the SDK as a PreToolUse hook the Claude
    // adapter installs, and that hook is the only unconditional veto a Claude
    // chat has for a denied tool. An unmatched entry that denies a tool the
    // mode forbids has to be there, or the posture is only the SDK's advisory
    // `disallowedTools`.
    const { fn, controllers } = makeFakeQuery(spawnScript);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hooks = unmatchedHooks(controllers[0]!).flatMap((e) => e.hooks);
    const verdicts = await Promise.all(
      hooks.map(async (h) =>
        ((await (h as (i: unknown) => Promise<Record<string, unknown>>)({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__dispatch-workspace__worktree",
          tool_input: { action: "create" },
        })) ?? {}) as { hookSpecificOutput?: { permissionDecision?: string } },
      ),
    );
    // This chat is in a normal mode with no denylist, so nothing refuses yet…
    expect(verdicts.some((v) => v.hookSpecificOutput?.permissionDecision === "deny")).toBe(
      false,
    );

    // …but give the live session a policy and the very next call is refused,
    // which is also what makes a live `setMode` land without a restart.
    const session = broker.getSession("c1") as unknown as {
      deniedTools?: string[];
      modeName?: string;
    };
    (broker as unknown as { sessions: Map<string, typeof session> }).sessions.get(
      "c1",
    )!.deniedTools = ["mcp__dispatch-workspace__worktree"];
    const after = await Promise.all(
      hooks.map(async (h) =>
        ((await (h as (i: unknown) => Promise<Record<string, unknown>>)({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__dispatch-workspace__worktree",
          tool_input: { action: "create" },
        })) ?? {}) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        },
      ),
    );
    const denied = after.find((v) => v.hookSpecificOutput?.permissionDecision === "deny");
    expect(denied).toBeDefined();
    expect(denied!.hookSpecificOutput!.permissionDecisionReason).toContain(
      "mcp__dispatch-workspace__worktree",
    );
  });

  it("denies a subagent's write into a sibling worktree, and names both", async () => {
    const { home, other } = await twoWorktrees();
    const { fn, controllers } = makeFakeQuery(spawnScript);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hook = cwdHook(controllers[0]!);
    // The subagent's first call pins it to `home`…
    await hook({
      agent_id: "a1",
      tool_use_id: "sub-1",
      tool_name: "Edit",
      cwd: home,
      tool_input: { file_path: join(home, "package.json") },
    });
    // …then the session cwd moves under it and it writes into the other tree.
    const verdict = await hook({
      agent_id: "a1",
      tool_use_id: "sub-1",
      tool_name: "Edit",
      cwd: other,
      tool_input: { file_path: join(other, "RUNNING.md") },
    });

    const out = verdict.hookSpecificOutput as
      | { permissionDecision?: string; permissionDecisionReason?: string }
      | undefined;
    expect(out?.permissionDecision).toBe("deny");
    expect(out?.permissionDecisionReason).toContain(home);
    expect(out?.permissionDecisionReason).toContain(other);
    // …and the human is told, not just the model — as the adapter's
    // `guard-blocked`, which the broker turns into a persisted warning once it
    // reaches that event, so it lands just after the hook answers.
    await until(() =>
      events.some(
        (e) => e.type === "notice" && e.text.includes("different worktree") && e.level === "warn",
      ),
    );
  });

  it("lets the MAIN loop move between worktrees — that is its job", async () => {
    const { home, other } = await twoWorktrees();
    const { fn, controllers } = makeFakeQuery((_t) => [assistantText("hi"), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hook = cwdHook(controllers[0]!);
    // No `agent_id` ⇒ the main loop. It commits one agent's branch, then another.
    for (const wt of [home, other]) {
      const verdict = await hook({
        tool_name: "Write",
        cwd: wt,
        tool_input: { file_path: join(wt, ".git-commit-msg.tmp") },
      });
      expect(verdict.hookSpecificOutput).toBeUndefined();
    }
  });

  it("allows a subagent to READ around another worktree", async () => {
    const { home, other } = await twoWorktrees();
    const { fn, controllers } = makeFakeQuery(spawnScript);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hook = cwdHook(controllers[0]!);
    await hook({
      agent_id: "a1",
      tool_use_id: "sub-1",
      tool_name: "Edit",
      cwd: home,
      tool_input: { file_path: join(home, "a.ts") },
    });
    const verdict = await hook({
      agent_id: "a1",
      tool_use_id: "sub-1",
      tool_name: "Bash",
      cwd: other,
      tool_input: { command: "git log" },
    });
    expect(verdict.hookSpecificOutput).toBeUndefined();
  });

  it("ignores a call it can't place — a guard must never block on missing information", async () => {
    const { fn, controllers } = makeFakeQuery((_t) => [assistantText("hi"), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "go");
    await idleP;

    const hook = cwdHook(controllers[0]!);
    expect(await hook({ tool_name: "Edit", tool_input: {} })).toEqual({});
    expect(await hook({ cwd: join(tmpdir(), "nowhere") })).toEqual({});
  });
});

describe("SessionBroker — spawn_chat consent", () => {
  /** A live session, so an approval request has somewhere to land. */
  async function liveSession(): Promise<SessionBroker> {
    const { fn } = makeFakeQuery(() => [assistantText("hi"), resultMsg()]);
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    return broker;
  }

  it("asks the human by default — and a DENY is not consent", async () => {
    const broker = await liveSession();

    const reqP = nextPermissionId();
    const consentP = broker.consentToSpawn(
      "c1",
      { prompt: "audit the migrations", reason: "long job" },
      { id: "p1", name: "Dispatch" },
    );
    const reqId = await reqP;

    // It rides the ordinary permission channel: same card, same triage entry.
    expect(
      events.some((e) => e.type === "attention-add" && e.item.permissionRequestId === reqId),
    ).toBe(true);
    const req = events.find(
      (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
        e.type === "permission-request" && e.request.id === reqId,
    );
    expect(req?.request.title).toContain("Dispatch");
    // The brief the new chat would receive is ON the card — it's the one thing
    // worth reading before saying yes.
    expect(JSON.stringify(req?.request.input)).toContain("audit the migrations");

    broker.resolvePermission(reqId, { decision: "deny", message: "not now" });
    await expect(consentP).resolves.toEqual({
      approved: false,
      auto: false,
      message: "not now",
    });
  });

  it("skips the prompt only when the human's own setting says so", async () => {
    const broker = await liveSession();
    await store.saveSettings({ theme: "dark", spawnChat: { autoApprove: true } });

    const consent = await broker.consentToSpawn(
      "c1",
      { prompt: "go" },
      { id: "p1", name: "Dispatch" },
    );

    expect(consent).toEqual({ approved: true, auto: true });
    expect(events.some((e) => e.type === "permission-request")).toBe(false);
  });

  it("lets a project's manifest insist on the prompt over a permissive setting", async () => {
    const broker = await liveSession();
    await store.saveSettings({ theme: "dark", spawnChat: { autoApprove: true } });
    (broker as unknown as { projectConfig?: unknown }).projectConfig = {
      getAgent: () => null,
      getMode: () => null,
      buildInstructionsInjection: () => null,
      getMcpServers: () => ({}),
      getSkills: () => [],
      getSpawnAutoApprove: () => false,
    };

    const reqP = nextPermissionId();
    const consentP = broker.consentToSpawn(
      "c1",
      { prompt: "go" },
      { id: "p1", name: "Dispatch" },
    );
    const reqId = await reqP;
    broker.resolvePermission(reqId, { decision: "allow" });

    await expect(consentP).resolves.toMatchObject({ approved: true, auto: false });
  });

  it("refuses a spawn from a chat already at the project's nesting cap", async () => {
    const broker = await liveSession();
    (broker as unknown as { chatNestingDepth?: unknown }).chatNestingDepth = async () => 1;

    // Default cap is 1: a chat one level down may not start another.
    await expect(
      broker.checkSpawnNesting("c1", { prompt: "go" }, { id: "p1", name: "Dispatch" }),
    ).resolves.toEqual({ allowed: false, depth: 1, maxDepth: 1 });
    // …and the human is never asked about a spawn the project forbids.
    expect(events.some((e) => e.type === "permission-request")).toBe(false);
  });

  it("exempts the two spawns that are not nested at all", async () => {
    const broker = await liveSession();
    (broker as unknown as { chatNestingDepth?: unknown }).chatNestingDepth = async () => 1;

    // `detached` writes no parent edge, so the new chat is a top-level row.
    await expect(
      broker.checkSpawnNesting(
        "c1",
        { prompt: "go", detached: true },
        { id: "p1", name: "Dispatch" },
      ),
    ).resolves.toMatchObject({ allowed: true });
    // A cross-project spawn lands in a chat list its parent isn't in, so no
    // sidebar folds it under anything either.
    await expect(
      broker.checkSpawnNesting("c1", { prompt: "go" }, { id: "p2", name: "Elsewhere" }),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("lets `maxDepth: 0` mean no spawning — including detached", async () => {
    // The one value that stops being about depth. Behind the exemptions above
    // it would have been unenforceable: `detached: true` is free at every other
    // cap, so a project asking for no agent-started chats would have got a
    // setting the refusal message itself told the model how to route around.
    const broker = await liveSession();
    (broker as unknown as { projectConfig?: unknown }).projectConfig = {
      getAgent: () => null,
      getMode: () => null,
      buildInstructionsInjection: () => null,
      getMcpServers: () => ({}),
      getSkills: () => [],
      getSpawnMaxDepth: () => 0,
    };

    for (const request of [{ prompt: "go" }, { prompt: "go", detached: true }]) {
      await expect(
        broker.checkSpawnNesting("c1", request, { id: "p1", name: "Dispatch" }),
      ).resolves.toEqual({ allowed: false, depth: 0, maxDepth: 0 });
    }
  });

  it("does not ALSO prompt at the canUseTool layer — one decision, one prompt", async () => {
    // The tool gates itself. A second generic prompt would ask twice for one
    // decision, and a deny there would skip the handler that returns the
    // "declined — don't retry" answer entirely.
    let verdict: unknown;
    const { fn } = makeFakeQuery(async (_t, ctl) => {
      verdict = await ctl.canUseTool!("mcp__dispatch-chat__spawn_chat", { prompt: "go" }, {});
      return [assistantText("hi"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "spawn one");
    await idleP;

    expect(verdict).toEqual({ behavior: "allow", updatedInput: { prompt: "go" } });
    expect(events.some((e) => e.type === "permission-request")).toBe(false);
  });

  it("lets manager ask_user reach its own question card without a generic permission prompt", async () => {
    let verdict: unknown;
    const input = {
      questions: [
        {
          header: "Choice",
          question: "Pick one?",
          options: [{ label: "A" }, { label: "B" }],
        },
      ],
    };
    const { fn } = makeFakeQuery(async (_t, ctl) => {
      verdict = await ctl.canUseTool!("mcp__dispatch-confirm__ask_user", input, {});
      return [assistantText("hi"), resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask me");
    await idleP;

    expect(verdict).toEqual({ behavior: "allow", updatedInput: input });
    expect(events.some((e) => e.type === "permission-request")).toBe(false);
  });

  it("refuses rather than assuming consent when there's no live session to ask", async () => {
    const broker = await liveSession();

    await expect(
      broker.consentToSpawn("nobody", { prompt: "go" }, { id: "p1", name: "Dispatch" }),
    ).resolves.toMatchObject({ approved: false, auto: false });
  });
});

describe("SessionBroker — guard exemptions", () => {
  async function liveSession(chatId = "c1"): Promise<SessionBroker> {
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn);
    await store.saveChat(chatFor(chatId));
    broker.create(chatFor(chatId));
    return broker;
  }

  /** Drive one card to a chosen option, returning the broker's verdict. */
  async function ask(
    broker: SessionBroker,
    chatId: string,
    pick: string | null,
    scope: "pr-create-by-hand" | "all" = "pr-create-by-hand",
  ) {
    const reqP = nextPermissionId();
    const verdictP = broker.requestExemption(chatId, {
      scope,
      command: "gh pr create --fill",
      reason: "create_pr refuses: could not resolve this chat's repo or branch",
    });
    const reqId = await reqP;
    if (pick === null) broker.declineQuestion(reqId, "fix create_pr instead");
    else {
      broker.answerQuestion(reqId, {
        answers: [{ questionIndex: 0, optionId: pick, answer: pick }],
      });
    }
    return { verdict: await verdictP, reqId };
  }

  it("cannot be self-granted: the agent's call raises a card and waits", async () => {
    const broker = await liveSession();
    const { verdict, reqId } = await ask(broker, "c1", EXEMPTION_ANSWERS.session);

    // It rides the ordinary permission channel — same card, same triage entry.
    expect(
      events.some((e) => e.type === "attention-add" && e.item.permissionRequestId === reqId),
    ).toBe(true);
    const card = events.find(
      (e): e is Extract<WsServerEvent, { type: "permission-request" }> =>
        e.type === "permission-request" && e.request.id === reqId,
    );
    // The command and the reason are ON the card: "lift a guard?" without them
    // is a rubber stamp with extra steps.
    expect(JSON.stringify(card?.request.input)).toContain("gh pr create --fill");
    expect(JSON.stringify(card?.request.input)).toContain("could not resolve");

    expect(verdict).toMatchObject({ granted: true });
    expect(broker.listExemptions("c1")).toHaveLength(1);
  });

  it("a decline leaves the guard standing and grants nothing", async () => {
    const broker = await liveSession();
    const { verdict } = await ask(broker, "c1", null);
    expect(verdict).toMatchObject({ granted: false, message: "fix create_pr instead" });
    expect(broker.listExemptions("c1")).toEqual([]);
  });

  it("reads prose as a NO — free-form text is not consent to a scope", async () => {
    const broker = await liveSession();
    const { verdict } = await ask(broker, "c1", "maybe, be careful");
    expect(verdict).toMatchObject({ granted: false });
    expect(broker.listExemptions("c1")).toEqual([]);
  });

  it("fails closed with no live session to ask through", async () => {
    const broker = makeBroker(makeFakeQuery(() => []).fn);
    await expect(
      broker.requestExemption("nobody", { scope: "all", reason: "x" }),
    ).resolves.toMatchObject({ granted: false });
  });

  it("is scoped to ONE chat — a grant in c1 has no effect on c2", async () => {
    // The whole reason this isn't project config: an exemption is a response to
    // one chat's incident, and it must not become anybody else's rule.
    const broker = await liveSession("c1");
    await store.saveChat(chatFor("c2"));
    broker.create(chatFor("c2"));
    await ask(broker, "c1", EXEMPTION_ANSWERS.session);
    expect(broker.listExemptions("c1")).toHaveLength(1);
    expect(broker.listExemptions("c2")).toEqual([]);
  });

  it("publishes the full list on every change so the chip can't drift", async () => {
    const broker = await liveSession();
    await ask(broker, "c1", EXEMPTION_ANSWERS.session);
    const [granted] = events.filter(
      (e): e is Extract<WsServerEvent, { type: "chat-exemptions" }> =>
        e.type === "chat-exemptions",
    );
    expect(granted?.exemptions).toHaveLength(1);

    const id = broker.listExemptions("c1")[0]!.id;
    expect(broker.revokeExemption("c1", id)).toBe(true);
    expect(broker.listExemptions("c1")).toEqual([]);
    const last = events.filter((e) => e.type === "chat-exemptions").at(-1);
    expect(last).toMatchObject({ exemptions: [] });
    // Revoking something already gone must not report success.
    expect(broker.revokeExemption("c1", id)).toBe(false);
  });

  it("replaces a narrower grant rather than stacking a second, disagreeing one", async () => {
    const broker = await liveSession();
    await ask(broker, "c1", EXEMPTION_ANSWERS.once);
    await ask(broker, "c1", EXEMPTION_ANSWERS.session, "all");
    const live = broker.listExemptions("c1");
    expect(live).toHaveLength(1);
    expect(live[0]!.scope).toBe("all");
  });
});

describe("SessionBroker — settled PRs", () => {
  const openPr = { number: 7, url: "u", branch: "b", state: "open" as const };

  /** `markPrWatched` persists fire-and-forget; wait for the write to land. */
  async function settledPr(chatId: string) {
    for (let i = 0; i < 50; i++) {
      const pr = (await store.getChat(chatId))?.prs?.[0];
      if (pr?.settledAt !== undefined) return pr;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("settledAt never persisted");
  }

  it("stamps the terminal state and time on the chat's PR ref", async () => {
    const broker = makeBroker(makeFakeQuery(() => []).fn);
    await store.saveChat({ ...chatFor("c1"), prs: [openPr] });
    broker.create(chatFor("c1"));

    broker.markPrWatched("c1", { number: 7, state: "merged" });

    expect((await settledPr("c1")).state).toBe("merged");
    // The whole point: the dot can now be rebuilt from the persisted record
    // rather than only from the session that happened to observe the merge.
    const stored = await store.getChat("c1");
    expect(isPrSettledIdle({ ...stored!, status: "idle" })).toBe(true);
  });

  it("keeps the FIRST settle time when the same PR is observed again", async () => {
    const broker = makeBroker(makeFakeQuery(() => []).fn);
    await store.saveChat({ ...chatFor("c1"), prs: [openPr] });
    broker.create(chatFor("c1"));

    broker.markPrWatched("c1", { number: 7, state: "merged" });
    const first = (await settledPr("c1")).settledAt;

    // A second watch_pr over an already-merged PR must not push `settledAt`
    // past user messages that came after the real merge — that would wrongly
    // turn the dot green again on the next reload.
    broker.markPrWatched("c1", { number: 7, state: "merged" });
    await new Promise((r) => setTimeout(r, 50));

    expect((await store.getChat("c1"))?.prs?.[0]?.settledAt).toBe(first);
  });

  it("ignores a PR the chat doesn't own", async () => {
    const broker = makeBroker(makeFakeQuery(() => []).fn);
    await store.saveChat({ ...chatFor("c1"), prs: [openPr] });
    broker.create(chatFor("c1"));

    broker.markPrWatched("c1", { number: 999, state: "merged" });
    await new Promise((r) => setTimeout(r, 50));

    expect((await store.getChat("c1"))?.prs?.[0]).toMatchObject({ state: "open" });
  });

  it("records when the user last spoke, so a later message supersedes the merge", async () => {
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker(fn);
    const landed: Chat = {
      ...chatFor("c1"),
      prs: [{ ...openPr, state: "merged", settledAt: 500 }],
    };
    await store.saveChat(landed);
    broker.create(landed);
    expect(isPrSettledIdle({ ...landed, status: "idle" })).toBe(true);

    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "actually, one more thing");
    await idleP;

    const stored = await store.getChat("c1");
    expect(stored?.lastUserMessageAt).toBeGreaterThan(500);
    expect(isPrSettledIdle(stored!)).toBe(false);
  });
});

/**
 * `resolveRepo` shells out to `gh repo view`, so it fails for reasons that say
 * nothing about this checkout — a GitHub outage, a dropped network, an expired
 * token. The binding memoises the answer, and it used to memoise those too.
 *
 * That is what happened on 2026-08-17: GitHub's GraphQL API returned 503 while a
 * chat was open, the binding cached `null`, and every `create_pr` for the rest of
 * that session refused with "could not resolve this chat's repo or branch" —
 * hours after GitHub had recovered. It could not discover it was wrong, because
 * a cached answer never asks again.
 */
/**
 * Candidates shaped exactly as `buildOptions` builds them: worktrees are
 * checkout ROOTS by construction, the project checkout is not necessarily one
 * (a monorepo subdirectory is a supported `repoPath`). Tests that blur the two
 * would prove nothing about the code that has to tell them apart.
 */
function dirsOf(
  cwd: string | undefined,
  alternates: string[] = [],
  repoPath?: string,
): SessionDirs {
  return {
    candidates: async () => [
      ...(cwd ? [{ path: cwd, requireRoot: true }] : []),
      ...alternates.map((path) => ({ path, requireRoot: true })),
      ...(repoPath ? [{ path: repoPath, requireRoot: false }] : []),
    ],
  };
}

describe("makeRepoResolver", () => {
  /**
   * Matches `GitHubService.resolveRepo(cwd: string)` rather than taking no
   * arguments: a stub with a looser signature than the thing it stands in for
   * still passes when the caller stops passing `cwd` at all, which is precisely
   * the regression that would make every resolve fail on a real service.
   */
  function fakeGitHub(resolveRepo: (cwd: string) => Promise<string>) {
    // `isRepositoryRoot` too: the resolver checks the directory is still a
    // checkout before spending a `gh` on it, and a stub missing it would make
    // every resolve fail for a reason this suite isn't about.
    return {
      resolveRepo,
      isRepositoryRoot: async () => true,
      isRepository: async () => true,
    } as unknown as Parameters<typeof makeRepoResolver>[0];
  }

  it("retries after a failure instead of answering null for the rest of the session", async () => {
    const seen: string[] = [];
    const repoFor = makeRepoResolver(
      fakeGitHub(async (cwd) => {
        seen.push(cwd);
        // The outage, then the recovery.
        if (seen.length === 1) throw new Error("HTTP 503: No server is currently available");
        return "mdennis281/dispatch";
      }),
      dirsOf("/repo"),
    );

    expect(await repoFor()).toBeNull();
    // The whole point: the second call goes back to `gh` rather than replaying
    // the 503, so the tools work again the moment GitHub is back.
    expect(await repoFor()).toBe("mdennis281/dispatch");
    expect(seen).toEqual(["/repo", "/repo"]);
  });

  it("still resolves only once when it succeeds", async () => {
    let calls = 0;
    const repoFor = makeRepoResolver(
      fakeGitHub(async () => {
        calls += 1;
        return "mdennis281/dispatch";
      }),
      dirsOf("/repo"),
    );

    await repoFor();
    await repoFor();
    await repoFor();
    expect(calls).toBe(1);
  });

  it("shares one in-flight resolve between concurrent callers", async () => {
    let calls = 0;
    let release: (v: string) => void = () => {};
    const repoFor = makeRepoResolver(
      fakeGitHub(() => {
        calls += 1;
        return new Promise<string>((ok) => (release = ok));
      }),
      dirsOf("/repo"),
    );

    const both = Promise.all([repoFor(), repoFor()]);
    // `resolveRepo` is now reached after an await (the liveness check), so
    // `release` isn't wired up until the microtask queue turns. Wait for the
    // call rather than assuming it already happened.
    await vi.waitFor(() => expect(calls).toBe(1));
    release("mdennis281/dispatch");
    expect(await both).toEqual(["mdennis281/dispatch", "mdennis281/dispatch"]);
    // One `gh` for two callers — the memo still has to do its actual job.
    expect(calls).toBe(1);
  });

  it("prefers an explicit override and never shells out for it", async () => {
    let calls = 0;
    const repoFor = makeRepoResolver(
      fakeGitHub(async () => {
        calls += 1;
        return "resolved/from-cwd";
      }),
      dirsOf("/repo"),
    );

    expect(await repoFor("someone/else")).toBe("someone/else");
    expect(calls).toBe(0);
  });
});

/**
 * The binding-level half: proving `create_pr`'s preflight actually recovers, not
 * just that the helper it delegates to does. This is the path that spent an
 * afternoon refusing PRs.
 */
describe("makePrCreateBinding — repo resolution", () => {
  it("opens the PR on the next call once GitHub comes back", async () => {
    let calls = 0;
    const github = {
      resolveRepo: async (_cwd: string) => {
        calls += 1;
        if (calls === 1) throw new Error("HTTP 503: No server is currently available");
        return "mdennis281/dispatch";
      },
      isRepository: async () => true,
      isRepositoryRoot: async () => true,
      sameRepository: async () => true,
      prCreatePreflight: async () => ({
        branch: "feat/x",
        trunk: "main",
        base: "main",
        aheadOfBase: 1,
        dirty: false,
        existing: null,
      }),
    } as unknown as Parameters<typeof makePrCreateBinding>[0];

    const binding = makePrCreateBinding(github, dirsOf("/repo"), "c1", {
      trunk: "main",
      reviewers: [],
      draft: false,
    });

    expect(await binding.preflight()).toBeNull();
    expect(await binding.preflight()).toMatchObject({ branch: "feat/x" });
  });
});

/* --------------------------------------------------------------- metrics */

/** A broker recording into a real ledger over the test store's database. */
function meteredBroker(fn: QueryFn) {
  // flushMs 0: no timer, so every assertion reads what the code under test
  // actually wrote rather than racing a background flush.
  const metrics = new MetricsService({ db: store.stateDb, flushMs: 0 });
  return { metrics, broker: makeBroker(fn, 6, { metrics }) };
}

async function runTurn(broker: SessionBroker, chat: Chat, text = "go") {
  await store.saveChat(chat);
  broker.create(chat);
  const idle = broker.waitFor(chat.id, "idle");
  await broker.sendMessage(chat.id, text);
  await idle;
}

describe("SessionBroker — the usage ledger", () => {
  it("records each tool call with the chat, agent, model and runtime behind it", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "ls" }, "tu-1"),
      toolResultMsg("tu-1", "ok"),
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, { ...chatFor("c1"), agentId: "reviewer" });

    const rows = metrics.recent();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: "tool",
      identifier: "Bash",
      chatId: "c1",
      projectId: "p1",
      agent: "reviewer",
      // From the `init` handshake, not the chat record — it is what the runtime
      // actually reported for this session.
      model: "claude-test",
      harness: "claude",
      source: "live",
    });
  });

  it("classifies a manager endpoint, a skill and a subagent as themselves", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("mcp__dispatch-github__create_pr", {}, "tu-1"),
      toolUseMsg("Skill", { skill: "code-review" }, "tu-2"),
      toolUseMsg("Agent", { subagent_type: "Explore" }, "tu-3"),
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    const byCategory = Object.fromEntries(
      metrics.recent().map((r) => [r.category, r.identifier]),
    );
    expect(byCategory).toEqual({
      manager: "create_pr",
      skill: "code-review",
      subagent: "Explore",
    });
  });

  it("counts an AskUserQuestion once, though its tool_use row is suppressed", async () => {
    // The decoder drops the question's tool_use (the card is the one surface),
    // so the ledger row has to come from the question itself — and only once,
    // not again for the tool_use the SDK also sends.
    const input = {
      questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }], multiSelect: false }],
    };
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      await ctl.canUseTool!("AskUserQuestion", input, {});
      return [initMsg("sess-1"), toolUseMsg("AskUserQuestion", input, "aq-1"), resultMsg()];
    });
    const { metrics, broker } = meteredBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const reqP = nextPermissionId();
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "ask");
    broker.answerQuestion(await reqP, { optionId: "A", answer: "A" });
    await idle;

    const asked = metrics.recent().filter((r) => r.identifier === "AskUserQuestion");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ chatId: "c1", harness: "claude" });
  });

  it("attributes a subagent's own tool call to that subagent", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      {
        type: "assistant",
        parent_tool_use_id: "tu-task",
        uuid: "t-uuid",
        session_id: "sess-1",
        // The SDK's own field name for "which agent type emitted this".
        subagent_type: "Explore",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-9", name: "Grep", input: {} }],
        },
      },
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    const row = metrics.recent().find((r) => r.identifier === "Grep");
    expect(row).toBeDefined();
    // The main loop leaves this null; only a spawned thread fills it, which is
    // what makes "which agent called what" answerable at all.
    expect(row?.subagent).toBe("Explore");
  });

  it("keys a call with no id the same way the transcript does, so an import can't double it", async () => {
    // A tool_use block with no `id` of its own. The transcript row gets a
    // generated one; the ledger has to get the SAME one, or a later backfill
    // re-reads that row, computes a different event_key, and counts the call
    // twice.
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      {
        type: "assistant",
        parent_tool_use_id: null,
        uuid: "t-uuid",
        session_id: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }],
        },
      },
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));
    // `stats()` reports stored vs buffered separately (it backs a health
    // readout), so flush before counting stored rows.
    metrics.flush();
    expect(metrics.stats().rows).toBe(1);

    // The real invariant, asserted against the real importer rather than by
    // re-deriving the key here.
    const backfill = new MetricsBackfill({ store, metrics });
    const res = await backfill.run();
    expect(res.scanned).toBe(1); // the transcript row was found…
    expect(res.rows).toBe(0); // …and recognised as already counted
    expect(metrics.stats().rows).toBe(1);
  });

  it("runs the turn normally when there is no ledger to record into", async () => {
    // Every recording path is fire-and-forget: a broker with no metrics service
    // must behave identically, just uncounted.
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "ls" }, "tu-1"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await runTurn(broker, chatFor("c1"));
    expect(broker.getStatus("c1")).toBe("idle");
  });
});

describe("SessionBroker — the runtime ledger", () => {
  /**
   * Every read here states its window.
   *
   * `makeBroker` runs on a counter clock starting at 1000, so a span's start is
   * a few ms after the epoch — while MetricsService measures "now" with the real
   * one. The default 30-day window would therefore contain none of them. Real
   * usage has both on `Date.now`; only the rig disagrees.
   */
  const ALL = () => ({ from: 0, to: Date.now() });

  /** Spans oldest-first (`recentSpans` answers newest-first, like the tail). */
  function timeline(metrics: MetricsService, runId?: string) {
    return metrics
      .recentSpans({ ...ALL(), limit: 500 })
      .filter((s) => (runId === undefined ? true : (s.runId ?? "") === runId))
      .reverse();
  }

  it("times the model either side of the tool call it made", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "ls" }, "tu-1"),
      toolResultMsg("tu-1", "ok"),
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    const spans = timeline(metrics);
    // The turn is TILED: thinking, the shell command, thinking again. A gap
    // would be time nothing accounted for; an overlap would be time counted
    // twice.
    expect(spans.map((s) => s.state)).toEqual(["generating", "shell", "generating"]);
    expect(spans[1]).toMatchObject({
      identifier: "Bash",
      chatId: "c1",
      projectId: "p1",
      harness: "claude",
      state: "shell",
    });
    // Every span closed, and each ends where the next begins.
    expect(spans.every((s) => s.endTs !== null)).toBe(true);
    expect(spans[0]!.endTs).toBe(spans[1]!.startTs);
    expect(spans[1]!.endTs).toBe(spans[2]!.startTs);
    expect(metrics.stats().openSpans).toBe(0);
  });

  it("separates the token-burning time from the waiting", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("mcp__dispatch-session__wait", { seconds: 30 }, "tu-1"),
      toolResultMsg("tu-1", "waited"),
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    const summary = metrics.spanSummary(ALL());
    // A sleep is agent time, and it is not thinking time. That distinction is
    // the whole point of the class rollup.
    expect(summary.byState.sleeping).toBeGreaterThan(0);
    expect(summary.byClass.blocked).toBe(summary.byState.sleeping);
    expect(summary.byClass.thinking).toBeGreaterThan(0);
    expect(summary.open).toBe(0);
  });

  it("gives a subagent its own timeline, beside the parent's wait", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Task", { subagent_type: "Explore" }, "tu-task"),
      {
        type: "assistant",
        parent_tool_use_id: "tu-task",
        uuid: "t-uuid",
        session_id: "sess-1",
        subagent_type: "Explore",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-9", name: "Grep", input: {} }],
        },
      },
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    // The parent is BLOCKED on the run…
    expect(timeline(metrics, "").map((s) => s.state)).toContain("waiting_agent");
    // …while the run has a timeline of its own, under its own actor.
    const child = timeline(metrics, "tu-task");
    expect(child.map((s) => s.identifier)).toContain("Grep");
    expect(child.every((s) => s.subagent === "Explore")).toBe(true);

    // Two actors, one chat. The parent's wait and the child's work run at the
    // same time but on DIFFERENT timelines, so wall clock counts both — merging
    // them would report a fleet of subagents as costing nothing at all.
    // (Attributed exceeds busy only when ONE actor overlaps itself, which is
    // parallel tool calls, not nesting.)
    const summary = metrics.spanSummary(ALL());
    expect(summary.actors).toBe(2);
    expect(summary.chats).toBe(1);
    expect(summary.busyMs).toBe(summary.attributedMs);
    expect(summary.busyMs).toBeGreaterThan(0);
  });

  it("groups a window by chat and by run, which is what the page will ask for", async () => {
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "ls" }, "tu-1"),
      toolResultMsg("tu-1", "ok"),
      resultMsg(),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    await runTurn(broker, chatFor("c1"));

    expect(metrics.spanTotals({ ...ALL(), groupBy: "chatId" }).totals[0]).toMatchObject({ key: "c1" });
    // The main loop groups under "" and renders as "(main loop)" — the case
    // that is the majority of every chart, not an edge.
    const byRun = metrics.spanTotals({ ...ALL(), groupBy: "runId" }).totals;
    expect(byRun.map((t) => t.key)).toEqual([""]);
    expect(byRun[0]!.label).toBe("(main loop)");
  });

  it("closes the timeline when the session is stopped mid-tool", async () => {
    // An interrupted Bash still has an end — the moment we stopped. Leaving it
    // open would hand it to the next boot's recovery sweep, which can only
    // truncate it back to the last heartbeat.
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "sleep 100" }, "tu-1"),
    ]);
    const { metrics, broker } = meteredBroker(fn);
    const chat = chatFor("c1");
    await store.saveChat(chat);
    broker.create(chat);
    await broker.sendMessage(chat.id, "go");
    await broker.waitFor(chat.id, "waiting").catch(() => {});
    await broker.stop(chat.id);

    expect(metrics.stats().openSpans).toBe(0);
    expect(metrics.recentSpans({ ...ALL(), limit: 500 }).every((s) => s.endTs !== null)).toBe(true);
  });

  it("times the human's own thinking, on the legacy canUseTool gate too", async () => {
    // The THIRD registration path: `handlePermission`, which the default
    // runtime takes. Instrumenting only the two harness events left every
    // permission wait on it filed as the model generating.
    let permResult: unknown;
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      permResult = await ctl.canUseTool!("Write", { file_path: "a.txt" }, { title: "Write" });
      return [assistantText("done"), resultMsg()];
    });
    const { metrics, broker } = meteredBroker(fn);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));

    const reqP = nextPermissionId();
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "write");
    const reqId = await reqP;
    broker.resolvePermission(reqId, { decision: "allow" });
    await idleP;
    expect(permResult).toMatchObject({ behavior: "allow" });

    const wait = timeline(metrics).find((s) => s.state === "waiting_human");
    expect(wait).toMatchObject({ identifier: "Write", chatId: "c1" });
    expect(wait?.endTs).not.toBeNull();
    expect(metrics.stats().openSpans).toBe(0);
  });

  it("counts a wait for the context budget as queued, not as thinking", async () => {
    // The SECOND way a turn queues. Unlike the concurrency cap this one is
    // decided INSIDE `startQuery`, after the turn's `generating` span is
    // already open — so the wait has to end that span as well as begin itself.
    await store.saveSettings({
      theme: "dark",
      harness: {
        defaultHarness: "claude",
        defaults: {},
        // 1 token: any other active chat's estimate exceeds it, so the second
        // chat queues on the budget rather than on the concurrency cap.
        contextLimits: { overallTokens: 1 },
      },
    });
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const { fn } = makeFakeQuery(async (text) => {
      if (text === "hold") await held;
      return [initMsg("sess-1"), resultMsg()];
    });
    const { metrics, broker } = meteredBroker(fn);

    // One chat occupying the budget…
    await store.saveChat(chatFor("cA"));
    broker.create(chatFor("cA"));
    await broker.sendMessage("cA", "hold");
    await vi.waitFor(() => expect(broker.getStatus("cA")).toBe("running"));

    // …and a second that can't start until it lets go.
    await store.saveChat(chatFor("cB"));
    broker.create(chatFor("cB"));
    await broker.sendMessage("cB", "go");
    await vi.waitFor(() => expect(broker.getStatus("cB")).toBe("queued"));

    const spans = metrics
      .recentSpans({ ...ALL(), limit: 500 })
      .filter((s) => s.chatId === "cB");
    expect(spans.map((s) => s.state)).toContain("queued");
    // The `generating` the turn opened before the budget check is CLOSED, or
    // the chat reads as having thought for the whole wait.
    expect(spans.filter((s) => s.state === "generating").every((s) => s.endTs !== null)).toBe(
      true,
    );

    release();
    await broker.waitFor("cA", "idle").catch(() => {});
  });

  it("runs the turn normally when there is no ledger to time it with", async () => {
    // The tracker runs either way; with no service behind it every span opens
    // with an empty key and closes into nothing. A turn must not notice.
    const { fn } = makeFakeQuery(() => [
      initMsg("sess-1"),
      toolUseMsg("Bash", { command: "ls" }, "tu-1"),
      toolResultMsg("tu-1", "ok"),
      resultMsg(),
    ]);
    const broker = makeBroker(fn);
    await runTurn(broker, chatFor("c1"));
    expect(broker.getStatus("c1")).toBe("idle");
  });
});

/**
 * The reaped-worktree bug: one merge took every GitHub tool in a chat down for
 * the rest of its life.
 *
 * The sequence, observed 2026-08-23 on `feat/chat-lineage` after merging #151.
 * A chat merges the PR it opened from its own worktree. When its turn ends the
 * worktree reaper cleans that tree up — correct, and deliberately deferred to
 * turn-end so it can't pull the floor out mid-turn. On Windows the removal fails
 * the way it always fails on a tree carrying `node_modules`: `.git` is unlinked
 * FIRST, then git chokes and exits 128, leaving a full directory that no git
 * command will answer for. The session's bound cwd goes on pointing at it
 * forever, and the chat can never open another PR.
 *
 * Two separate things were wrong, and fixing either alone leaves it broken:
 *
 *   · `repoFor` ran `gh repo view` in the husk, so the repository could not be
 *     named — and `preflight` refuses on that BEFORE it ever looks at `cwd`,
 *     which is why passing an explicit worktree didn't rescue it.
 *   · `cwdFor` compared the caller's directory against the husk with
 *     `sameRepository`, which answers a clean `false` for every directory on
 *     earth once the left side has lost its `.git` — so the dead default beat
 *     the live hint every time.
 *
 * These drive REAL git, because the whole bug lives in what git says about a
 * directory that still exists. A mock would have to encode the very belief that
 * was wrong ("the bound cwd is a checkout").
 */
describe("makePrCreateBinding — a bound cwd that has been reaped", () => {
  let root: string;
  let repoDir: string;
  /** A tree stripped of its `.git`, exactly as a failed removal leaves it. */
  let husk: string;
  /** A healthy tree with committed work, cut AFTER the merge. */
  let healthy: string;

  const git = async (cwd: string, ...args: string[]) => {
    const { execa } = await import("execa");
    return execa("git", args, { cwd });
  };
  const cut = (branch: string, at: string) =>
    git(repoDir, "worktree", "add", "-b", branch, at);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "reaped-"));
    repoDir = join(root, "repo");
    await mkdir(repoDir);
    await git(repoDir, "init", "-b", "main");
    await git(repoDir, "config", "user.email", "t@example.com");
    await git(repoDir, "config", "user.name", "T");
    await writeFile(join(repoDir, "a.txt"), "hi");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "init");

    husk = join(root, "merged");
    await cut("feat/merged", husk);
    healthy = join(root, "next");
    await cut("feat/next", healthy);
    await writeFile(join(healthy, "b.txt"), "work");
    await git(healthy, "add", ".");
    await git(healthy, "commit", "-m", "the work that wants a PR");

    // The husk. `node_modules` stands in for what made git give up partway —
    // the directory survives, its git identity does not.
    await rm(join(husk, ".git"), { force: true });
    await mkdir(join(husk, "node_modules"), { recursive: true });
  });

  afterEach(async () => {
    await removeTemp(root).catch(() => {});
  });

  /**
   * A GitHubService over real git, with only `gh` stubbed — and stubbed to need
   * a checkout, because that is the property the bug turned on. A `gh` stub that
   * answered anywhere would pass while the real one refused.
   */
  function githubOverRealGit(): GitHubService {
    return new GitHubService({
      bus,
      exec: (async (file: string, args: string[], o: { cwd?: string }) => {
        const { execa } = await import("execa");
        if (file !== "gh") return execa(file, args, { ...o, reject: false });
        const inRepo = await execa("git", ["rev-parse", "--git-dir"], {
          cwd: o?.cwd,
          reject: false,
        });
        return inRepo.exitCode === 0
          ? { exitCode: 0, stdout: "acme/widget", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "not a git repository" };
      }) as never,
    });
  }

  function bindingFor(dirs: SessionDirs) {
    return makePrCreateBinding(githubOverRealGit(), dirs, "c1", {
      trunk: "main",
      reviewers: [],
      draft: false,
    });
  }

  it("honours an explicit, valid cwd when the bound one is a husk", async () => {
    // THE core case. Before the fix this was null: the repo couldn't be named
    // from the husk, so `cwd` was never even consulted.
    const binding = bindingFor(dirsOf(husk));

    const st = await binding.preflight(undefined, healthy);
    expect(st).not.toBeNull();
    expect(st?.branch).toBe("feat/next");
    expect(st?.cwd).toBe(healthy);
    // …and it is openable, which is the thing the agent actually wanted.
    expect(st?.aheadOfBase).toBe(1);
    expect(st?.dirty).toBe(false);
  });

  it("falls back to the chat's own trees with no cwd argument at all", async () => {
    // The agent shouldn't have to know its session is broken to get a PR open.
    const binding = bindingFor(dirsOf(husk, [healthy]));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(healthy);
    expect(st?.branch).toBe("feat/next");
  });

  it("skips the husk still listed in the chat record and takes the live tree", async () => {
    // `WorktreeService.remove` throws on the failed removal BEFORE it reaches
    // `detachFromChat`, so the reaped path is usually still sitting in
    // `Chat.worktrees` — and it is typically first. Taking `worktrees[0]` on
    // faith would pick the husk a second time.
    const binding = bindingFor(dirsOf(husk, [husk, healthy], repoDir));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(healthy);
  });

  it("prefers the project checkout over nothing when no tree survives", async () => {
    // Last resort. It sits on the trunk, so this reports `main` rather than
    // opening a PR — but that is a refusal the agent can ACT on, where a bare
    // "there's nothing to open a PR from" is a dead end.
    const binding = bindingFor(dirsOf(husk, [], repoDir));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(repoDir);
    expect(st?.branch).toBe("main");
  });

  it("still prefers the bound cwd while it is a real checkout", async () => {
    // The fallback must not become the normal path: an alternate that outranked
    // a perfectly good bound tree would open PRs from the wrong branch.
    const binding = bindingFor(dirsOf(healthy, [], repoDir));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(healthy);
    expect(st?.branch).toBe("feat/next");
  });

  it("still refuses a cwd from another repository, and keeps the live default", async () => {
    // The original rule, unchanged: a bad HINT must not be able to redirect a PR.
    const stranger = join(root, "stranger");
    await mkdir(stranger);
    await git(stranger, "init", "-b", "main");
    await git(stranger, "config", "user.email", "t@example.com");
    await git(stranger, "config", "user.name", "T");
    await writeFile(join(stranger, "c.txt"), "x");
    await git(stranger, "add", ".");
    await git(stranger, "commit", "-m", "not ours");

    const binding = bindingFor(dirsOf(husk, [healthy]));

    const st = await binding.preflight(undefined, stranger);
    expect(st?.cwd).toBe(healthy);
  });

  it("rejects a husk that sits INSIDE the repository, where rev-parse walks up", async () => {
    // The case the first round of fixtures missed, and it is the common layout
    // rather than an exotic one: `.worktrees/` is the DEFAULT worktreeRoot for a
    // new project, and the Claude Code harness cuts its own trees into
    // `<repo>/.claude/worktrees/`.
    //
    // `git rev-parse` walks UP the parent chain, so a husk in either place still
    // answers — with the MAIN checkout's `.git`, exit 0. A liveness check built
    // on `--git-common-dir` alone calls it alive, and every question about the
    // chat's branch is then answered by the trunk: the agent is told `on-trunk`
    // while its commits sit one directory over. That is the exact lie this area
    // exists to stop telling, reintroduced by the repair for it.
    const inside = join(repoDir, ".worktrees", "feat-inside");
    await mkdir(join(repoDir, ".worktrees"), { recursive: true });
    await cut("feat/inside", inside);
    await rm(join(inside, ".git"), { force: true });

    // Precondition: git really does answer for it, which is why this is subtle.
    const { execa } = await import("execa");
    const walked = await execa(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: inside, reject: false },
    );
    expect(walked.exitCode).toBe(0);

    const binding = bindingFor(dirsOf(inside, [healthy]));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(healthy);
    expect(st?.branch).toBe("feat/next");
  });

  it("still accepts a live worktree that sits inside the repository", async () => {
    // The other half: rejecting husks must not reject the in-repo layout itself.
    const inside = join(repoDir, ".worktrees", "feat-live");
    await mkdir(join(repoDir, ".worktrees"), { recursive: true });
    await cut("feat/live-inside", inside);
    await writeFile(join(inside, "d.txt"), "work");
    await git(inside, "add", ".");
    await git(inside, "commit", "-m", "in-repo work");

    const binding = bindingFor(dirsOf(inside));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(inside);
    expect(st?.branch).toBe("feat/live-inside");
  });

  it("does not mistake a subdirectory of a worktree for the worktree", async () => {
    // Same walk-up, one level down. A candidate list is paths to checkouts, so a
    // subdirectory arriving there means something upstream is confused; taking
    // it would work by accident today and mislead the moment it doesn't.
    const sub = join(healthy, "packages", "server");
    await mkdir(sub, { recursive: true });

    const binding = bindingFor(dirsOf(sub, [healthy]));

    const st = await binding.preflight();
    expect(st?.cwd).toBe(healthy);
  });

  it("keeps a monorepo-subdirectory project alive, though it is not a checkout root", async () => {
    // `project.repoPath` is deliberately allowed to sit INSIDE a repo:
    // `ensureRepo` in routes/projects.ts returns early on `enclosingRepoRoot`
    // so that `apps/service`, which "has no `.git` of its own but is thoroughly
    // tracked", is never `git init`-ed into a nested repo.
    //
    // It is therefore indistinguishable from a husk by `--show-toplevel` alone,
    // and judging it by that would answer `undefined` for every candidate — not
    // just breaking `create_pr` but taking `watch_pr` and `approve_pr` down with
    // it, for a project that never had a worktree at all. Strictly worse than
    // the bug being fixed, which is why `requireRoot` is per-candidate.
    const sub = join(repoDir, "apps", "service");
    await mkdir(sub, { recursive: true });

    // Shaped as a chat with NO worktree: `cwd` is the project checkout itself.
    const binding = bindingFor(dirsOf(undefined, [], sub));

    const st = await binding.preflight();
    expect(st).not.toBeNull();
    expect(st?.cwd).toBe(sub);
    // Sanity: it really is not a root, so the loose check is what saved it.
    expect(await githubOverRealGit().isRepositoryRoot(sub)).toBe(false);
    expect(await githubOverRealGit().isRepository(sub)).toBe(true);
  });

  it("names the repo from the caller's directory, not from a memo it can no longer see", async () => {
    // With no live directory, `cwdFor` accepts a `requested` that is merely *a*
    // checkout — there is nothing left to compare it against. `repoOn` must then
    // resolve the repository FROM that directory rather than reuse the memo from
    // a resolve that succeeded earlier in the chat.
    //
    // Reusing it pushes `--set-upstream origin <branch>` inside the hinted
    // checkout, to THAT repo's origin, and then runs `gh pr create --repo <memo>`
    // against a head ref that only exists on the other remote. Two repositories,
    // one PR, and a branch the named repo has never heard of.
    const other = join(root, "other");
    await mkdir(other);
    await git(other, "init", "-b", "main");
    await git(other, "config", "user.email", "t@example.com");
    await git(other, "config", "user.name", "T");
    await writeFile(join(other, "e.txt"), "x");
    await git(other, "add", ".");
    await git(other, "commit", "-m", "theirs");
    await git(other, "checkout", "-b", "feat/theirs");

    const seen: string[] = [];
    const github = new GitHubService({
      bus,
      exec: (async (file: string, args: string[], o: { cwd?: string }) => {
        const { execa } = await import("execa");
        if (file !== "gh") return execa(file, args, { ...o, reject: false });
        const cwd = o?.cwd ?? "";
        const inRepo = await execa("git", ["rev-parse", "--git-dir"], {
          cwd,
          reject: false,
        });
        if (inRepo.exitCode !== 0) {
          return { exitCode: 1, stdout: "", stderr: "not a git repository" };
        }
        // ONLY the repo-naming call: prCreatePreflight makes its own `gh` calls
        // and counting those would make this assertion about the wrong thing.
        if (args.includes("repo") && args.includes("view")) seen.push(cwd);
        // Each checkout names its OWN repository, as the real `gh` would.
        return {
          exitCode: 0,
          stdout: cwd.startsWith(other) ? "someone/else" : "acme/widget",
          stderr: "",
        };
      }) as never,
    });

    const binding = makePrCreateBinding(github, dirsOf(healthy), "c1", {
      trunk: "main",
      reviewers: [],
      draft: false,
    });

    // The memo must be populated the way it really is: by a resolve that
    // succeeded while the chat still HAD a live directory. A binding that starts
    // out dead never memoises anything (`makeRepoResolver` caches only success),
    // so binding to the husk up front would prove nothing.
    expect((await binding.preflight())?.cwd).toBe(healthy);
    expect(seen).toEqual([healthy]);

    // NOW the worktree is reaped, exactly as it is mid-chat.
    await rm(join(healthy, ".git"), { force: true });

    // The memo still says `acme/widget` and `repoFor()` will hand it back
    // without re-checking anything. The answer has to come from `other` instead:
    // `createPr` pushes inside `other`, so naming the memo's repo would open a
    // PR against a head ref that only exists on the other remote.
    seen.length = 0;
    const st = await binding.preflight(undefined, other);
    expect(st?.cwd).toBe(other);
    expect(seen).toEqual([other]);
  });

  it("reports null when nothing anywhere is a checkout — the honest failure", async () => {
    const nowhere = join(root, "nowhere");
    await mkdir(nowhere);
    const binding = bindingFor(dirsOf(husk, [nowhere]));

    expect(await binding.preflight()).toBeNull();
  });
});

/**
 * The husk breaks `watch_pr` and `approve_pr` too — they resolve the repo the
 * same way — so the repair belongs in the shared resolver rather than in
 * `create_pr` alone.
 */
describe("makeRepoResolver / makeDirResolver — a dead bound cwd", () => {
  function fake(alive: string[], onResolve?: (dir: string) => void) {
    return {
      isRepositoryRoot: async (dir: string) => alive.includes(dir),
      isRepository: async (dir: string) => alive.includes(dir),
      resolveRepo: async (dir: string) => {
        onResolve?.(dir);
        if (!alive.includes(dir)) throw new Error("not a git repository");
        return "acme/widget";
      },
    } as unknown as Parameters<typeof makeRepoResolver>[0];
  }

  it("resolves the repo from the first live alternate instead of the husk", async () => {
    const seen: string[] = [];
    const repoFor = makeRepoResolver(
      fake(["/live"], (d) => seen.push(d)),
      dirsOf("/husk", ["/husk", "/live"]),
    );

    expect(await repoFor()).toBe("acme/widget");
    // And it never spent a `gh` on the directory it already knew was dead.
    expect(seen).toEqual(["/live"]);
  });

  it("answers undefined — not the husk — when nothing survives", async () => {
    const dirFor = makeDirResolver(fake([]), dirsOf("/husk", ["/gone"]));
    expect(await dirFor()).toBeUndefined();
  });

  it("does not re-check liveness once the repo has resolved", async () => {
    let checks = 0;
    const github = {
      isRepositoryRoot: async () => {
        checks += 1;
        return true;
      },
      isRepository: async () => true,
      resolveRepo: async () => "acme/widget",
    } as unknown as Parameters<typeof makeRepoResolver>[0];
    const repoFor = makeRepoResolver(github, dirsOf("/live"));

    await repoFor();
    await repoFor();
    await repoFor();
    // `watch_pr` polls in a loop; a `git rev-parse` per poll would be a real cost.
    expect(checks).toBe(1);
  });

  it("survives an alternates() that throws", async () => {
    const dirFor = makeDirResolver(fake(["/live"]), {
      candidates: async () => {
        throw new Error("store is down");
      },
    });
    // A store read failing must not be louder than the outage it reports.
    expect(await dirFor()).toBeUndefined();
  });
});

describe("interruptionSnapshot", () => {
  it("reports mid-flight sessions with their undelivered messages, and nothing else", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    // Cap of 1 so the second chat parks as `queued` with its message still in
    // the outbox — the case that loses a human's words today.
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2", "c3"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }

    await broker.sendMessage("c1", "the running one");
    await broker.sendMessage("c2", "the parked one");
    // `until`, not `waitFor`: waitFor resolves on a future TRANSITION event, and
    // c1 is already running by the time sendMessage has awaited.
    await until(() => broker.getStatus("c1") === "running");
    await until(() => broker.getStatus("c2") === "queued");

    const snap = broker.interruptionSnapshot();
    const byId = new Map(snap.map((s) => [s.chatId, s]));

    expect(byId.get("c1")?.status).toBe("running");
    expect(byId.get("c2")).toMatchObject({
      status: "queued",
      pending: [{ text: "the parked one" }],
    });
    // c3 has a session but was never sent anything — there is nothing to continue.
    expect(byId.has("c3")).toBe(false);

    gate.resolve();
    await Promise.all(["c1", "c2"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("keeps the authorship of an undelivered message the app composed", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    const parts = [{ kind: "brief" as const, label: "Queued wake", text: "check the PR" }];
    await broker.sendMessage("c1", "the running one");
    await broker.sendMessage("c2", "check the PR", { parts });
    await until(() => broker.getStatus("c2") === "queued");

    const c2 = broker.interruptionSnapshot().find((e) => e.chatId === "c2")!;
    expect(c2.pending).toMatchObject([{ text: "check the PR", parts }]);

    gate.resolve();
    await Promise.all(["c1", "c2"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("never reports the broker's own /clear — replaying it would wipe the resumed context", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    // Cap of 1: c2 parks as `queued`, and a queued session's outbox is NOT
    // flushed (a running one's is, immediately) — so this is the path on which
    // a control message actually survives to be captured.
    const broker = makeBroker(fn, 1);
    for (const id of ["c1", "c2"]) {
      await store.saveChat(chatFor(id));
      broker.create(chatFor(id));
    }
    await broker.sendMessage("c1", "the running one");
    await broker.sendMessage("c2", "the parked one");
    await until(() => broker.getStatus("c2") === "queued");

    // The human hits Clear context on the parked chat.
    broker.clearContext("c2");

    const c2 = broker.interruptionSnapshot().find((e) => e.chatId === "c2")!;
    // Their sentence, and ONLY their sentence. Captured and replayed, the
    // `/clear` would wipe the context of the session the resume just rebuilt
    // and leave a `/clear` row in the transcript that nobody typed.
    expect(c2.pending).toMatchObject([{ text: "the parked one" }]);

    gate.resolve();
    await Promise.all(["c1", "c2"].map((id) => broker.waitFor(id, "idle").catch(() => {})));
  });

  it("is EMPTY after dispose — which is why capture must run before it", async () => {
    const gate = deferred();
    const { fn } = makeFakeQuery(async () => {
      await gate.promise;
      return [assistantText("done"), resultMsg()];
    });
    const broker = makeBroker(fn, 1);
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    await broker.sendMessage("c1", "go");
    await until(() => broker.getStatus("c1") === "running");
    expect(broker.interruptionSnapshot()).toHaveLength(1);

    gate.resolve();
    await broker.dispose();

    // Teardown overwrote the status with `done` and emptied the outbox. Read
    // here instead of before, auto-resume is silently a no-op forever.
    expect(broker.interruptionSnapshot()).toEqual([]);
  });
});


describe("optional persona instructions", () => {
  it.each([false, true])("holds an in-flight send until persona persistence completes (warm=%s)", async (warm) => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const authored = new AuthoredConfigService({ globalRoot: join(dir, "global") });
    const broker = makeBroker(fn, 6, { authored });
    const chat = await store.saveChat(chatFor("racing-persona"));
    broker.create(chat);
    if (warm) {
      const idle = broker.waitFor(chat.id, "idle");
      await broker.sendMessage(chat.id, "warm up");
      await idle;
    }
    const sendPaused = deferred();
    const allowSend = deferred();
    const changePaused = deferred();
    const allowChange = deferred();
    const append = store.appendMessage.bind(store);
    vi.spyOn(store, "appendMessage").mockImplementation(async (row) => {
      const saved = await append(row);
      if (row.kind === "user" && row.text === "race") {
        sendPaused.resolve();
        await allowSend.promise;
      }
      return saved;
    });
    const patch = store.patchChat.bind(store);
    vi.spyOn(store, "patchChat").mockImplementation(async (id, value) => {
      if (typeof value !== "function" && value.personaId === "product-owner") {
        changePaused.resolve();
        await allowChange.promise;
      }
      return patch(id, value);
    });
    const send = broker.sendMessage(chat.id, "race");
    await sendPaused.promise;
    const change = broker.setPersona(chat.id, "product-owner");
    await changePaused.promise;
    const idle = broker.waitFor(chat.id, "idle");
    allowSend.resolve();
    let early: boolean;
    try {
      early = await Promise.race([
        send.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
      ]);
    } finally {
      allowChange.resolve();
    }
    await Promise.all([send, change]);
    await idle;
    expect(early!).toBe(false);
    expect(controllers.at(-1)!.pushed).toContain("race");
    expect(JSON.stringify(controllers.at(-1)!.options?.systemPrompt)).toContain("principal-level product owner");
  });

  it("waits for a persona selection before starting an immediately submitted message", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const authored = new AuthoredConfigService({ globalRoot: join(dir, "global") });
    const broker = makeBroker(fn, 6, { authored });
    const chat = await store.saveChat(chatFor("fast-persona"));
    broker.create(chat);
    const selected = broker.setPersona(chat.id, "product-owner");
    const idle = broker.waitFor(chat.id, "idle");
    await broker.sendMessage(chat.id, "verify the scope");
    await selected;
    await idle;
    expect(JSON.stringify(controllers[0]!.options?.systemPrompt)).toContain("principal-level product owner");
  });

  it("refuses to change roles during an active turn", async () => {
    let finish!: () => void;
    const paused = new Promise<void>((resolve) => { finish = resolve; });
    const { fn } = makeFakeQuery(async (t) => {
      await paused;
      return [assistantText(t), resultMsg()];
    });
    const authored = new AuthoredConfigService({ globalRoot: join(dir, "global") });
    const broker = makeBroker(fn, 6, { authored });
    const chat = await store.saveChat(chatFor("busy-persona"));
    broker.create(chat);
    const running = broker.waitFor(chat.id, "running");
    await broker.sendMessage(chat.id, "work");
    await running;
    await expect(broker.setPersona(chat.id, "product-owner")).rejects.toThrow("current turn");
    const idle = broker.waitFor(chat.id, "idle");
    finish();
    await idle;
    expect((await store.getChat(chat.id))!.personaId).toBeUndefined();
  });

  it("starts off, resumes with a selected persona, and removes it when turned off", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const authored = new AuthoredConfigService({ globalRoot: join(dir, "global") });
    const broker = makeBroker(fn, 6, { authored });
    const chat = await store.saveChat(chatFor("persona-chat"));
    broker.create(chat);
    async function turn(text: string) {
      const idle = broker.waitFor(chat.id, "idle");
      await broker.sendMessage(chat.id, text);
      await idle;
    }
    await turn("first");
    expect(JSON.stringify(controllers[0]!.options?.systemPrompt)).not.toContain("Selected persona:");
    const sessionId = (await store.getChat(chat.id))!.sessionId;
    await broker.setPersona(chat.id, "product-owner");
    expect((await store.getChat(chat.id))!.personaId).toBe("product-owner");
    await turn("second");
    expect(controllers[1]!.options?.resume).toBe(sessionId);
    expect(JSON.stringify(controllers[1]!.options?.systemPrompt)).toContain("principal-level product owner");
    await broker.setPersona(chat.id, null);
    await turn("third");
    expect((await store.getChat(chat.id))!.personaId).toBeUndefined();
    expect(JSON.stringify(controllers[2]!.options?.systemPrompt)).not.toContain("Selected persona:");
    expect((await store.readMessages(chat.id)).filter((r) => r.kind === "user")).toHaveLength(3);
  });

  it("restores the persona from the saved chat and rejects an unknown selection", async () => {
    const { fn, controllers } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const authored = new AuthoredConfigService({ globalRoot: join(dir, "global") });
    const broker = makeBroker(fn, 6, { authored });
    const chat = await store.saveChat({ ...chatFor("restored-persona"), personaId: "product-owner" });
    broker.resume(chat);
    await expect(broker.setPersona(chat.id, "missing")).rejects.toThrow("unavailable");
    expect((await store.getChat(chat.id))!.personaId).toBe("product-owner");
    const idle = broker.waitFor(chat.id, "idle");
    await broker.sendMessage(chat.id, "continue");
    await idle;
    expect(JSON.stringify(controllers[0]!.options?.systemPrompt)).toContain("principal-level product owner");
  });
});

describe("SessionBroker — prompt-free tools", () => {
  /** Run one turn whose script makes a single canUseTool call; report what happened. */
  async function oneCall(
    tool: string,
    chat: Chat,
    onPrompt?: (broker: SessionBroker, requestId: string) => void,
  ): Promise<{ result: unknown; prompted: boolean }> {
    let result: unknown;
    let prompted = false;
    const off = bus.on("permission-request", (e) => {
      prompted = true;
      onPrompt?.(broker, e.request.id);
    });
    const { fn } = makeFakeQuery(async (_text, ctl) => {
      result = await ctl.canUseTool!(tool, { x: 1 }, {});
      return [resultMsg()];
    });
    const broker = makeBroker(fn);
    await store.saveChat(chat);
    broker.create(chat);
    const idle = broker.waitFor(chat.id, "idle");
    await broker.sendMessage(chat.id, "go");
    await idle;
    off();
    return { result, prompted };
  }

  it("lets a default read-only tool through without a card", async () => {
    const { result, prompted } = await oneCall("mcp__dispatch-chat__chat_state", chatFor("c1"));
    expect(prompted).toBe(false);
    expect(result).toEqual({ behavior: "allow", updatedInput: { x: 1 } });
  });

  it("still prompts for a tool nobody listed", async () => {
    const { prompted } = await oneCall("mcp__other__thing", chatFor("c1"), (b, id) =>
      b.resolvePermission(id, { decision: "allow" }),
    );
    expect(prompted).toBe(true);
  });

  it("'Always allow' persists the tool, seeded from the defaults", async () => {
    await oneCall("mcp__other__thing", chatFor("c1"), (b, id) =>
      b.resolvePermission(id, { decision: "allow", remember: true }),
    );
    await until(async () =>
      Boolean((await store.getSettings()).autoAllowTools?.includes("mcp__other__thing")),
    );
    const saved = (await store.getSettings()).autoAllowTools ?? [];
    // The first remembered tool must not have revoked every default.
    expect(saved).toContain("mcp__dispatch-chat__chat_state");

    // …and the next chat that calls it is not asked.
    const again = await oneCall("mcp__other__thing", chatFor("c2"));
    expect(again.prompted).toBe(false);
  });

  it("refuses to remember a plan approval even when the wire says remember", async () => {
    // The client hides the button; this is the check that matters, because
    // `remember` arrives over the wire from any client.
    await oneCall("ExitPlanMode", chatFor("c1"), (b, id) =>
      b.resolvePermission(id, { decision: "allow", remember: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.getSettings()).autoAllowTools).toBeUndefined();
  });

  it("does not remember a shell from one card", async () => {
    await oneCall("Bash", chatFor("c1"), (b, id) =>
      b.resolvePermission(id, { decision: "allow", remember: true }),
    );
    // Give the (refused) write a chance to have happened if it were going to.
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.getSettings()).autoAllowTools).toBeUndefined();
  });

  it("adds a mode's list on top of the app's", async () => {
    await store.saveSettings({ ...(await store.getSettings()), autoAllowTools: [] });
    await store.saveMode({
      id: "sweeper",
      name: "Sweeper",
      permissionMode: "default",
      autoAllowTools: ["mcp__other"],
      scope: "global",
    });
    const { prompted } = await oneCall("mcp__other__thing", { ...chatFor("c1"), modeId: "sweeper" });
    expect(prompted).toBe(false);
  });

  it("keeps write tools asking in plan mode even when listed", async () => {
    await store.saveSettings({ ...(await store.getSettings()), autoAllowTools: ["Edit"] });
    const { prompted } = await oneCall("Edit", { ...chatFor("c1"), modeId: "plan" }, (b, id) =>
      b.resolvePermission(id, { decision: "deny" }),
    );
    expect(prompted).toBe(true);
  });
});

describe("SessionBroker — compact threshold on the Claude loop", () => {
  function compactBoundary(pre: number, post: number) {
    return {
      type: "system",
      subtype: "compact_boundary",
      session_id: "sess-1",
      uuid: "cb-uuid",
      compact_metadata: { trigger: "auto", pre_tokens: pre, post_tokens: post },
    };
  }

  async function withThresholds(perModel: Record<string, number>) {
    await store.saveSettings({
      ...(await store.getSettings()),
      autoCompact: { enabled: true, perModel },
    });
  }

  it("hands the CLI a window that puts its OWN trigger at the threshold", async () => {
    // The turn-end check alone let one agentic turn run from 100k to 720k: the
    // turn never ended, so nothing ever checked. The CLI's trigger runs between
    // requests, and it fires `CLAUDE_COMPACT_HEADROOM` short of its window.
    await withThresholds({ sonnet: 100_000 });
    let opts: Record<string, unknown> | undefined;
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker((params) => {
      opts = params.options as Record<string, unknown>;
      return fn(params);
    });
    const chat = { ...chatFor("c1"), model: "sonnet" };
    await store.saveChat(chat);
    broker.create(chat);
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    expect(opts?.settings).toMatchObject({ autoCompactEnabled: true, autoCompactWindow: 133_000 });
  });

  it("records a compact_boundary and moves the meter to the CLI's live total", async () => {
    await withThresholds({ sonnet: 100_000 });
    const { fn } = makeFakeQuery(() => [
      compactBoundary(99_776, 7_702),
      assistantText("ok"),
      resultMsg(),
    ]);
    const broker = makeBroker((params) => {
      const q = fn(params) as unknown as Record<string, unknown>;
      // post_tokens leaves out the system prompt and tools; the breakdown doesn't.
      q.getContextUsage = async () => ({ totalTokens: 27_575, maxTokens: 133_000 });
      return q as unknown as ReturnType<QueryFn>;
    });
    const chat = { ...chatFor("c1"), model: "sonnet" };
    await store.saveChat(chat);
    broker.create(chat);
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    const rows = await store.readMessages("c1");
    const compact = rows.find((r) => r.kind === "system" && r.subtype === "compact");
    expect(compact).toMatchObject({
      text: "Context auto-compacted · 100k → 28k tokens",
      data: { trigger: "auto", preTokens: 99_776, postTokens: 27_575 },
    });
    // The meter's denominator is the threshold the user set, not the 133k
    // window it was translated into.
    const result = rows.findLast((r) => r.kind === "result");
    expect(result).toMatchObject({ contextTokens: 27_575, contextWindow: 100_000 });
  });

  it("respawns an idle runtime, resumed, when a model switch moves its threshold", async () => {
    // `applyFlagSettings({ autoCompactWindow })` is accepted by the CLI and
    // changes nothing, so the window a query was spawned with is the one it keeps.
    await withThresholds({ sonnet: 100_000, haiku: 150_000 });
    const spawned: Record<string, unknown>[] = [];
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker((params) => {
      spawned.push(params.options as Record<string, unknown>);
      return fn(params);
    });
    const chat = { ...chatFor("c1"), model: "sonnet" };
    await store.saveChat(chat);
    broker.create(chat);
    const idle = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hello");
    await idle;

    await broker.setModel("c1", "haiku");
    await broker.sendMessage("c1", "again");
    // Not `waitFor(idle)`: retiring the old runtime settles it to idle first.
    await until(() => spawned.length === 2);
    await until(async () => (await store.readMessages("c1")).filter((r) => r.kind === "result").length === 2);

    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.settings).toMatchObject({ autoCompactWindow: 183_000 });
    expect(spawned[1]?.resume).toBeTruthy();
  });

  it("keeps the runtime when nothing moved the threshold", async () => {
    await withThresholds({ sonnet: 100_000 });
    const spawned: unknown[] = [];
    const { fn } = makeFakeQuery(() => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker((params) => {
      spawned.push(params.options);
      return fn(params);
    });
    const chat = { ...chatFor("c1"), model: "sonnet" };
    await store.saveChat(chat);
    broker.create(chat);
    for (const text of ["one", "two", "three"]) {
      const idle = broker.waitFor("c1", "idle");
      await broker.sendMessage("c1", text);
      await idle;
    }
    expect(spawned).toHaveLength(1);
  });
});

describe("SessionBroker — MCP placement (E7)", () => {
  const MAC = "remote-host/cvx-mac";

  async function build(opts: { pin?: string; canHost?: boolean; overrides?: Record<string, string> }) {
    const repo = await mkdtemp(join(tmpdir(), "cm-placement-repo-"));
    tempDirs.push(repo);
    await store.saveProject({
      id: "p1", name: "P", repoPath: repo, worktreeRoot: join(repo, "..", "wt"),
      defaultBranch: "main", subApps: [], createdAt: 1,
    });
    const placed: Array<{ backendId: string; name: string }> = [];
    const { fn } = makeFakeQuery((t) => [assistantText(t), resultMsg()]);
    const broker = makeBroker(fn, 6, {
      projectConfig: {
        getAgent: () => null,
        getMode: () => null,
        buildInstructionsInjection: () => null,
        getMcpServers: () => ({}),
        getSkills: () => [],
        // Explicit, so the auto gate (a sub-app with a url) is not what is under test.
        getBrowserConfig: () => ({ servers: ["playwright"], headless: true, engine: "chrome", viewport: "1280x800", location: "terminal" }),
      } as never,
      terminalBackends: {
        size: 1,
        chatIdle: () => {},
        agentNote: async () => undefined,
        ports: () => [],
        canHostProcesses: (id: string) => id === MAC && opts.canHost !== false,
        defaultBackendOf: (c: { terminalBackend?: string }) => c.terminalBackend,
        labelOf: (id: string) => (id === MAC ? "CVX Mac" : undefined),
      } as never,
      mcpPlacement: {
        socketPath: "\\.\pipe\dispatch-mcp-relay-test",
        place: (backendId: string, spec: { name: string }) => {
          placed.push({ backendId, name: spec.name });
          return { token: "tok" };
        },
      } as never,
    });
    const chat = { ...chatFor("c1", "p1"), ...(opts.pin ? { terminalBackend: opts.pin } : {}), ...(opts.overrides ? { mcpLocations: opts.overrides } : {}) };
    await store.saveChat(chat);
    broker.create(chat);
    const session = (broker as unknown as { sessions: Map<string, unknown> }).sessions.get("c1");
    const options = await (
      broker as unknown as { buildOptions(s: unknown): Promise<{ mcpServers: Record<string, { args?: string[] }>; append: string }> }
    ).buildOptions(session);
    return { options, placed };
  }

  it("a chat whose terminals run on a Mac gets its browser relayed there, and is told so", async () => {
    const { options, placed } = await build({ pin: MAC });
    expect(placed).toEqual([{ backendId: MAC, name: "playwright" }]);
    expect(options.mcpServers.playwright!.args).toContain("--relay");
    expect(options.append).toContain("# Where your MCP servers run");
    expect(options.append).toContain("`playwright` run on CVX Mac (`remote-host/cvx-mac`)");
  });

  it("a local chat, or one on a backend that cannot host processes, keeps the local browser and no note", async () => {
    for (const o of [{}, { pin: MAC, canHost: false }]) {
      const { options, placed } = await build(o);
      expect(placed).toEqual([]);
      expect(options.mcpServers.playwright!.args).not.toContain("--relay");
      expect(options.append).not.toContain("Where your MCP servers run");
    }
  });

  it("the chat's own mcpLocations beats the project's browser.location", async () => {
    const { placed } = await build({ pin: MAC, overrides: { playwright: "local" } });
    expect(placed).toEqual([]);
  });

  it("keeps a relayed server on its machine when a secret it uses is rotated", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cm-placement-refresh-"));
    const secretsDir = await mkdtemp(join(tmpdir(), "cm-placement-secrets-"));
    tempDirs.push(repo, secretsDir);
    await store.saveProject({
      id: "p1", name: "P", repoPath: repo, worktreeRoot: join(repo, "..", "wt"),
      defaultBranch: "main", subApps: [], createdAt: 1,
    });
    const secrets = new SecretsService({ configDir: secretsDir, protector: plainKeyProtector });
    await secrets.set({ name: "KEY", scope: "project", projectId: "p1" }, "old");
    const placed: Array<{ backendId: string; name: string; env?: Record<string, string> }> = [];
    const broker = makeBroker(makeFakeQuery(() => [resultMsg()]).fn, 6, {
      secrets,
      projectConfig: {
        getAgent: () => null,
        getMode: () => null,
        buildInstructionsInjection: () => null,
        getMcpServers: () => ({
          remote: { command: "tool", env: { KEY: "${secret:KEY}" }, location: MAC },
          here: { command: "tool", env: { KEY: "${secret:KEY}" } },
        }),
        getSkills: () => [],
      } as never,
      terminalBackends: {
        size: 1,
        chatIdle: () => {},
        agentNote: async () => undefined,
        ports: () => [],
        canHostProcesses: (id: string) => id === MAC,
        defaultBackendOf: () => undefined,
        labelOf: () => "CVX Mac",
      } as never,
      mcpPlacement: {
        socketPath: "/relay.sock",
        place: (backendId: string, spec: { name: string; env?: Record<string, string> }) => {
          placed.push({ backendId, name: spec.name, env: spec.env });
          return { token: `tok-${placed.length}` };
        },
      } as never,
    });
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));
    type Servers = Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
    const session = (broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
    const started = await (
      broker as unknown as { buildOptions(s: unknown): Promise<{ mcpServers: Servers }> }
    ).buildOptions(session);
    expect(started.mcpServers.remote!.args).toContain("--relay");
    expect(placed).toEqual([{ backendId: MAC, name: "remote", env: { KEY: "old" } }]);

    const updateMcpServers = vi.fn(async (_servers: Servers) => {});
    session.harnessSession = { updateMcpServers };
    await secrets.set({ name: "KEY", scope: "project", projectId: "p1" }, "new");
    expect(await broker.refreshMcpServers("p1", ["remote", "here"])).toEqual({ refreshed: ["c1"], nextSession: [] });

    // The runtime still gets the relay shim, and the machine gets the new value:
    // handing over the definition itself started the server on THIS machine.
    const swapped = updateMcpServers.mock.calls[0]![0];
    expect(swapped.remote!.args).toContain("--relay");
    expect(placed[1]).toEqual({ backendId: MAC, name: "remote", env: { KEY: "new" } });
    expect(swapped.here).toMatchObject({ command: "tool", env: { KEY: "new" } });
    expect(placed).toHaveLength(2);
  });
});

describe("SessionBroker — plugin agent tools (E8)", () => {
  it("hands a session every plugin's tool server, bound to its chat, beside Dispatch's own", async () => {
    const { PluginToolRegistry } = await import("../plugins/tools.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const reg = new PluginToolRegistry();
    const seen: Array<{ chatId: string; projectId?: string }> = [];
    reg.register("remote-host", "Remote host", {
      name: "machine_status",
      description: "Report the machine's status.",
      handler: (_a, call) => {
        seen.push({ chatId: call.chatId, projectId: call.projectId });
        return "up";
      },
    });
    const { fn, controllers } = makeFakeQuery(async () => [assistantText("ok"), resultMsg()]);
    const broker = makeBroker(fn, 6, { pluginTools: reg });
    await store.saveChat(chatFor("c1"));
    broker.create(chatFor("c1"));
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const servers = (controllers[0]!.options as { mcpServers?: Record<string, { type?: string; instance?: unknown }> })
      .mcpServers!;
    expect(Object.keys(servers)).toContain("dispatch-plugin-remote-host");
    expect(Object.keys(servers)).toContain("dispatch-session");
    expect(servers["dispatch-plugin-remote-host"]!.type).toBe("sdk");

    // The instance Claude would connect to answers for THIS chat.
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await (servers["dispatch-plugin-remote-host"]!.instance as McpServerLike).connect(serverSide);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(clientSide);
    await client.callTool({ name: "machine_status", arguments: {} });
    await client.close();
    expect(seen).toEqual([{ chatId: "c1", projectId: "p1" }]);
  });
});

type McpServerLike = { connect(t: unknown): Promise<void> };
