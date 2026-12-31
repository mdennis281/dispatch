import { describe, expect, it } from "vitest";
import { isHeldByLabel } from "./workflow-hold.js";

describe("isHeldByLabel", () => {
  it("reads a hold label however somebody typed it, as the merge gate does", () => {
    // The PRs panel compared exactly, so a PR labelled "WIP" was refused by the
    // merge and shown as ready.
    for (const label of ["hold", "WIP", "Do-Not-Merge", " hold "]) expect(isHeldByLabel([label])).toBe(true);
  });

  it("is not held by any other label, or by none", () => {
    expect(isHeldByLabel(["bug", "holding"])).toBe(false);
    expect(isHeldByLabel(undefined)).toBe(false);
  });
});
