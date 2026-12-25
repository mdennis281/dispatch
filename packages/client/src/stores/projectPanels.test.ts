/**
 * The right panel's rows belong to the project on screen. Its three reads run
 * one after another and two of them go to GitHub, so they can take seconds, and
 * the human can switch projects in the meantime. An answer that arrived after
 * the switch used to replace the new project's worktrees, PRs and runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const worktrees = vi.fn();
const prs = vi.fn();
const runs = vi.fn();
const memories = vi.fn();

vi.mock("../lib/api.js", () => ({
  ApiError: class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  api: {
    worktrees: { list: (projectId: string) => worktrees(projectId) },
    github: {
      prs: (projectId: string) => prs(projectId),
      runs: (projectId: string) => runs(projectId),
    },
    memory: { list: (projectId: string) => memories(projectId) },
  },
}));

const { applyServerEvent, loadProjectPanels, useChats, usePanels, useProjects } = await import(
  "./index.js"
);

/** A promise the test settles by hand, so it decides which answer is the slow one. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The rows a project's requests answer with, each named after the project. */
const rowsOf = (projectId: string) => ({
  worktrees: [{ path: `/repos/${projectId}`, branch: `${projectId}-branch` }],
  prs: [{ number: 7, title: `${projectId} PR` }],
  workflowRuns: [{ id: `${projectId}-run` }],
});

const shown = () => {
  const { worktrees, prs, workflowRuns } = usePanels.getState();
  return { worktrees, prs, workflowRuns };
};

beforeEach(() => {
  worktrees.mockReset().mockImplementation(async (id: string) => rowsOf(id).worktrees);
  prs.mockReset().mockImplementation(async (id: string) => rowsOf(id).prs);
  runs.mockReset().mockImplementation(async (id: string) => rowsOf(id).workflowRuns);
  memories.mockReset().mockResolvedValue([]);
  usePanels.getState().hydrate({ worktrees: [], diffs: {}, prs: [], workflowRuns: [] });
  useProjects.setState({ activeProjectId: "old" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the right panel's rows after a project switch", () => {
  it("shows the rows of the project on screen", async () => {
    await loadProjectPanels("old");
    expect(shown()).toEqual(rowsOf("old"));
  });

  // Each of the three reads can be the one still running at the switch.
  it.each([
    ["worktrees", worktrees],
    ["PRs", prs],
    ["workflow runs", runs],
  ] as const)("keeps the new project's rows when the old one's %s arrive late", async (_, read) => {
    const slow = deferred<unknown[]>();
    const answer = read.getMockImplementation()!;
    read.mockImplementation((id: string) => (id === "old" ? slow.promise : answer(id)));

    const oldLoad = loadProjectPanels("old");
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("old"));

    useProjects.setState({ activeProjectId: "new" });
    await loadProjectPanels("new");
    expect(shown()).toEqual(rowsOf("new"));

    slow.resolve(await answer("old"));
    await oldLoad;
    expect(shown()).toEqual(rowsOf("new"));
  });

  it("does not blank the new project's rows when the old one's request fails late", async () => {
    const slow = deferred<unknown[]>();
    runs.mockImplementation((id: string) =>
      id === "old" ? slow.promise : Promise.resolve(rowsOf(id).workflowRuns),
    );
    const oldLoad = loadProjectPanels("old");
    await vi.waitFor(() => expect(runs).toHaveBeenCalledWith("old"));

    useProjects.setState({ activeProjectId: "new" });
    await loadProjectPanels("new");

    slow.reject(new Error("gh timed out"));
    await oldLoad;
    expect(shown()).toEqual(rowsOf("new"));
  });

  // The turn-end refresh waits 400 ms before it loads, so a switch can fall
  // between the two and the load itself starts for a project nobody is looking at.
  it("ignores a turn-end refresh that starts after the switch", async () => {
    vi.useFakeTimers();
    useChats.setState({ byId: { c1: { id: "c1", projectId: "old" } as never } });
    applyServerEvent({ type: "chat-status", chatId: "c1", status: "idle" } as never);

    useProjects.setState({ activeProjectId: "new" });
    await loadProjectPanels("new");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(shown()).toEqual(rowsOf("new"));
  });
});
