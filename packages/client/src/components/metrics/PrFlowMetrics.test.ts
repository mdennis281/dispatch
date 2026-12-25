import { describe, expect, it } from "vitest";
import { trend } from "./PrFlowMetrics.js";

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
