import { describe, expect, it } from "vitest";
import { chatsWithProcesses } from "./recovery.js";

describe("chatsWithProcesses", () => {
  it("leaves out the other instance's chats, which the machine-wide scan also counts", async () => {
    // A dev build's Pause must not reach over and kill stable's shells.
    const found = await chatsWithProcesses({
      store: { listChats: async () => [{ id: "mine", projectId: "p1" }, { id: "idle", projectId: "p1" }] },
      chatProcesses: { counts: async () => ({ byChat: { mine: 2, "someone-elses": 5 } }) },
    } as never);
    expect(found).toEqual([{ chatId: "mine", projectId: "p1" }]);
  });
});
