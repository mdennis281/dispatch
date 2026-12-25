import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchTextEntry } from "./textEntryFocus.js";

/** Stands in for the document; the field under test is whatever `entry` says it is. */
let doc: EventTarget;
let entry = true;
let seen: boolean[];
let stop: () => void;
const fire = (type: string) => doc.dispatchEvent(new Event(type));
const type = () => {
  entry = true;
  fire("focusin");
};
/** Focus moves from the field to a button, as a press does it. */
const toButton = () => {
  entry = false;
  fire("focusout");
  fire("focusin");
};

beforeEach(() => {
  vi.useFakeTimers();
  doc = new EventTarget();
  seen = [];
  stop = watchTextEntry(doc, () => entry, (t) => seen.push(t));
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("watchTextEntry", () => {
  it("says so at once when the caret arrives", () => {
    type();
    expect(seen).toEqual([true]);
  });

  it("on a tap, waits for the task that carries the click", () => {
    type();
    fire("pointerdown");
    fire("pointerup");
    toButton();
    expect(seen).toEqual([true]);
    vi.runAllTimers();
    expect(seen).toEqual([true, false]);
  });

  it("on a mouse press, waits for the release however long it is held", () => {
    type();
    fire("pointerdown");
    toButton();
    vi.advanceTimersByTime(5_000);
    expect(seen).toEqual([true]);
    fire("pointerup");
    vi.runAllTimers();
    expect(seen).toEqual([true, false]);
  });

  it("does not get stuck when a press turns into a scroll", () => {
    type();
    fire("pointerdown");
    toButton();
    fire("pointercancel");
    vi.runAllTimers();
    expect(seen).toEqual([true, false]);
  });

  it("says nothing when the caret goes straight to another field", () => {
    type();
    fire("focusout");
    type();
    vi.runAllTimers();
    expect(seen).toEqual([true, true]);
  });

  it("goes quiet once stopped", () => {
    type();
    toButton();
    stop();
    vi.runAllTimers();
    expect(seen).toEqual([true]);
  });
});
