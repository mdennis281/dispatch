import { describe, expect, it } from "vitest";
import type { WorkflowRun, WorkflowWithLastRun } from "@dispatch/shared";
import { latestRun } from "./latestRun.js";

const run = (id: number, status: WorkflowRun["status"], updatedAt: string, workflowId = 7): WorkflowRun =>
  ({ id, name: "CI", workflowId, status, updatedAt });
const item = (lastRun: WorkflowRun | null): WorkflowWithLastRun =>
  ({ workflow: { id: 7, name: "CI", path: ".github/workflows/ci.yml" }, lastRun });

const T1 = "2026-12-28T12:00:00Z";
const T2 = "2026-12-28T12:05:00Z";

describe("latestRun", () => {
  it("shows a live update over the list that was read before it", () => {
    expect(latestRun(item(run(1, "in_progress", T1)), [run(1, "completed", T2)])?.status).toBe("completed");
  });

  it("does not go back to an older reading of the same run", () => {
    expect(latestRun(item(run(1, "completed", T2)), [run(1, "in_progress", T1)])?.status).toBe("completed");
  });

  it("moves on to a newer run, in whatever order the store has them", () => {
    const runs = [run(2, "completed", T2), run(3, "queued", T2), run(1, "completed", T1)];
    expect(latestRun(item(run(1, "completed", T1)), runs)?.id).toBe(3);
    expect(latestRun(item(run(4, "queued", T2)), runs)?.id).toBe(4);
  });

  it("finds the first run of a workflow that had none", () => {
    expect(latestRun(item(null), [run(1, "queued", T1)])?.id).toBe(1);
    expect(latestRun(item(null), [])).toBeNull();
  });

  // Two workflows may share a name, so only the id says whose run it is.
  it("leaves another workflow's runs alone, and runs that do not say whose they are", () => {
    const { workflowId: _, ...unowned } = run(9, "queued", T2);
    expect(latestRun(item(run(1, "completed", T1)), [run(8, "queued", T2, 99), unowned])?.id).toBe(1);
  });
});
