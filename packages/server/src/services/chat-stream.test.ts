/**
 * The chat stream's engine without HTTP: what one connection is sent, and —
 * the part that is easy to get wrong — what a RECONNECT is sent, given the
 * cursor of the last frame it saw. "No gaps, no duplicates" is asserted by
 * joining every text delta a caller received across both connections and
 * comparing it with what the model wrote.
 */
import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatStatus, IntegrationStreamEvents } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import {
  ChatStreamConnection,
  ChatStreamService,
  decodeStreamCursor,
  encodeStreamCursor,
  streamRow,
  toolLabel,
} from "./chat-stream.js";

const CHAT = "chat-1";

type Frame = { [K in keyof IntegrationStreamEvents]: { event: K; data: IntegrationStreamEvents[K]; id: string } }[keyof IntegrationStreamEvents];

function harness(opts: { status?: ChatStatus } = {}) {
  const bus = new EventBus();
  const rows: ChatMessage[] = [];
  /** When set, `readMessages` waits for it — to land events mid-replay. */
  let gate: Promise<void> | null = null;
  const timers: (() => void)[] = [];
  let status: ChatStatus | undefined = opts.status;
  const svc = new ChatStreamService({
    bus,
    store: {
      readMessages: async (_chatId: string, o: { limit?: number } = {}) => {
        if (gate) await gate;
        return o.limit ? rows.slice(-o.limit) : rows.slice();
      },
    },
    getStatus: () => status,
    hasPendingWork: () => false,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => {},
  });
  svc.start();

  /** Persist then publish, the order the broker uses. */
  const land = (row: ChatMessage): void => {
    rows.push(row);
    bus.publish({ type: "chat-message", chatId: CHAT, message: row });
  };
  const chunk = (messageId: string, delta: string, channel: "text" | "thinking" = "text"): void =>
    bus.publish({ type: "message-chunk", chatId: CHAT, messageId, delta, channel });
  const setStatus = (s: ChatStatus): void => {
    status = s;
    bus.publish({ type: "chat-status", chatId: CHAT, status: s });
  };

  async function connect(resume?: { cursor?: string; afterRowId?: string }, o: { thinking?: boolean; kinds?: string[] } = {}) {
    const frames: Frame[] = [];
    let ended = false;
    const conn = new ChatStreamConnection(svc, {
      chatId: CHAT,
      fallbackStatus: "idle",
      thinking: o.thinking ?? false,
      kinds: new Set(o.kinds ?? ["user", "assistant", "tool_use", "tool_result", "result"]),
      send: (event, data, id) => frames.push({ event, data, id } as Frame),
      onEnd: () => {
        ended = true;
      },
    });
    await conn.open(resume);
    return {
      conn,
      frames,
      get ended() {
        return ended;
      },
      lastId: () => frames.at(-1)!.id,
      text: (messageId: string) =>
        frames
          .filter((f): f is Extract<Frame, { event: "delta" }> => f.event === "delta" && f.data.messageId === messageId && f.data.channel === "text")
          .map((f) => f.data.delta)
          .join(""),
      of: <K extends Frame["event"]>(event: K) => frames.filter((f) => f.event === event) as Extract<Frame, { event: K }>[],
    };
  }

  return {
    bus, svc, rows, land, chunk, setStatus, connect, timers,
    hold: () => {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      return () => {
        gate = null;
        open();
      };
    },
  };
}

const user = (id: string, text: string): ChatMessage => ({ id, chatId: CHAT, ts: 1, kind: "user", text });
const assistant = (id: string, text: string): ChatMessage => ({ id, chatId: CHAT, ts: 2, kind: "assistant", text });

