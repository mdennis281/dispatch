import { beforeEach, expect, it, vi } from "vitest";

const get = vi.fn<(id: string) => Promise<unknown>>();
vi.mock("./api.js", async (original) => ({ ...(await original<object>()), api: { chats: { get } } }));

const { ApiError } = await import("./api.js");
const { ensureChatLoaded } = await import("./actions.js");
const { useChats } = await import("../stores/chats.js");

beforeEach(() => useChats.setState({ byId: {}, order: [] }));

it("loads a chat the list left out", async () => {
  get.mockResolvedValueOnce({ id: "older", projectId: "p1", title: "Older", createdAt: 1, prs: [], worktrees: [] });
  expect(await ensureChatLoaded("older")).toBe(true);
  expect(useChats.getState().byId.older?.title).toBe("Older");
});

it("says a chat is not there only when the server says so", async () => {
  get.mockRejectedValueOnce(new ApiError(404, "chat not found"));
  expect(await ensureChatLoaded("deleted")).toBe(false);
  // A busy server knows nothing about the chat.
  get.mockRejectedValueOnce(new ApiError(503, "busy"));
  await expect(ensureChatLoaded("older")).rejects.toThrow("busy");
});
