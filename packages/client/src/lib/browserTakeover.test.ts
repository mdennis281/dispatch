import { describe, expect, it } from "vitest";
import { BROWSER_TAKEOVER_ANSWERS, QUESTION_NOTES_SEPARATOR } from "@dispatch/shared";
import { takeoverAnswer, takeoverCardState, takeoverControlRequest } from "./browserTakeover.js";

const takeover = { reason: "Log in, then hand back.", server: "playwright" as const };

describe("takeoverControlRequest", () => {
  it("turns a pending takeover card into the viewer's control request", () => {
    expect(
      takeoverControlRequest({ id: "r1", chatId: "c1", toolName: "AskUserQuestion", input: { questions: [], takeover } }),
    ).toEqual({ chatId: "c1", requestId: "r1", reason: takeover.reason, server: "playwright" });
  });

  it("ignores every other card", () => {
    expect(takeoverControlRequest({ id: "r1", chatId: "c1", toolName: "AskUserQuestion", input: { questions: [] } })).toBeNull();
    expect(takeoverControlRequest({ id: "r1", chatId: "c1", toolName: "Bash", input: { takeover } })).toBeNull();
  });
});

describe("takeoverAnswer", () => {
  it("sends the label, and the note only when there is one", () => {
    expect(takeoverAnswer("done", "  ")).toEqual({ optionId: BROWSER_TAKEOVER_ANSWERS.done, answer: BROWSER_TAKEOVER_ANSWERS.done });
    expect(takeoverAnswer("cant", " no phone ")).toEqual({
      optionId: BROWSER_TAKEOVER_ANSWERS.cant,
      answer: BROWSER_TAKEOVER_ANSWERS.cant,
      notes: "no phone",
    });
  });
});

describe("takeoverCardState — the card's states, live and after a reload", () => {
  it("is open while pending", () => {
    expect(takeoverCardState({ decision: "pending" })).toEqual({ kind: "open" });
  });

  it("reads a persisted answer back, note included", () => {
    expect(takeoverCardState({ decision: "allow", message: BROWSER_TAKEOVER_ANSWERS.done })).toEqual({
      kind: "resolved",
      outcome: "done",
    });
    expect(
      takeoverCardState({
        decision: "allow",
        message: `${BROWSER_TAKEOVER_ANSWERS.cant}${QUESTION_NOTES_SEPARATOR}no 2FA device`,
      }),
    ).toEqual({ kind: "resolved", outcome: "cant", note: "no 2FA device" });
  });

  it("says why it was withdrawn when nobody answered it", () => {
    expect(takeoverCardState({ decision: "deny", message: "Interrupted." })).toEqual({
      kind: "withdrawn",
      why: "Withdrawn when the turn was stopped.",
    });
    expect(takeoverCardState({ decision: "deny", message: "Session ended." })).toMatchObject({
      why: "Withdrawn when the session ended.",
    });
    // The client's own in-memory resolve carries no message at all.
    expect(takeoverCardState({ decision: "deny" })).toMatchObject({ kind: "withdrawn" });
  });
});
