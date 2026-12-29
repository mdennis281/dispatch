import { describe, expect, it } from "vitest";
import { isRunnerActive, RunnerStatusSchema } from "./domain.js";

describe("isRunnerActive", () => {
  it("counts a runner until its process is gone", () => {
    expect(RunnerStatusSchema.options.filter((status) => isRunnerActive({ status }))).toEqual(["starting", "running", "stopping"]);
  });
});
