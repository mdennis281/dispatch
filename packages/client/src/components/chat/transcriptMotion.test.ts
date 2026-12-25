import { describe, expect, it } from "vitest";
import { staggerDelay, timeLeft } from "./transcriptMotion.js";

const travel = (over: Partial<{ playState: string; currentTime: number | null; endTime: number }>) =>
  ({
    playState: over.playState ?? "running",
    currentTime: over.currentTime ?? null,
    effect: { getComputedTiming: () => ({ endTime: over.endTime ?? 200 }) },
  }) as unknown as Animation;

describe("transcript motion", () => {
  it("staggers rows in order, but never makes a long screenful wait", () => {
    expect(staggerDelay(0)).toBe(0);
    expect(staggerDelay(1)).toBeGreaterThan(0);
    expect(staggerDelay(40)).toBe(staggerDelay(400));
  });

  it("waits for the last message still leaving", () => {
    expect(timeLeft([travel({ currentTime: 150 }), travel({ currentTime: 120, endTime: 260 })])).toBe(140);
  });

  it("counts an exit that hasn't had its first frame as all still to go", () => {
    expect(timeLeft([travel({ currentTime: null })])).toBe(200);
  });

  it("waits for nothing once they are gone, or when none were on screen", () => {
    expect(timeLeft([])).toBe(0);
    expect(timeLeft([travel({ playState: "finished", currentTime: 200 })])).toBe(0);
  });
});
