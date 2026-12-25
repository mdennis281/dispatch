import { describe, it, expect, beforeEach } from "vitest";
import type { ChatMessage, PermissionRequest } from "@dispatch/shared";
import {
  useMessages,
  selectContextTokens,
  selectContextWindow,
  MAX_WINDOW_ROWS,
  TRIM_SLACK,
} from "./messages.js";

const CHAT = "c1";

/** Count the chat's live streaming buffers (what MessageList turns into StreamingRows). */
function streamKeys(chatId = CHAT): string[] {
  const prefix = `${chatId}:`;
  return Object.keys(useMessages.getState().streaming).filter((k) => k.startsWith(prefix));
}

function assistantRow(id: string, text: string): ChatMessage {
  return { kind: "assistant", id, chatId: CHAT, ts: Date.now(), text };
}

function resultRow(
  id: string,
  usage: { contextTokens?: number; contextWindow?: number } = {},
): ChatMessage {
  return {
    kind: "result",
    id,
    chatId: CHAT,
    ts: Date.now(),
    subtype: "success",
    isError: false,
    ...usage,
  };
}

describe("messages store — streaming buffer pruning (BUG A regression)", () => {
  beforeEach(() => {
    useMessages.setState({ byChat: {}, streaming: {} });
  });

  it("prunes a streamRow when its finalized assistant chat-message arrives (same id)", () => {
    const st = useMessages.getState();
    st.chunk(CHAT, "m1", "Hello, wor", "text");
    expect(streamKeys()).toEqual([`${CHAT}:m1`]);

    // The finalized row lands with the SAME id → its buffer must be dropped.
    st.append(CHAT, assistantRow("m1", "Hello, world"));
    expect(streamKeys()).toEqual([]);
  });

  it("clears ALL of a chat's streamRows on turn end (a `result` row)", () => {
    const st = useMessages.getState();
    // Simulate several assistant messages that streamed but whose finalized rows
    // never landed (interrupt/abort) — the classic 'several stuck bubbles' state.
    st.chunk(CHAT, "m1", "frag one", "text");
    st.chunk(CHAT, "m2", "frag two", "text");
    st.chunk(CHAT, "m3", "frag three", "text");
    expect(streamKeys().sort()).toEqual([`${CHAT}:m1`, `${CHAT}:m2`, `${CHAT}:m3`]);

    st.append(CHAT, resultRow("r1"));
    expect(streamKeys()).toEqual([]);
  });

  it("clearStreaming() drops every buffer for the chat (interrupt/stop/error path)", () => {
    const st = useMessages.getState();
    st.chunk(CHAT, "m1", "partial…", "text");
    st.chunk(CHAT, "m2", "", "thinking");
    st.chunk(CHAT, "m2", "reasoning…", "thinking");
    // A buffer belonging to a DIFFERENT chat must survive.
    st.chunk("other", "x", "keep me", "text");
    expect(streamKeys().length).toBe(2);

    st.clearStreaming(CHAT);
    expect(streamKeys()).toEqual([]);
    expect(streamKeys("other")).toEqual(["other:x"]);
  });

  it("clearStreaming() is identity-stable when there's nothing to drop", () => {
    const before = useMessages.getState().streaming;
    useMessages.getState().clearStreaming(CHAT);
    expect(useMessages.getState().streaming).toBe(before);
  });

  it("does not resurrect a stale buffer: finalize drops one, result clears the rest", () => {
    const st = useMessages.getState();
    st.chunk(CHAT, "m1", "done text", "text");
    st.chunk(CHAT, "m2", "orphan mid-sentence", "text");
    st.append(CHAT, assistantRow("m1", "done text")); // m1 finalizes
    expect(streamKeys()).toEqual([`${CHAT}:m2`]); // m2 still orphaned
    st.append(CHAT, resultRow("r1")); // turn ends
    expect(streamKeys()).toEqual([]); // orphan gone
  });
});

/**
 * The transcript is a WINDOW, not the whole history: the newest page loads on
 * open and older pages prepend as the reader scrolls up. These cover the growth
 * path — the store has to stay correct as a chat gets long, with live rows
 * arriving at the bottom while pages arrive at the top.
 */