describe("ChatStreamConnection — live", () => {
  it("opens with ready and status, then sends deltas with offsets and the row that supersedes them", async () => {
    const h = harness({ status: "running" });
    h.land(user("u1", "hi"));
    const c = await h.connect();
    expect(c.frames.map((f) => f.event)).toEqual(["ready", "status"]);
    expect(c.of("ready")[0]!.data).toEqual({ chatId: CHAT, lastRowId: "u1", resumed: false });
    expect(c.of("status")[0]!.data).toMatchObject({ status: "running", blockedOnHuman: false });

    h.chunk("a1", "Hel");
    h.chunk("a1", "lo");
    expect(c.of("delta").map((f) => f.data)).toEqual([
      { messageId: "a1", channel: "text", offset: 0, delta: "Hel" },
      { messageId: "a1", channel: "text", offset: 3, delta: "lo" },
    ]);
    h.land(assistant("a1", "Hello"));
    expect(c.of("row").at(-1)!.data).toMatchObject({ id: "a1", kind: "assistant", text: "Hello" });
    // The finished row ends the buffer — and the cursor stops carrying its offset.
    expect(h.svc.inflight(CHAT)).toEqual([]);
    expect(decodeStreamCursor(c.lastId())).toEqual({ c: CHAT, r: "a1" });
  });

  it("reports awaiting-input as blocked on the human, and settles once the turn is over", async () => {
    const h = harness();
    const c = await h.connect();
    h.setStatus("running");
    h.setStatus("awaiting-input");
    expect(c.of("status").at(-1)!.data).toMatchObject({ status: "awaiting-input", blockedOnHuman: true });
    h.setStatus("idle");
    expect(c.of("settled")).toHaveLength(0);
    // The settle window elapses.
    for (const fn of h.timers.splice(0)) fn();
    expect(c.of("settled").map((f) => f.data)).toEqual([{ status: "idle" }]);
  });

  it("filters rows by kind but still advances the cursor past them", async () => {
    const h = harness();
    const c = await h.connect(undefined, { kinds: ["assistant"] });
    h.land(user("u1", "hi"));
    h.land(assistant("a1", "yo"));
    expect(c.of("row").map((f) => f.data.id)).toEqual(["a1"]);
    h.land(user("u2", "again"));
    h.setStatus("running");
    expect(decodeStreamCursor(c.lastId())!.r).toBe("u2");
  });

  it("withholds thinking unless asked", async () => {
    const h = harness({ status: "running" });
    const plain = await h.connect();
    const deep = await h.connect(undefined, { thinking: true });
    h.chunk("a1", "hmm", "thinking");
    h.chunk("a1", "ok");
    expect(plain.of("delta").map((f) => f.data.channel)).toEqual(["text"]);
    expect(deep.of("delta").map((f) => f.data.channel)).toEqual(["thinking", "text"]);
  });

  it("ends on chat deletion", async () => {
    const h = harness();
    const c = await h.connect();
    h.bus.publish({ type: "chat-deleted", chatId: CHAT });
    expect(c.of("end").map((f) => f.data)).toEqual([{ reason: "deleted" }]);
    expect(c.ended).toBe(true);
  });
});

