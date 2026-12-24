/**
 * An agent's tool must keep working when the PR catalog cannot be read, and the log must say it
 * could not: 26 call sites used to turn that fault into "no card" and leave no trace.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLogs, resetLoggingForTest, type LogCapture } from "../log.js";
import type { ManagerMcpPrRegistry } from "./mcp/manager-mcp.js";
import { recordingCatalog } from "./pr-catalog-binding.js";

let logs: LogCapture;
beforeEach(() => {
  resetLoggingForTest();
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
  resetLoggingForTest();
});

const boom = async (): Promise<never> => {
  throw new Error("database is locked");
};
const broken: ManagerMcpPrRegistry = {
  snapshot: boom,
  refresh: boom,
  reviewAgent: boom,
  refreshByThread: boom,
  snapshotByThread: boom,
  noteWatched: boom,
  noteReviewRequestError: boom,
  notePostedReview: boom,
  raiseReviewRoundCap: boom,
};

describe("recordingCatalog", () => {
  it("answers null and logs one line per kind of call when the catalog is unreadable", async () => {
    const c = recordingCatalog(broken, "chat1");
    expect(await c.snapshot(7, "o/r")).toBeNull();
    expect(await c.refresh(7, "o/r")).toBeNull();
    expect(await c.reviewAgent(7, "o/r")).toBeNull();
    expect(await c.refreshByThread("t1")).toBeNull();
    expect(await c.snapshotByThread("t1")).toBeNull();
    await c.noteWatched(7, "o/r");
    await c.noteReviewRequestError(7, "o/r", []);
    await c.notePostedReview(7, "o/r", {});
    await c.raiseReviewRoundCap?.(7, "o/r", 1);

    expect(logs.records).toHaveLength(9);
    expect(new Set(logs.records.map((r) => r.msg)).size).toBe(9);
    expect(logs.records[0]).toMatchObject({
      level: "warn", scope: "pr-catalog", msg: "PR catalog snapshot failed", chatId: "chat1", number: 7, repo: "o/r",
    });
  });

  it("logs a call that fails on every poll once", async () => {
    const c = recordingCatalog(broken, "chat1");
    for (let i = 0; i < 20; i++) await c.snapshot(7, "o/r");
    expect(logs.records).toHaveLength(1);
  });

  it("names every PR that fails, not only the first one each sweep reaches", async () => {
    const c = recordingCatalog(broken, "chat1");
    for (let sweep = 0; sweep < 3; sweep++) for (const n of [7, 8]) await c.refresh(n, "o/r");
    expect(logs.records.map((r) => r.number)).toEqual([7, 8]);
  });

  it("passes answers through untouched and logs nothing", async () => {
    const c = recordingCatalog({ ...broken, reviewAgent: async () => ({ rounds: 2 }) as never }, "chat1");
    expect(await c.reviewAgent(7)).toEqual({ rounds: 2 });
    expect(logs.records).toHaveLength(0);
  });
});
