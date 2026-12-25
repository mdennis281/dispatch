import { describe, expect, it } from "vitest";
import { PR_STAGES, stageDurations, type PrMilestones } from "./pr-flow.js";

const base: PrMilestones = {
  startedAt: 0,
  editedAt: 10,
  committedAt: 30,
  openedAt: 35,
  reviewedAt: 50,
  readyAt: 80,
  mergedAt: 100,
};
const sum = (m: PrMilestones) =>
  PR_STAGES.reduce((n, s) => n + (stageDurations(m)[s] ?? 0), 0);

describe("stageDurations", () => {
  it("measures each gap", () => {
    expect(stageDurations(base)).toEqual({
      explore: 10, edit: 20, submit: 5, review: 15, rework: 30, land: 20,
    });
  });

  it("gives a missing milestone's time to the next stage, and says null rather than 0", () => {
    const s = stageDurations({ ...base, reviewedAt: null });
    expect(s.review).toBeNull();
    expect(s.rework).toBe(45);
  });

  it("never goes negative when milestones are out of order", () => {
    // Reviewed after the last push: nothing was reworked.
    const s = stageDurations({ ...base, reviewedAt: 90 });
    expect(s.rework).toBe(0);
    expect(s.land).toBe(10);
  });

  it("adds up to start → merged whatever is missing or out of order", () => {
    for (const patch of [{}, { editedAt: null }, { reviewedAt: 90 }, { reviewedAt: null, readyAt: null }, { editedAt: 60 }, { readyAt: 400 }]) {
      expect(sum({ ...base, ...patch })).toBe(100);
    }
  });

  it("leaves out only the stage it has no start for", () => {
    const s = stageDurations({ ...base, startedAt: null, editedAt: null });
    expect(s.explore).toBeNull();
    expect(s.edit).toBeNull();
    expect(s.submit).toBe(5);
  });
});
