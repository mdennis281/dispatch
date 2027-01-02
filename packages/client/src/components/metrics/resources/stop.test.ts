import { describe, expect, it } from "vitest";
import { killSummary } from "./stop.js";

describe("killSummary", () => {
  it("says what was left running, and why", () => {
    const one = killSummary({ freed: 12, spared: 1 });
    expect(one.text).toBe("Stopped 12 processes");
    expect(one.detail).toMatch(/Left 1 process running because it has a window open/);
    expect(killSummary({ freed: 1, spared: 2 }).detail).toMatch(/Left 2 processes running because they have/);
  });

  it("adds nothing when nothing was spared", () => {
    expect(killSummary({ freed: 3, spared: 0 })).toEqual({ text: "Stopped 3 processes" });
  });
});