describe("messages store — windowed transcript paging", () => {
  const ids = () => (useMessages.getState().byChat[CHAT] ?? []).map((m) => m.id);

  beforeEach(() => {
    useMessages.setState({ byChat: {}, pages: {}, streaming: {} });
  });

  it("setForChat seeds the window + its paging state", () => {
    useMessages.getState().setForChat(CHAT, [assistantRow("m3", "c")], { hasMore: true });
    expect(ids()).toEqual(["m3"]);
    expect(useMessages.getState().pages[CHAT]).toEqual({ hasMore: true, loadingOlder: false, load: "idle", loaded: true });
  });

  it("prepends an older page ABOVE the current window, preserving order", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m3", "c"), assistantRow("m4", "d")], { hasMore: true });
    st.prependForChat(CHAT, [assistantRow("m1", "a"), assistantRow("m2", "b")], {
      hasMore: false,
      loadingOlder: false,
    });
    expect(ids()).toEqual(["m1", "m2", "m3", "m4"]);
    expect(useMessages.getState().pages[CHAT]).toEqual({ hasMore: false, loadingOlder: false, load: "idle", loaded: true });
  });

  it("a double-fired page cannot duplicate rows", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m3", "c")], { hasMore: true });
    const older = [assistantRow("m1", "a"), assistantRow("m2", "b")];
    st.prependForChat(CHAT, older);
    st.prependForChat(CHAT, older); // the sentinel fired twice
    expect(ids()).toEqual(["m1", "m2", "m3"]);
  });

  it("a live message still appends at the bottom while older pages load above", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m5", "e")], { hasMore: true });
    st.append(CHAT, assistantRow("m6", "f")); // agent streams a new row
    st.prependForChat(CHAT, [assistantRow("m4", "d")]); // page lands after
    expect(ids()).toEqual(["m4", "m5", "m6"]);
  });

  it("replaceRows swaps a lean row for its verbatim self, in place", () => {
    const st = useMessages.getState();
    const lean: ChatMessage = {
      kind: "tool_result",
      id: "t1",
      chatId: CHAT,
      ts: 1,
      toolUseId: "u1",
      ok: true,
      content: "clipped…",
      contentOmitted: true,
      contentBytes: 90_000,
    };
    st.setForChat(CHAT, [assistantRow("m1", "a"), lean, assistantRow("m2", "b")]);
    st.replaceRows(CHAT, [{ ...lean, content: "the whole thing", contentOmitted: undefined }]);
    const rows = useMessages.getState().byChat[CHAT]!;
    expect(rows.map((m) => m.id)).toEqual(["m1", "t1", "m2"]); // position kept
    expect(rows[1]).toMatchObject({ content: "the whole thing", contentOmitted: undefined });
  });

  it("replaceRows is identity-stable when nothing matched (no needless re-render)", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m1", "a")]);
    const before = useMessages.getState().byChat;
    st.replaceRows(CHAT, [assistantRow("nope", "x")]);
    expect(useMessages.getState().byChat).toBe(before);
  });

  it("evictExcept drops other chats' windows, pages and streaming buffers", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m1", "a")], { hasMore: true });
    st.setForChat("old", [{ ...assistantRow("m2", "b"), chatId: "old" }], { hasMore: true });
    st.chunk("old", "m9", "half a sentence", "text");
    expect(streamKeys("old")).toHaveLength(1);

    st.evictExcept([CHAT]);
    const after = useMessages.getState();
    expect(Object.keys(after.byChat)).toEqual([CHAT]);
    expect(Object.keys(after.pages)).toEqual([CHAT]);
    expect(streamKeys("old")).toEqual([]);
  });

  it("evictExcept drops a FAILED chat's page, which has no window to find it by", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m1", "a")]);
    // A transcript load that failed leaves a page and no rows at all. Sweeping
    // `byChat` alone would strand this entry forever — and a stale `failed` is
    // worse than a leak: it is what the chat renders if it is re-opened before
    // anything re-fetches it.
    st.setPage("broken", { load: "failed" });

    st.evictExcept([CHAT]);
    expect(Object.keys(useMessages.getState().pages)).toEqual([CHAT]);
  });

  it("evictExcept is identity-stable when everything is kept", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m1", "a")]);
    const before = useMessages.getState().byChat;
    st.evictExcept([CHAT]);
    expect(useMessages.getState().byChat).toBe(before);
  });
});

