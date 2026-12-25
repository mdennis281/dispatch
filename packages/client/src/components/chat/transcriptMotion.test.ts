import { describe, expect, it } from "vitest";
import { CELL_PX, evenLines, pairFromBottom, staggerDelay, timeLeft } from "./transcriptMotion.js";

const running = (currentTime: number | null, endTime = 200, playState = "running") =>
  ({ playState, currentTime, effect: { getComputedTiming: () => ({ endTime }) } }) as unknown as Animation;

describe("which old line becomes which new one", () => {
  it("matches from the bottom, where the newest message is", () => {
    expect(pairFromBottom(3, 3)).toEqual([0, 1, 2]);
    expect(pairFromBottom(5, 2)).toEqual([3, 4]);
  });

  it("leaves the topmost lines without a source when there are more than before", () => {
    expect(pairFromBottom(2, 4)).toEqual([-1, -1, 0, 1]);
    expect(pairFromBottom(0, 2)).toEqual([-1, -1]);
  });
});

describe("the grid between two chats", () => {
  it("is evenly spaced, ends at the bottom, and covers the pane", () => {
    const lines = evenLines(100, 600);
    expect(lines.at(-1)).toBe(600);
    expect(lines[0]! - 100).toBeLessThan(CELL_PX);
    expect(lines[0]).toBeGreaterThanOrEqual(100);
    for (let i = 1; i < lines.length; i++) expect(lines[i]! - lines[i - 1]!).toBe(CELL_PX);
  });
});

describe("transcript motion timing", () => {
  it("cascades in order, but never makes a long screenful wait", () => {
    expect(staggerDelay(0)).toBe(0);
    expect(staggerDelay(1)).toBeGreaterThan(0);
    expect(staggerDelay(40)).toBe(staggerDelay(400));
  });

  it("waits for the last message still leaving", () => {
    expect(timeLeft([running(150), running(120, 260)])).toBe(140);
  });

  it("counts a fade that hasn't had its first frame as all still to go", () => {
    expect(timeLeft([running(null)])).toBe(200);
  });

  it("waits for nothing once they are gone, or when none were on screen", () => {
    expect(timeLeft([])).toBe(0);
    expect(timeLeft([running(200, 200, "finished")])).toBe(0);
  });
});
