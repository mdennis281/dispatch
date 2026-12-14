import { describe, it, expect } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  BROWSER_TAKEOVER_ANSWERS,
  BROWSER_TAKEOVER_REASON_MAX,
  type BrowserPreviewStatus,
  type BrowserTakeoverPayload,
} from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import {
  browserTakeoverQuestion,
  createManagerMcpServers,
  createManagerTools,
  managerToolDescriptors,
  pickTakeoverServer,
  type ManagerBrowserTakeoverResult,
  type ManagerMcpBroker,
  type ManagerMcpContext,
} from "./manager-mcp.js";

const bus = new EventBus();

function fakeBroker(over: Partial<ManagerMcpBroker> = {}): ManagerMcpBroker {
  return {
    has: () => true,
    getStatus: () => "running",
    getContextUsage: async () => null,
    compact: () => {},
    markPrWatched: () => {},
    acquireSlot: async () => {},
    noteWaitingOn: () => {},
    askUser: async () => ({ status: "declined" }),
    requestHumanReview: async () => ({ status: "dismissed" }),
    ...over,
  };
}

const live = (server: "playwright" | "chrome-devtools", pages = 1): BrowserPreviewStatus["servers"][number] => ({
  server,
  state: "live",
  targets: Array.from({ length: pages }, (_, i) => ({ id: `t${i}`, title: `Login ${i}`, url: `https://example.test/${i}` })),
});

const statusOf = (...servers: BrowserPreviewStatus["servers"]): BrowserPreviewStatus => ({ chatId: "c1", servers });

function text(res: CallToolResult): string {
  const first = res.content[0];
  return first && first.type === "text" ? first.text : "";
}

