import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrRecord, WorkflowRun } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import {
  RUN_EXPECT_MS,
  RUN_FIRST_LOOK_MS,
  RUN_POLL_MS,
  RUN_SLOW_POLL_MS,
  WorkflowRunWatcher,
} from "./workflow-run-watcher.js";

const REPO = "acme/widgets";
const START = Date.parse("2026-12-28T12:00:00Z");
const HOUR = 60 * 60_000;

const run = (id: number, status: WorkflowRun["status"], more: Partial<WorkflowRun> = {}): WorkflowRun =>
  ({ id, name: "CI", status, conclusion: status === "completed" ? "success" : null, ...more });
const at = (ms: number) => new Date(ms).toISOString();

let bus: EventBus;
let watcher: WorkflowRunWatcher;
/** What GitHub lists, newest first. */
let listed: WorkflowRun[];
let said: string[];
const listRuns = vi.fn();
const getRun = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  bus = new EventBus();
  listed = [];
  said = [];
  listRuns.mockReset().mockImplementation(async () => listed);
  getRun.mockReset().mockResolvedValue(null);
  bus.on("workflow-update", (e) => said.push(`${e.projectId} #${e.run.id} ${e.run.conclusion ?? e.run.status}`));
  watcher = new WorkflowRunWatcher({ bus, github: { listRuns, getRun } });
  watcher.start();
});

