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
const prDetail = vi.fn();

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
      prDetail: (projectId: string, number: number) => prDetail(projectId, number),
    },
    memory: { list: (projectId: string) => memories(projectId) },
  },
}));

const { applyServerEvent, loadProjectPanels, useChats, usePanels, useProjects } = await import(
  "./index.js"
);
const { refreshPr, refreshRuns } = await import("./projectLoads.js");
const { ApiError } = await import("../lib/api.js");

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
  prs: [{ number: 7, url: `https://gh/${projectId}/pull/7`, title: `${projectId} PR` }],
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
  prDetail.mockReset().mockImplementation(async (id: string) => ({ ...rowsOf(id).prs[0], checks: [id] }));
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

/** The PR card's poll and the Actions tab's Refresh, which fold single rows in. */
describe("a row refreshed after a project switch", () => {
  it("is folded into the project on screen", async () => {
    await loadProjectPanels("old");
    await refreshPr("old", 7);
    runs.mockResolvedValue([{ id: "later-run" }]);
    await refreshRuns("old");
    expect(shown().prs).toEqual([{ ...rowsOf("old").prs[0], checks: ["old"] }]);
    expect(shown().workflowRuns).toEqual([{ id: "later-run" }, { id: "old-run" }]);
  });

  // Both projects have a PR #7, so the old one's detail used to replace the new one's row.
  it("does not put the old project's PR over the new one's", async () => {
    const slow = deferred<unknown>();
    prDetail.mockReturnValueOnce(slow.promise);
    const refresh = refreshPr("old", 7);
    useProjects.setState({ activeProjectId: "new" });
    await loadProjectPanels("new");
    slow.resolve({ number: 7, title: "old PR" });
    await refresh;
    expect(shown()).toEqual(rowsOf("new"));
  });

  it("does not add the old project's runs to the new one's", async () => {
    const slow = deferred<unknown[]>();
    runs.mockReturnValueOnce(slow.promise);
    const refresh = refreshRuns("old");
    useProjects.setState({ activeProjectId: "new" });
    await loadProjectPanels("new");
    slow.resolve(rowsOf("old").workflowRuns);
    await refresh;
    expect(shown()).toEqual(rowsOf("new"));
  });
});

/**
 * Having no GitHub remote is a fact about the project, not a failed read. Every
 * turn's end used to ask GitHub's two lists again, and the server logged both.
 */
describe("a project with no GitHub remote", () => {
  const noRemote = () => new ApiError(409, "This project has no GitHub remote");
  const known = () => usePanels.getState().noGithubRemote;
  const endTurn = async () => {
    vi.useFakeTimers();
    useChats.setState({ byId: { c1: { id: "c1", projectId: "old" } as never } });
    applyServerEvent({ type: "chat-status", chatId: "c1", status: "idle" } as never);
    await vi.advanceTimersByTimeAsync(1_000);
  };

  beforeEach(() => {
    prs.mockRejectedValue(noRemote());
    runs.mockRejectedValue(noRemote());
  });

  it("is remembered, and asked about once", async () => {
    await loadProjectPanels("old");
    expect(known()).toBe("old");
    expect(shown()).toEqual({ ...rowsOf("old"), prs: [], workflowRuns: [] });
    expect(prs).toHaveBeenCalledTimes(1);
    expect(runs).not.toHaveBeenCalled();
  });

  it("is not asked about again when a turn ends, though its worktrees are", async () => {
    await loadProjectPanels("old");
    await endTurn();
    expect(worktrees).toHaveBeenCalledTimes(2);
    expect(prs).toHaveBeenCalledTimes(1);
    expect(known()).toBe("old");
  });

  it("is asked about again when somebody looks, and forgotten once it has one", async () => {
    await loadProjectPanels("old");
    prs.mockResolvedValue(rowsOf("old").prs);
    runs.mockResolvedValue(rowsOf("old").workflowRuns);
    await loadProjectPanels("old");
    expect(known()).toBeNull();
    expect(shown()).toEqual(rowsOf("old"));
  });

  it("is learnt from the Actions list too, but not for a project already left", async () => {
    await expect(refreshRuns("old")).rejects.toThrow();
    expect(known()).toBe("old");
    await expect(refreshRuns("other")).rejects.toThrow();
    expect(known()).toBe("old");
  });

  // An agent adds the remote and opens a PR within one turn. The turn's end used to
  // blank the row the server had just pushed, until somebody pressed "Check again".
  it.each([
    ["PR", { type: "pr-update", projectId: "old", pr: rowsOf("old").prs[0] }],
    ["run", { type: "workflow-update", projectId: "old", run: rowsOf("old").workflowRuns[0] }],
  ])("is disproved by a %s the server pushes", async (_, evt) => {
    await loadProjectPanels("old");
    applyServerEvent(evt as never);
    expect(known()).toBeNull();

    prs.mockResolvedValue(rowsOf("old").prs);
    runs.mockResolvedValue(rowsOf("old").workflowRuns);
    await endTurn();
    expect(shown()).toEqual(rowsOf("old"));
  });

  it("is not what a failed read says", async () => {
    prs.mockRejectedValue(new ApiError(502, "gh pr list did not answer in time"));
    runs.mockResolvedValue(rowsOf("old").workflowRuns);
    await loadProjectPanels("old");
    expect(known()).toBeNull();
    await endTurn();
    expect(prs).toHaveBeenCalledTimes(2);
  });
});