const registeredNames = (ctx: ManagerMcpContext): string[] =>
  Object.values(createManagerMcpServers(ctx)).flatMap((server) =>
    Object.keys((server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {}),
  );

/** A tool wired to a fixed probe answer and a broker that records what it was asked. */
function takeoverTool(status: BrowserPreviewStatus, result: ManagerBrowserTakeoverResult = { status: "resolved", outcome: "done" }) {
  const asked: { takeover: BrowserTakeoverPayload; signal?: AbortSignal }[] = [];
  const broker = fakeBroker({
    requestBrowserTakeover: async (_chatId, takeover, signal) => {
      asked.push({ takeover, signal });
      return result;
    },
  });
  const tools = createManagerTools({
    chatId: "c1",
    bus,
    broker,
    browserTakeover: { servers: ["playwright", "chrome-devtools"], status: async () => status },
  });
  return { tool: tools.requestBrowserTakeover, asked };
}

describe("request_browser_takeover — who gets it", () => {
  const broker = fakeBroker({ requestBrowserTakeover: async () => ({ status: "resolved", outcome: "done" }) });

  it("is absent from a session with no bundled browser attached", () => {
    expect(registeredNames({ chatId: "c1", bus, broker })).not.toContain("request_browser_takeover");
  });

  it("is absent when no attached browser has a preview", () => {
    expect(
      registeredNames({ chatId: "c1", bus, broker, browserTakeover: { servers: [], status: async () => statusOf() } }),
    ).not.toContain("request_browser_takeover");
  });

  it("is offered on the confirm server when a previewable browser is attached", () => {
    const servers = createManagerMcpServers({
      chatId: "c1",
      bus,
      broker,
      browserTakeover: { servers: ["playwright"], status: async () => statusOf() },
    });
    const confirm = servers["dispatch-confirm"] as unknown as { _registeredTools: Record<string, unknown> };
    expect(Object.keys(confirm._registeredTools)).toContain("request_browser_takeover");
  });

  it("tells the agent to open the page first and to re-read it afterwards, and caps the reason", () => {
    const tool = managerToolDescriptors().find((t) => t.name === "request_browser_takeover")!;
    expect(tool.category).toBe("confirm");
    expect(tool.description).toContain("open the page they need BEFORE calling");
    expect(tool.description).toContain("re-read it (browser_snapshot / take_snapshot)");
    const props = tool.inputSchema.properties as Record<string, { maxLength?: number }>;
    expect(props.reason?.maxLength).toBe(BROWSER_TAKEOVER_REASON_MAX);
    expect((tool.inputSchema.required as string[] | undefined) ?? []).toEqual(["reason"]);
  });
});

describe("pickTakeoverServer — refusing a card the human cannot act on", () => {
  const both = ["playwright", "chrome-devtools"] as const;

  it("refuses when nothing has been opened yet, naming how to open a page", () => {
    const r = pickTakeoverServer([...both], statusOf());
    expect(r).toHaveProperty("refusal");
    expect((r as { refusal: string }).refusal).toContain("No browser is open");
    expect((r as { refusal: string }).refusal).toContain("browser_navigate");
  });

  it("refuses when the server is up but its browser is closed", () => {
    const r = pickTakeoverServer(["playwright"], statusOf({ server: "playwright", state: "no-browser", targets: [] }));
    expect((r as { refusal: string }).refusal).toContain("No browser is open");
  });

  it("refuses a browser on another machine and points at ask_user", () => {
    const r = pickTakeoverServer(["playwright"], statusOf({ server: "playwright", state: "remote", targets: [] }));
    expect((r as { refusal: string }).refusal).toContain("another machine");
    expect((r as { refusal: string }).refusal).toContain("ask_user");
  });

  it("refuses a named server that has no preview in this session", () => {
    const r = pickTakeoverServer(["chrome-devtools"], statusOf(live("chrome-devtools")), "playwright");
    expect((r as { refusal: string }).refusal).toContain("no live preview");
    expect((r as { refusal: string }).refusal).toContain("Use chrome-devtools");
  });

  it("asks which one when both are open and none was named", () => {
    const r = pickTakeoverServer([...both], statusOf(live("playwright"), live("chrome-devtools")));
    expect((r as { refusal: string }).refusal).toContain("ambiguous");
    expect(pickTakeoverServer([...both], statusOf(live("playwright"), live("chrome-devtools")), "chrome-devtools")).toMatchObject({
      server: "chrome-devtools",
    });
  });

  it("ignores a live browser this session was not offered (a shadowed or placed server)", () => {
    const r = pickTakeoverServer(["chrome-devtools"], statusOf(live("playwright")));
    expect(r).toHaveProperty("refusal");
  });

  it("names the page only when there is exactly one", () => {
    expect(pickTakeoverServer(["playwright"], statusOf(live("playwright", 1)))).toEqual({
      server: "playwright",
      page: { title: "Login 0", url: "https://example.test/0" },
    });
    expect(pickTakeoverServer(["playwright"], statusOf(live("playwright", 2)))).toEqual({ server: "playwright" });
  });
});

describe("request_browser_takeover — the call", () => {
  const args = {
    reason: "Log in with your account, then hand back.",
    server: undefined as "playwright" | "chrome-devtools" | undefined,
  };

  it("returns at once with the refusal and puts no card up when there is no browser", async () => {
    const { tool, asked } = takeoverTool(statusOf());
    const res = await tool.handler(args, {});
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Open the page they need first");
    expect(asked).toEqual([]);
  });

  it("raises the card for the live server, with the page and the call's signal", async () => {
    const controller = new AbortController();
    const { tool, asked } = takeoverTool(statusOf(live("chrome-devtools")));
    await tool.handler(args, { signal: controller.signal });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.takeover).toEqual({
      reason: args.reason,
      server: "chrome-devtools",
      page: { title: "Login 0", url: "https://example.test/0" },
    });
    expect(asked[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("on done: hands back the note and tells the agent to re-read the page", async () => {
    const { tool } = takeoverTool(statusOf(live("playwright")), { status: "resolved", outcome: "done", note: "used the test account" });
    const res = await tool.handler(args, {});
    expect(res.isError).toBeFalsy();
    const out = text(res);
    expect(out).toContain("handed it back");
    expect(out).toContain('"used the test account"');
    expect(out).toContain("browser_snapshot");
    expect(out).toContain("stale");
    expect(out).toContain('"outcome":"done"');
  });

  it("on can't: says so and tells the agent not to ask again", async () => {
    const { tool } = takeoverTool(statusOf(live("playwright")), { status: "resolved", outcome: "cant", note: "no 2FA device" });
    const out = text(await tool.handler(args, {}));
    expect(out).toContain("could NOT do it");
    expect(out).toContain('"no 2FA device"');
    expect(out).toContain("Don't ask again");
    expect(out).toContain('"outcome":"cant"');
  });

  it("a withdrawn card (stopped turn) is not a handback", async () => {
    const { tool } = takeoverTool(statusOf(live("playwright")), { status: "dismissed", message: "Interrupted." });
    const out = text(await tool.handler(args, {}));
    expect(out).toContain("withdrawn");
    expect(out).toContain("Interrupted.");
    expect(out).toContain("Don't assume the step was done");
  });
});

describe("browserTakeoverQuestion — what an older client shows", () => {
  it("is answerable on its own: the reason, how to open the browser, both outcomes", () => {
    const q = browserTakeoverQuestion({ reason: "Solve the captcha.", server: "playwright", page: { title: "Sign in", url: "https://x.test" } });
    expect(q.question).toContain("Solve the captcha.");
    expect(q.question).toContain("Take over");
    expect(q.question).toContain("https://x.test");
    expect(q.options.map((o) => o.label)).toEqual([BROWSER_TAKEOVER_ANSWERS.done, BROWSER_TAKEOVER_ANSWERS.cant]);
  });
});
