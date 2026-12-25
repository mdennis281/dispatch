import { describe, expect, it } from "vitest";
import { isConversationGone, runtimeDeath } from "./runtime-death.js";

describe("runtimeDeath", () => {
  it("marks only the death that matches, and keeps the runtime's words either way", () => {
    const gone = runtimeDeath("No conversation found with session ID: x", /No conversation found/);
    const crash = runtimeDeath("process exited with code 1", /No conversation found/);
    expect([gone.message, isConversationGone(gone)]).toEqual(["No conversation found with session ID: x", true]);
    expect([crash.message, isConversationGone(crash)]).toEqual(["process exited with code 1", false]);
  });

  it("reads anything that can be thrown", () => {
    for (const err of [undefined, null, "conversation-gone", new Error("conversation-gone")]) expect(isConversationGone(err)).toBe(false);
  });
});