describe("ChatStreamConnection — resume", () => {
  it("picks up mid-reply with exactly the characters written while disconnected", async () => {
    const h = harness({ status: "running" });
    h.land(user("u1", "write a haiku"));
    const first = await h.connect();
    h.chunk("a1", "An old ");
    h.chunk("a1", "silent ");
    const cursor = first.lastId();
    first.conn.close();
    // Written while nobody is connected.
    h.chunk("a1", "pond, a ");
    h.chunk("a1", "frog");

    const second = await h.connect({ cursor });
    expect(second.of("ready")[0]!.data).toMatchObject({ resumed: true, lastRowId: "u1" });
    expect(second.of("row")).toHaveLength(0);
    h.chunk("a1", " jumps");
    expect(first.text("a1") + second.text("a1")).toBe("An old silent pond, a frog jumps");
    expect(second.of("delta")[0]!.data.offset).toBe("An old silent ".length);
  });

  it("replays rows after the cursor — and a reply that finished while away arrives as its row", async () => {
    const h = harness({ status: "running" });
    h.land(user("u1", "q"));
    const first = await h.connect();
    h.chunk("a1", "par");
    const cursor = first.lastId();
    first.conn.close();
    h.chunk("a1", "tial");
    h.land(assistant("a1", "partial"));
    h.land(user("u2", "next"));

    const second = await h.connect({ cursor });
    expect(second.of("row").map((f) => f.data.id)).toEqual(["a1", "u2"]);
    // The row supersedes; no delta repeats or completes the old buffer.
    expect(second.of("delta")).toHaveLength(0);
  });

  it("does not duplicate a row that lands while the replay is reading the transcript", async () => {
    const h = harness();
    h.land(user("u1", "q"));
    const first = await h.connect();
    const cursor = first.lastId();
    first.conn.close();
    h.land(assistant("a1", "one"));

    const open = h.hold();
    const pending = h.connect({ cursor });
    // Persisted and published while the replay's read is in flight: it is
    // both in the transcript the replay reads and in the live queue.
    h.land(assistant("a2", "two"));
    open();
    const second = await pending;
    expect(second.of("row").map((f) => f.data.id)).toEqual(["a1", "a2"]);
  });

  it("does not repeat characters that arrive while the replay is reading", async () => {
    const h = harness({ status: "running" });
    const first = await h.connect();
    h.chunk("a1", "abc");
    const cursor = first.lastId();
    first.conn.close();
    const open = h.hold();
    const pending = h.connect({ cursor });
    h.chunk("a1", "def");
    open();
    const second = await pending;
    h.chunk("a1", "ghi");
    expect(first.text("a1") + second.text("a1")).toBe("abcdefghi");
  });

  it("starts from a row id with `after`", async () => {
    const h = harness();
    h.land(user("u1", "a"));
    h.land(assistant("a1", "b"));
    h.land(user("u2", "c"));
    const c = await h.connect({ afterRowId: "u1" });
    expect(c.of("row").map((f) => f.data.id)).toEqual(["a1", "u2"]);
  });

  it("resets a cursor it cannot honour, and carries on from now", async () => {
    const h = harness();
    h.land(user("u1", "a"));
    const garbage = await h.connect({ cursor: "not-a-cursor" });
    expect(garbage.of("reset")[0]!.data).toEqual({ reason: "bad-cursor", lastRowId: "u1" });

    const foreign = await h.connect({ cursor: encodeStreamCursor({ c: "other-chat", r: "u1" }) });
    expect(foreign.of("reset")[0]!.data.reason).toBe("bad-cursor");

    const unknown = await h.connect({ cursor: encodeStreamCursor({ c: CHAT, r: "gone" }) });
    expect(unknown.of("reset")[0]!.data.reason).toBe("cursor-not-found");
    expect(unknown.of("row")).toHaveLength(0);
    h.land(assistant("a1", "live"));
    expect(unknown.of("row").map((f) => f.data.id)).toEqual(["a1"]);
  });

  it("drops a cursor's offset for a reply that is no longer in flight", async () => {
    const h = harness();
    h.land(user("u1", "a"));
    const c = await h.connect({ cursor: encodeStreamCursor({ c: CHAT, r: "u1", d: [["ghost", 10, 0]] }) });
    expect(decodeStreamCursor(c.lastId())).toEqual({ c: CHAT, r: "u1" });
  });
});

describe("admission", () => {
  it("caps streams per caller; a reconnect to the same chat replaces the oldest", () => {
    const h = harness();
    const closed: string[] = [];
    const releases: Record<string, () => void> = {};
    const open = (name: string, chatId: string) => {
      const a = h.svc.admit("token:t", chatId, 2, () => {
        closed.push(name);
        releases[name]!();
      });
      if (a) releases[name] = a.release;
      return a;
    };
    expect(open("one", "c1")).not.toBeNull();
    expect(open("two", "c2")).not.toBeNull();
    expect(open("three", "c3")).toBeNull();
    expect(open("again", "c1")).not.toBeNull();
    expect(closed).toEqual(["one"]);
    expect(h.svc.openCount("token:t")).toBe(2);
    // Another caller has its own budget.
    expect(h.svc.admit("token:u", "c3", 2, () => {})).not.toBeNull();
  });
});

describe("projection", () => {
  it("labels tools with their target, MCP names unmangled", () => {
    expect(toolLabel("Read", { file_path: "src/app.ts" })).toBe("Read: src/app.ts");
    expect(toolLabel("Bash", { command: "pnpm   test\n--run" })).toBe("Bash: pnpm test --run");
    expect(toolLabel("mcp__dispatch-chat__chat_send", { chatId: "x" })).toBe("dispatch-chat/chat_send");
  });

  it("sends prose whole and tool output as a clipped preview", () => {
    const long = "x".repeat(1000);
    expect(streamRow({ id: "r", chatId: CHAT, ts: 1, kind: "tool_result", toolUseId: "t", ok: true, content: [{ type: "text", text: long }] }, { thinking: false }))
      .toMatchObject({ kind: "tool_result", toolUseId: "t", ok: true, preview: `${"x".repeat(300)}…` });
    expect(streamRow({ id: "u", chatId: CHAT, ts: 1, kind: "user", text: long, origin: "channel", channel: { name: "Genie" } }, { thinking: false }))
      .toMatchObject({ text: long, origin: "channel", sender: "Genie" });
    expect(streamRow({ id: "a", chatId: CHAT, ts: 1, kind: "assistant", text: "t", thinking: "secret" }, { thinking: false }).thinking).toBeUndefined();
  });
});
