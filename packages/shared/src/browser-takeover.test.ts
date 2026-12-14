import { describe, it, expect } from "vitest";
import {
  BROWSER_TAKEOVER_ANSWERS,
  parseBrowserTakeoverAnswer,
  readBrowserTakeover,
} from "./browser-takeover.js";
import { QUESTION_NOTES_SEPARATOR } from "./human-review.js";

describe("readBrowserTakeover", () => {
  it("reads a well-formed payload", () => {
    expect(readBrowserTakeover({ takeover: { reason: "Log in", server: "playwright" } })).toEqual({
      reason: "Log in",
      server: "playwright",
    });
  });

  it("is null for an ordinary question or a malformed row, never a throw", () => {
    expect(readBrowserTakeover({ questions: [] })).toBeNull();
    expect(readBrowserTakeover({ takeover: { reason: "", server: "playwright" } })).toBeNull();
    expect(readBrowserTakeover({ takeover: { reason: "x", server: "firefox" } })).toBeNull();
  });
});

describe("parseBrowserTakeoverAnswer", () => {
  it("reads each label, with and without a note", () => {
    expect(parseBrowserTakeoverAnswer(BROWSER_TAKEOVER_ANSWERS.done)).toEqual({ outcome: "done" });
    expect(
      parseBrowserTakeoverAnswer(`${BROWSER_TAKEOVER_ANSWERS.cant}${QUESTION_NOTES_SEPARATOR}no phone on me`),
    ).toEqual({ outcome: "cant", note: "no phone on me" });
  });

  it("reads free text from an older client as done-with-a-note, never as can't", () => {
    expect(parseBrowserTakeoverAnswer("logged in, carry on")).toEqual({ outcome: "done", note: "logged in, carry on" });
  });

  it("is null for no answer", () => {
    expect(parseBrowserTakeoverAnswer(undefined)).toBeNull();
    expect(parseBrowserTakeoverAnswer("  ")).toBeNull();
  });
});