/**
 * The window is bounded on OPEN (a page) and on paging up (a capped chain), but
 * live rows just append — so a chat left open while an agent works used to grow
 * all session until the "windowed" transcript held the whole history again.
 */
describe("messages store — live window trimming", () => {
  const rowsFor = (chatId = CHAT) => useMessages.getState().byChat[chatId] ?? [];

  /** Seed a window of `n` rows via `append`, exactly as a live turn would. */
  function streamRows(n: number, chatId = CHAT): void {
    const st = useMessages.getState();
    for (let i = 0; i < n; i++) {
      st.append(chatId, { ...assistantRow(`m${i}`, `row ${i}`), chatId });
    }
  }

  beforeEach(() => {
    useMessages.setState({ byChat: {}, pages: {}, streaming: {} });
  });

  it("caps a window that grew past the ceiling, keeping the NEWEST rows", () => {
    useMessages.getState().setForChat(CHAT, [], { hasMore: false });
    streamRows(MAX_WINDOW_ROWS + TRIM_SLACK + 1);
    useMessages.getState().trimWindow(CHAT);

    const kept = rowsFor();
    expect(kept).toHaveLength(MAX_WINDOW_ROWS);
    // The tail is what the reader is looking at, so it's what must survive.
    expect(kept.at(-1)!.id).toBe(`m${MAX_WINDOW_ROWS + TRIM_SLACK}`);
    expect(kept[0]!.id).toBe(`m${TRIM_SLACK + 1}`);
  });

  it("flags hasMore after a trim, so the dropped rows stay reachable", () => {
    useMessages.getState().setForChat(CHAT, [], { hasMore: false });
    streamRows(MAX_WINDOW_ROWS + TRIM_SLACK + 1);
    useMessages.getState().trimWindow(CHAT);
    // The chat held its whole history, so `hasMore` was false — trimming is what
    // puts older rows back on the server side of the boundary.
    expect(useMessages.getState().pages[CHAT]).toEqual({ hasMore: true, loadingOlder: false, load: "idle", loaded: true });
  });

  it("is a no-op (identity-stable) inside the slack — no re-slice per append", () => {
    useMessages.getState().setForChat(CHAT, [], { hasMore: false });
    streamRows(MAX_WINDOW_ROWS + TRIM_SLACK);
    const before = useMessages.getState().byChat;
    useMessages.getState().trimWindow(CHAT);
    expect(useMessages.getState().byChat).toBe(before);
  });

  it("leaves other chats' windows alone", () => {
    streamRows(MAX_WINDOW_ROWS + TRIM_SLACK + 1);
    streamRows(5, "other");
    useMessages.getState().trimWindow(CHAT);
    expect(rowsFor("other")).toHaveLength(5);
  });

  it("keeps trimming as the turn goes on (the window stays bounded)", () => {
    useMessages.getState().setForChat(CHAT, [], { hasMore: false });
    // A long agent run: rows keep landing, with a trim after each one.
    for (let i = 0; i < (MAX_WINDOW_ROWS + TRIM_SLACK) * 3; i++) {
      useMessages.getState().append(CHAT, assistantRow(`s${i}`, `row ${i}`));
      useMessages.getState().trimWindow(CHAT);
      expect(rowsFor().length).toBeLessThanOrEqual(MAX_WINDOW_ROWS + TRIM_SLACK);
    }
    expect(rowsFor().at(-1)!.id).toBe(`s${(MAX_WINDOW_ROWS + TRIM_SLACK) * 3 - 1}`);
  });

  it("does nothing for a chat with no window loaded", () => {
    useMessages.getState().trimWindow("never-opened");
    expect(useMessages.getState().byChat["never-opened"]).toBeUndefined();
  });
});

/**
 * A reconnect re-reads the NEWEST page into a window the reader may be scrolled
 * up inside. Overwriting with just that page dropped everything above it and
 * collapsed the scroll container — the "chats randomly refresh" report.
 */
