import { describe, expect, it, vi } from "vitest";
import type { Chat } from "@dispatch/shared";
import { spawnChat, type SpawnChatInput } from "./chat-spawn.js";

/**
 * `spawnChat` on its own. What it hands to `createChat` for each kind of parent
 * is covered through the real container in container.test.ts.
 */
function setup(
  over: { sendMessage?: () => Promise<void>; settings?: unknown; parent?: Partial<Chat>; running?: string } = {},
) {
  const order: string[] = [];
  const createChat = vi.fn(async (input: { projectId: string }) => {
    order.push("create");
    return { id: "child", projectId: input.projectId, title: "New chat", harness: "claude" } as Chat;
  });
  const patchChat = vi.fn(async () => null);
  const deps = {
    store: {
      getChat: async () => ({ id: "parent", title: "Parent", projectId: "p1", harness: "claude", ...over.parent }) as Chat,
      settingsOrNull: async () => over.settings ?? null,
      patchChat,
    },
    broker: {
      sendMessage: async () => {
        order.push("send");
        await over.sendMessage?.();
      },
      getSession: () => (over.running ? { model: over.running } : undefined),
    },
    chatCompletionNotices: {
      arm: vi.fn(() => void order.push("arm")),
      disarm: vi.fn(() => void order.push("disarm")),
    },
    createChat,
    ensureSession: async () => void order.push("ensureSession"),
  };
  const spawn = (request: Partial<SpawnChatInput["request"]> = {}) =>
    spawnChat(deps as never, {
      request: { prompt: "go", ...request },
      project: { id: "p1", name: "P1" },
      parentChatId: "parent",
    });
  return { order, spawn, createChat, patchChat, notices: deps.chatCompletionNotices };
}

describe("spawnChat", () => {
  it("arms the notice before the brief goes out, so a short first turn is not missed", async () => {
    const { order, spawn, notices } = setup();
    await spawn({ notifyWhenComplete: true });
    expect(order).toEqual(["create", "ensureSession", "arm", "send"]);
    expect(notices.arm).toHaveBeenCalledWith({ chatId: "child", parentChatId: "parent", title: "New chat" });
  });

  it("arms nothing when the caller did not ask to hear back", async () => {
    const { order, spawn } = setup();
    await spawn();
    expect(order).toEqual(["create", "ensureSession", "send"]);
  });

  it("takes the notice back, saved field included, when the brief never lands", async () => {
    // Left armed, the next turn anybody starts in this blank chat is reported to
    // the caller as its delegated work completing.
    const { order, spawn, patchChat } = setup({ sendMessage: () => Promise.reject(new Error("no session")) });
    await expect(spawn({ notifyWhenComplete: true })).rejects.toThrow("no session");
    expect(order.at(-1)).toBe("disarm");
    expect(patchChat).toHaveBeenCalledWith("child", { notifyChatId: undefined });
  });

  it.each([
    ["the model its parent picked", { parent: { model: "opus" }, running: "opus" }, "opus"],
    // The record names none, and in another project the child would come up on that project's default.
    ["the model its parent runs as, when the parent follows the default", { running: "sonnet" }, "sonnet"],
    ["no model from a parent nobody has opened since the server came up", {}, undefined],
  ])("hands the child %s", async (_what, over, model) => {
    const { spawn, createChat } = setup(over);
    await spawn();
    expect(createChat.mock.calls[0]![0]).toMatchObject({ parent: { harness: "claude", model } });
  });

  it("refuses an account that does not exist, or that belongs to another provider, before creating anything", async () => {
    const settings = { subscriptions: [{ id: "acct", provider: "claude", label: "Acct" }] };
    const { spawn, createChat } = setup({ settings });
    await expect(spawn({ subscription: "nope" })).rejects.toThrow('No subscription "nope".');
    await expect(spawn({ subscription: "acct", provider: "codex" })).rejects.toThrow("is a claude account, not codex");
    expect(createChat).not.toHaveBeenCalled();
  });
});
