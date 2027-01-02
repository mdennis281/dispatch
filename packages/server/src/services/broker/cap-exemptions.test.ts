import { describe, expect, it } from "vitest";
import { CapExemptions } from "./cap-exemptions.js";

describe("CapExemptions", () => {
  it("says whether a save let anyone new past the cap", () => {
    const e = new CapExemptions();
    expect(e.apply({})).toBeUndefined();
    expect(e.apply({ uncappedProjects: ["a", "b"] })).toBe("widened");
    expect(e.apply({ uncappedProjects: ["b", "a"] })).toBeUndefined();
    // Same size, different project: still a change.
    expect(e.apply({ uncappedProjects: ["a", "c"] })).toBe("widened");
    expect(e.apply({ uncappedProjects: ["a"] })).toBe("narrowed");
    expect(e.apply({ uncappedProjects: ["a"], reviewersSkipCap: true })).toBe("widened");
    expect(e.apply({ reviewersSkipCap: true })).toBe("narrowed");
    expect([e.reviewers, [...e.projects]]).toEqual([true, []]);
  });
});