/**
 * Every window hears every project's events. A PR somebody refreshed in another
 * project, on another device, used to take the place of the one with the same
 * number here.
 */
describe("a live update from another project", () => {
  const pr = (projectId: string, number = 7) =>
    ({ type: "pr-update", projectId, pr: { number, url: `https://gh/${projectId}/pull/${number}`, title: `${projectId} PR` } }) as never;
  const run = (projectId: string, id = "old-run") => ({ type: "workflow-update", projectId, run: { id, name: projectId } }) as never;
  const tree = (path: string, more: object = {}) => ({ type: "worktree-update", worktree: { path, branch: "b", ...more } }) as never;

  beforeEach(async () => {
    await loadProjectPanels("old");
  });

  it.each([
    ["a PR with the number of one shown", pr("other")],
    ["a PR not shown yet", pr("other", 8)],
    ["a run", run("other", "other-run")],
    ["a worktree", tree("/repos/other", { projectId: "other" })],
    ["a PR of no project here", { type: "pr-update", chatId: "c1", pr: { number: 7, url: "https://gh/fork/pull/7", title: "a fork's PR" } } as never],
  ])("leaves the rows on screen alone: %s", (_, evt) => {
    applyServerEvent(evt);
    expect(shown()).toEqual(rowsOf("old"));
  });

  it("lets the open project's own updates through", () => {
    applyServerEvent(pr("old", 8));
    applyServerEvent(run("old", "new-run"));
    applyServerEvent(tree("/repos/old/new", { projectId: "old" }));
    expect(shown()).toEqual({
      worktrees: [...rowsOf("old").worktrees, { path: "/repos/old/new", branch: "b", projectId: "old" }],
      prs: [{ number: 8, url: "https://gh/old/pull/8", title: "old PR" }, ...rowsOf("old").prs],
      workflowRuns: [{ id: "new-run", name: "old" }, ...rowsOf("old").workflowRuns],
    });
  });

  // Two projects can be two folders of one repo, and then they show the same PRs and runs.
  it("updates a row on screen, whichever project says so", () => {
    const merged = { ...rowsOf("old").prs[0], title: "merged" };
    applyServerEvent({ type: "pr-update", projectId: "other", pr: merged } as never);
    applyServerEvent(run("other"));
    expect(shown()).toEqual({ ...rowsOf("old"), prs: [merged], workflowRuns: [{ id: "old-run", name: "other" }] });
  });

  // A detach says only which path lost its chat.
  it("updates a worktree on screen that names no project, and adds none", () => {
    applyServerEvent(tree("/repos/old"));
    applyServerEvent(tree("/repos/other"));
    expect(shown().worktrees).toEqual([{ path: "/repos/old", branch: "b" }]);
  });
});
