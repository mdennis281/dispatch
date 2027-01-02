import { describe, expect, it } from "vitest";
import { partialBuckets, throughput, trend } from "./PrFlowMetrics.js";

const of = (minutes: number | null, n = 20) => {
  const v = minutes === null ? null : minutes * 60_000;
  return { n, average: v, median: v, p90: v };
};

describe("trend", () => {
  it("says which way and by how much", () => {
    expect(trend(of(21), of(7))).toEqual({ text: "14m slower", slower: true, notable: true });
    expect(trend(of(7), of(21))).toMatchObject({ text: "14m faster", slower: false });
  });
  it("calls a small move no move, whether small in minutes or in proportion", () => {
    expect(trend(of(1), of(0.5))?.notable).toBe(false);
    expect(trend(of(105), of(100))?.notable).toBe(false);
  });
  it("says nothing on too few PRs or an empty period", () => {
    expect(trend(of(21, 2), of(7))).toBeNull();
    expect(trend(of(21), of(null, 0))).toBeNull();
  });
});

const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 11, 7);

describe("throughput", () => {
  const over = (days: number, merged: number, previousMerged: number, oldest = 0) =>
    throughput({ from: MONDAY, to: MONDAY + days * DAY, oldest, summary: { merged, previousMerged } });

  it("is per week over weeks and per day over days", () => {
    expect(over(28, 40, 20)).toEqual({ unit: "week", rate: 10, change: 1 });
    expect(over(7, 21, 42)).toEqual({ unit: "day", rate: 3, change: -0.5 });
  });
  it("does not compare with a period that was only partly measured, or a handful of PRs", () => {
    expect(over(28, 40, 20, MONDAY - 10 * DAY).change).toBeNull();
    expect(over(28, 40, 2).change).toBeNull();
  });
  it("does not blow up a window that has barely started", () => {
    expect(over(1 / 24, 2, 0)).toMatchObject({ unit: "day", rate: 2 });
  });
});

describe("partialBuckets", () => {
  const WEEK = 7 * DAY;
  const buckets = [MONDAY, MONDAY + WEEK];
  it("marks a first week cut by the window and a last week still running", () => {
    const got = partialBuckets({ bucket: "week", buckets, from: MONDAY + DAY, to: MONDAY + WEEK + DAY });
    expect([...got]).toEqual(buckets);
  });
  it("marks nothing when the window is whole buckets", () => {
    expect(partialBuckets({ bucket: "week", buckets, from: MONDAY, to: MONDAY + 2 * WEEK }).size).toBe(0);
    const dec = Date.UTC(2026, 11, 1);
    expect(partialBuckets({ bucket: "month", buckets: [dec], from: dec, to: Date.UTC(2027, 0, 1) }).size).toBe(0);
  });
});
