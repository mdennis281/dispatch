import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PermissionRequest, WsClientAction } from "@dispatch/shared";

/**
 * The reducer half of `request_browser_takeover`: a pending takeover card
 * raises the viewer's take-control prominence, and EVERY way the card ends —
 * an answer, a stopped turn, an ended session (all `permission-resolved`), a
 * deleted chat — drops it. A stopped turn leaving viewers in the "the agent is
 * asking you" state is exactly the bug class #579's review found.
 */

vi.mock("../lib/ws.js", () => ({
  ws: { send: (_a: WsClientAction) => 1 },
}));

const { applyServerEvent } = await import("./index.js");
const { useBrowserPreview } = await import("./browserPreview.js");

const card = (id: string, chatId = "c1", reason = "Log in, then hand back."): PermissionRequest => ({
  id,
  chatId,
  toolName: "AskUserQuestion",
  input: { questions: [], takeover: { reason, server: "chrome-devtools" } },
  createdAt: 1_000,
});

beforeEach(() => {
  useBrowserPreview.setState({ controlRequests: {}, open: null, status: {}, presence: {} });
});

describe("takeover card → viewer prominence", () => {
  it("a takeover card raises the request without opening the pane or granting control", () => {
    applyServerEvent({ type: "permission-request", chatId: "c1", request: card("r1") });
    const s = useBrowserPreview.getState();
    expect(s.controlRequests.c1).toMatchObject({ reason: "Log in, then hand back.", server: "chrome-devtools", requestId: "r1" });
    expect(s.open).toBeNull();
  });

  it("an ordinary question raises nothing", () => {
    applyServerEvent({
      type: "permission-request",
      chatId: "c1",
      request: { id: "q1", chatId: "c1", toolName: "AskUserQuestion", input: { questions: [] } },
    });
    expect(useBrowserPreview.getState().controlRequests).toEqual({});
  });

  it("the card resolving — answered OR torn down by a stopped turn — clears it", () => {
    applyServerEvent({ type: "permission-request", chatId: "c1", request: card("r1") });
    // A stopped turn drains the card as a deny; the event is the same shape.
    applyServerEvent({ type: "permission-resolved", chatId: "c1", requestId: "r1", decision: "deny" });
    expect(useBrowserPreview.getState().controlRequests.c1).toBeUndefined();
  });

  it("another card resolving in the same chat leaves it up", () => {
    applyServerEvent({ type: "permission-request", chatId: "c1", request: card("r2") });
    applyServerEvent({ type: "permission-resolved", chatId: "c1", requestId: "other", decision: "allow" });
    expect(useBrowserPreview.getState().controlRequests.c1?.requestId).toBe("r2");
  });

  it("a deleted chat drops it", () => {
    applyServerEvent({ type: "permission-request", chatId: "c1", request: card("r1") });
    applyServerEvent({ type: "chat-deleted", chatId: "c1" });
    expect(useBrowserPreview.getState().controlRequests.c1).toBeUndefined();
  });
});

describe("syncControlRequests — a client that (re)connects mid-request", () => {
  it("raises an open card it never heard about, and keeps its timestamp", () => {
    useBrowserPreview.getState().syncControlRequests([card("r1", "c1"), { ...card("x", "c2"), input: { questions: [] } }]);
    const s = useBrowserPreview.getState().controlRequests;
    expect(Object.keys(s)).toEqual(["c1"]);
    expect(s.c1).toMatchObject({ requestId: "r1", requestedAt: 1_000 });
  });

  it("drops a card-backed request whose card resolved while it was away", () => {
    useBrowserPreview.getState().requestControl("c1", { reason: "old", requestId: "gone" });
    useBrowserPreview.getState().requestControl("c3", { reason: "not a card's" });
    useBrowserPreview.getState().syncControlRequests([]);
    const s = useBrowserPreview.getState().controlRequests;
    expect(s.c1).toBeUndefined();
    // A request no card raised is its caller's to clear.
    expect(s.c3).toBeDefined();
  });

  it("keeps a card raised live while the snapshot was in flight (it is newer than the snapshot)", () => {
    const fetchStartedAt = Date.now() - 50;
    // The live event overtakes the REST response…
    applyServerEvent({ type: "permission-request", chatId: "c1", request: card("fresh") });
    // …and the older snapshot, which predates the card, must not wipe it.
    useBrowserPreview.getState().syncControlRequests([], fetchStartedAt);
    expect(useBrowserPreview.getState().controlRequests.c1?.requestId).toBe("fresh");
    // One raised BEFORE the fetch started and missing from it is genuinely gone.
    useBrowserPreview.setState({
      controlRequests: { c2: { reason: "old", requestId: "stale", requestedAt: fetchStartedAt - 1_000 } },
    });
    useBrowserPreview.getState().syncControlRequests([], fetchStartedAt);
    expect(useBrowserPreview.getState().controlRequests.c2).toBeUndefined();
  });
});