afterEach(() => {
  watcher.dispose();
  vi.useRealTimers();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const heard = () => said.splice(0);

describe("a run somebody is looking at", () => {
  it("is followed until it finishes, and then the repo is left alone", async () => {
    watcher.seen("p1", REPO, [run(2, "queued"), run(1, "completed", { updatedAt: at(START - HOUR) })]);
    expect(heard()).toEqual(["p1 #2 queued"]);

    listed = [run(2, "in_progress")];
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #2 in_progress"]);

    // Nothing moved: nothing to say.
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual([]);

    listed = [run(2, "completed", { conclusion: "failure", updatedAt: at(START) })];
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #2 failure"]);

    const looks = listRuns.mock.calls.length;
    await pass(HOUR);
    expect(listRuns).toHaveBeenCalledTimes(looks);
  });

  it("costs nothing when every run is finished", async () => {
    watcher.seen("p1", REPO, [run(1, "completed", { updatedAt: at(START) })]);
    await pass(HOUR);
    expect(listRuns).not.toHaveBeenCalled();
    expect(heard()).toEqual([]);
  });

  it("is asked for by name once newer runs push it off the list", async () => {
    watcher.seen("p1", REPO, [run(1, "in_progress")]);
    heard();
    listed = [run(9, "completed", { updatedAt: at(START - HOUR) })];
    getRun.mockResolvedValue(run(1, "completed", { updatedAt: at(START) }));
    await pass(RUN_POLL_MS);
    expect(getRun).toHaveBeenCalledWith(REPO, 1);
    expect(heard()).toEqual(["p1 #1 success"]);
  });

  it("tells every project that is a folder of the repo", async () => {
    watcher.seen("p1", REPO, [run(1, "queued")]);
    watcher.seen("p2", REPO, [run(1, "queued")]);
    heard();
    listed = [run(1, "in_progress")];
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 in_progress", "p2 #1 in_progress"]);
  });
});

describe("a run that was just started", () => {
  it("is found once GitHub lists it, and history is not announced with it", async () => {
    listed = [run(1, "completed", { updatedAt: at(START - HOUR) })];
    watcher.expect("p1", REPO);
    await pass(RUN_FIRST_LOOK_MS);
    expect(heard()).toEqual([]);

    listed = [run(3, "queued"), run(2, "queued"), ...listed];
    await pass(RUN_POLL_MS);
    // Oldest first: the client puts each new row on top.
    expect(heard()).toEqual(["p1 #2 queued", "p1 #3 queued"]);
  });

  it("is announced even if it finished before the first look", async () => {
    listed = [run(5, "completed", { updatedAt: at(START + 1_000) })];
    watcher.expect("p1", REPO);
    await pass(RUN_FIRST_LOOK_MS);
    expect(heard()).toEqual(["p1 #5 success"]);
  });

  it("is announced when it is a re-run that failed again between two looks", async () => {
    const failed = (ms: number) => run(1, "completed", { conclusion: "failure", updatedAt: at(ms) });
    listed = [failed(START - HOUR)];
    watcher.expect("p1", REPO);
    await pass(RUN_FIRST_LOOK_MS);
    listed = [failed(START + 10_000)];
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 failure"]);
  });

  // A re-run keeps its old place, which in a busy repo is far below what a look reads.
  it("is found by id when it is a re-run too old to be listed", async () => {
    const old = run(1, "completed", { conclusion: "failure", updatedAt: at(START - HOUR) });
    getRun.mockResolvedValue(old);
    watcher.expect("p1", REPO, [1]);
    // GitHub has not caught up with the re-run yet: that is not news, and not the end of it.
    await pass(RUN_FIRST_LOOK_MS);
    expect(heard()).toEqual([]);

    getRun.mockResolvedValue(run(1, "in_progress", { updatedAt: at(START + 5_000) }));
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 in_progress"]);

    await pass(RUN_EXPECT_MS);
    getRun.mockResolvedValue(run(1, "completed", { updatedAt: at(START + 90_000) }));
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 success"]);
  });

  it("stops being looked for when it never turns up", async () => {
    watcher.expect("p1", REPO);
    await pass(RUN_EXPECT_MS + RUN_POLL_MS);
    const looks = listRuns.mock.calls.length;
    await pass(HOUR);
    expect(listRuns).toHaveBeenCalledTimes(looks);
  });
});

// `/workflows/status` reads one workflow at a time, so its answer can be old when it gets here.
describe("a reading older than what everybody was told", () => {
  const going = run(1, "in_progress", { updatedAt: at(START) });
  const done = run(1, "completed", { updatedAt: at(START + 10_000) });

  it("does not set a finished run going again", async () => {
    watcher.seen("p1", REPO, [going, run(2, "in_progress", { updatedAt: at(START) })]);
    listed = [run(2, "in_progress", { updatedAt: at(START) }), done];
    await pass(RUN_POLL_MS);
    heard();
    watcher.seen("p1", REPO, [going]);
    expect(heard()).toEqual([]);
  });

  it("does not wake a repo that was forgotten, but a re-run does", async () => {
    watcher.seen("p1", REPO, [going]);
    listed = [done];
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 in_progress", "p1 #1 success"]);
    listRuns.mockClear();
    watcher.seen("p1", REPO, [going]);
    await pass(RUN_POLL_MS);
    expect(heard()).toEqual([]);
    expect(listRuns).not.toHaveBeenCalled();

    watcher.seen("p1", REPO, [run(1, "queued", { updatedAt: at(START + 40_000) })]);
    expect(heard()).toEqual(["p1 #1 queued"]);
  });
});

describe("a tracked PR", () => {
  const pr = (more: Partial<PrRecord>) =>
    bus.publish({ type: "pr-record-update", record: { projectId: "p1", repo: REPO, state: "open", checks: [], ...more } as PrRecord });

  it("gets its runs followed while its checks are running", async () => {
    listed = [run(1, "in_progress")];
    pr({ checks: [{ name: "build", status: "in_progress" }] as PrRecord["checks"] });
    await pass(RUN_FIRST_LOOK_MS);
    expect(heard()).toEqual(["p1 #1 in_progress"]);
  });

  it("gets what its merge started followed", async () => {
    listed = [run(2, "queued")];
    pr({ state: "merged", mergedAt: at(START - 1_000) });
    await pass(RUN_FIRST_LOOK_MS);
    expect(heard()).toEqual(["p1 #2 queued"]);
  });

  it.each<[string, Partial<PrRecord>]>([
    ["with its checks done", { checks: [{ name: "build", status: "completed" }] as PrRecord["checks"] }],
    ["merged long ago", { state: "merged", mergedAt: at(START - HOUR) }],
    ["of no project", { projectId: undefined, checks: [{ name: "build", status: "queued" }] as PrRecord["checks"] }],
  ])("%s starts nothing", async (_, more) => {
    pr(more);
    await pass(HOUR);
    expect(listRuns).not.toHaveBeenCalled();
  });
});

describe("what it costs when things go wrong", () => {
  it("looks less often while gh fails, and recovers", async () => {
    watcher.seen("p1", REPO, [run(1, "in_progress")]);
    heard();
    listRuns.mockRejectedValueOnce(new Error("rate limited"));
    await pass(RUN_POLL_MS);
    expect(listRuns).toHaveBeenCalledTimes(1);
    await pass(RUN_POLL_MS);
    expect(listRuns).toHaveBeenCalledTimes(1);
    listed = [run(1, "completed", { updatedAt: at(START) })];
    await pass(RUN_SLOW_POLL_MS - RUN_POLL_MS);
    expect(heard()).toEqual(["p1 #1 success"]);
  });

  it("slows down for a run that is stuck, and gives up in the end", async () => {
    listed = [run(1, "waiting")];
    watcher.seen("p1", REPO, listed);
    await pass(HOUR);
    listRuns.mockClear();
    await pass(10 * RUN_SLOW_POLL_MS);
    expect(listRuns).toHaveBeenCalledTimes(10);
    await pass(6 * HOUR);
    listRuns.mockClear();
    await pass(HOUR);
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("says nothing after dispose, even about an answer already on its way", async () => {
    let answer!: (runs: WorkflowRun[]) => void;
    listRuns.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    watcher.seen("p1", REPO, [run(1, "queued")]);
    heard();
    await pass(RUN_POLL_MS);
    watcher.dispose();
    answer([run(1, "completed", { updatedAt: at(START) })]);
    await watcher.drain();
    await pass(HOUR);
    expect(heard()).toEqual([]);
    expect(listRuns).toHaveBeenCalledTimes(1);
  });

  it("does nothing before it is started", async () => {
    const idle = new WorkflowRunWatcher({ bus, github: { listRuns, getRun } });
    idle.expect("p1", REPO);
    idle.seen("p1", REPO, [run(1, "queued")]);
    await pass(HOUR);
    expect(listRuns).not.toHaveBeenCalled();
    expect(heard()).toEqual([]);
  });
});