describe("messages store — reconnect re-reads the newest page", () => {
  const ids = () => (useMessages.getState().byChat[CHAT] ?? []).map((m) => m.id);

  beforeEach(() => {
    useMessages.setState({ byChat: {}, pages: {}, streaming: {} });
  });

  /** A window the reader paged up into: 4 rows held, more above. */
  function windowOfFour(): void {
    useMessages.getState().setForChat(CHAT, [assistantRow("m3", "c"), assistantRow("m4", "d")], {
      hasMore: true,
    });
    useMessages.getState().prependForChat(
      CHAT,
      [assistantRow("m1", "a"), assistantRow("m2", "b")],
      { hasMore: true, loadingOlder: false },
    );
  }

  it("splices the page in at its overlap, keeping the rows paged in above it", () => {
    windowOfFour();

    // The reconnect snapshot is the newest page — it starts at m3, not m1.
    useMessages
      .getState()
      .setForChat(CHAT, [assistantRow("m3", "c"), assistantRow("m4", "d")], { hasMore: true });

    expect(ids()).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("keeps the page's older rows when only live rows were held", () => {
    // A running chat, just opened: its newest row is streamed in while the
    // first page is still on its way, and that page contains the row too.
    const all = ["a", "b", "c", "d"].map((id) => assistantRow(id, id));
    useMessages.getState().append(CHAT, all[3]!);
    expect(useMessages.getState().pages[CHAT]?.loaded ?? false).toBe(false);
    useMessages.getState().setForChat(CHAT, all, { load: "ready" });
    expect(useMessages.getState().byChat[CHAT]!.map((m) => m.id)).toEqual(["a", "b", "c", "d"]);
    expect(useMessages.getState().pages[CHAT]!.loaded).toBe(true);
  });

  it("keeps them too when an open permission card is held above the live row", () => {
    // The card is never in a page, so the first overlap isn't the first row held.
    const all = ["a", "b", "c", "d"].map((id) => assistantRow(id, id));
    useMessages.getState().upsertPermissionRequest(CHAT, {
      id: "req1",
      chatId: CHAT,
      toolName: "Bash",
      input: {},
      createdAt: 1,
    } as unknown as PermissionRequest);
    useMessages.getState().append(CHAT, all[3]!);
    useMessages.getState().setForChat(CHAT, all, { hasMore: true, load: "ready" });
    const rows = useMessages.getState().byChat[CHAT]!;
    expect(rows.slice(0, 4).map((m) => m.id)).toEqual(["a", "b", "c", "d"]);
    expect(rows.slice(4).map((m) => m.kind)).toEqual(["permission"]);
    expect(useMessages.getState().pages[CHAT]!.hasMore).toBe(true);
  });

  it("is a complete no-op when the snapshot brought nothing new", () => {
    windowOfFour();
    const before = useMessages.getState().byChat;

    useMessages
      .getState()
      .setForChat(CHAT, [assistantRow("m3", "c"), assistantRow("m4", "d")], { hasMore: true });

    // Same array object → no transcript re-render → no scroll disturbance.
    expect(useMessages.getState().byChat).toBe(before);
  });

  it("appends rows that landed while the socket was down", () => {
    windowOfFour();

    useMessages.getState().setForChat(
      CHAT,
      [assistantRow("m3", "c"), assistantRow("m4", "d"), assistantRow("m5", "e")],
      { hasMore: true },
    );

    expect(ids()).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });

  it("keeps `hasMore` for the rows above rather than the page's own answer", () => {
    windowOfFour();

    // A SHORT page would normally mean "we hold the whole transcript" — but it's
    // only short relative to the snapshot; m1/m2 still have history above them.
    useMessages.getState().setForChat(CHAT, [assistantRow("m4", "d")], { hasMore: false });

    expect(useMessages.getState().pages[CHAT]!.hasMore).toBe(true);
  });

  it("takes the page's own `hasMore` when it covers the whole window", () => {
    useMessages.getState().setForChat(CHAT, [assistantRow("m1", "a")], { hasMore: true });

    useMessages
      .getState()
      .setForChat(CHAT, [assistantRow("m1", "a"), assistantRow("m2", "b")], { hasMore: false });

    expect(useMessages.getState().pages[CHAT]!.hasMore).toBe(false);
  });

  it("replaces a window that drifted with no overlap left", () => {
    const old = { ...assistantRow("m1", "a"), ts: 100 };
    useMessages.getState().setForChat(CHAT, [old], { hasMore: false });

    useMessages.getState().setForChat(
      CHAT,
      [
        { ...assistantRow("m8", "h"), ts: 900 },
        { ...assistantRow("m9", "i"), ts: 901 },
      ],
      { hasMore: true },
    );

    expect(ids()).toEqual(["m8", "m9"]);
  });

  it("still carries a row that raced the in-flight GET", () => {
    useMessages.getState().setForChat(CHAT, [{ ...assistantRow("m1", "a"), ts: 100 }]);
    // The agent emits a row after the server read its snapshot but before it lands.
    useMessages.getState().append(CHAT, { ...assistantRow("live", "z"), ts: 900 });

    useMessages
      .getState()
      .setForChat(CHAT, [{ ...assistantRow("m1", "a"), ts: 100 }], { hasMore: false });

    expect(ids()).toEqual(["m1", "live"]);
  });

  it("keeps a row hydrated on expand from re-clipping itself", () => {
    const lean: ChatMessage = {
      kind: "tool_result",
      id: "t1",
      chatId: CHAT,
      ts: 1,
      toolUseId: "u1",
      ok: true,
      content: "clipped…",
      contentOmitted: true,
      contentBytes: 90_000,
    };
    useMessages.getState().setForChat(CHAT, [lean, assistantRow("m2", "b")]);
    useMessages
      .getState()
      .replaceRows(CHAT, [{ ...lean, content: "the whole thing", contentOmitted: undefined }]);

    // The reconnect snapshot serves the LEAN row again; the expanded one wins.
    useMessages.getState().setForChat(CHAT, [lean, assistantRow("m2", "b")]);

    expect(useMessages.getState().byChat[CHAT]![0]).toMatchObject({
      content: "the whole thing",
      contentOmitted: undefined,
    });
  });

  it("resetStreaming drops every chat's buffers without touching transcripts", () => {
    const st = useMessages.getState();
    st.setForChat(CHAT, [assistantRow("m1", "a")], { hasMore: true });
    st.chunk(CHAT, "m9", "half a sen", "text");
    st.chunk("other", "m8", "…tence", "text");

    st.resetStreaming();

    expect(useMessages.getState().streaming).toEqual({});
    expect(ids()).toEqual(["m1"]);
    expect(useMessages.getState().pages[CHAT]!.hasMore).toBe(true);
  });
});

describe("messages store — context meter selectors", () => {
  beforeEach(() => {
    useMessages.setState({ byChat: {}, pages: {}, streaming: {}, context: {} });
  });

  const tokens = () => selectContextTokens(useMessages.getState(), CHAT);
  const window = () => selectContextWindow(useMessages.getState(), CHAT);

  it("looks past a newer result row that carries no usage", () => {
    useMessages.getState().setForChat(CHAT, [
      resultRow("r1", { contextTokens: 658_000, contextWindow: 1_000_000 }),
      resultRow("r2"),
    ]);
    expect(tokens()).toBe(658_000);
    expect(window()).toBe(1_000_000);
  });

  it("reads the live chat-context value when no result row is in the window", () => {
    useMessages.getState().setForChat(CHAT, [assistantRow("a1", "working")]);
    expect(tokens()).toBeNull();
    useMessages.getState().setContext(CHAT, 624_000, 1_000_000);
    expect(tokens()).toBe(624_000);
    expect(window()).toBe(1_000_000);
  });

  it("a re-read snapshot with a result row beats a live value it may have missed updates to", () => {
    useMessages.getState().setContext(CHAT, 900_000, 1_000_000);
    useMessages.getState().setForChat(CHAT, [resultRow("r1", { contextTokens: 100_000 })]);
    expect(tokens()).toBe(100_000);
  });

  it("keeps the live value when the snapshot has no result row to replace it", () => {
    useMessages.getState().setContext(CHAT, 624_000, 1_000_000);
    useMessages.getState().setForChat(CHAT, [assistantRow("a1", "working")]);
    expect(tokens()).toBe(624_000);
  });

  it("hydrate drops every live value", () => {
    useMessages.getState().setContext(CHAT, 900_000, 1_000_000);
    useMessages.getState().hydrate({ [CHAT]: [resultRow("r1", { contextTokens: 100_000 })] });
    expect(tokens()).toBe(100_000);
  });

  it("prefers the live value over an older result row", () => {
    useMessages.getState().setForChat(CHAT, [resultRow("r1", { contextTokens: 100 })]);
    useMessages.getState().setContext(CHAT, 200, undefined);
    expect(tokens()).toBe(200);
  });
});
