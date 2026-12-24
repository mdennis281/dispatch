import { describe, expect, it } from "vitest";
import { EventBus } from "../../bus.js";
import { captureLogs } from "../../log.js";
import { wireTerminals } from "./terminals.js";

describe("wireTerminals", () => {
  it("logs an SSH cleanup that fails when a chat is deleted", async () => {
    // Unhandled, it would take the whole process down; Vitest fails the run on one.
    const logs = captureLogs({ level: "warn" });
    try {
      const bus = new EventBus();
      const quiet = { onDetach: () => {}, onChange: () => {} };
      wireTerminals({
        config: {},
        store: {},
        bus,
        overrides: {
          terminalBackends: quiet,
          terminals: {},
          sshKeys: { chatDeleted: () => Promise.reject(new Error("agent would not close")) },
        },
      } as never);
      bus.publish({ type: "chat-deleted", chatId: "c1" } as never);
      await new Promise((r) => setImmediate(r));
      expect(logs.records.map((r) => [r.msg, r.chatId])).toEqual([["SSH cleanup for a deleted chat failed", "c1"]]);
    } finally {
      logs.restore();
    }
  });
});
