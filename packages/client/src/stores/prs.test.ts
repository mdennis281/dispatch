import { describe, it, expect, beforeEach, vi } from "vitest";
import type { CheckRun, PrRecord, PrRosterRow } from "@dispatch/shared";

const checks = vi.fn<(key: string) => Promise<CheckRun[]>>();
const rows = vi.fn<(keys: string[]) => Promise<PrRosterRow[]>>();
const list = vi.fn<(query?: object) => Promise<PrRosterRow[]>>();
const listed = vi.fn<(query?: object) => Promise<PrRosterRow[]>>();
vi.mock("../lib/api.js", () => ({ api: { prs: { checks, rows, list, listed } } }));

const { usePrs, selectPrs, loadPrChecks, loadAllPrs, askForPrs, findPr, numberedPrs } = await import("./prs.js");

function rec(over: Partial<PrRecord> & Pick<PrRecord, "key">): PrRecord {
  return {
    repo: "octo/repo",
    number: 42,
    url: "https://github.com/octo/repo/pull/42",
    title: "feat: x",
    branch: "feat/x",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    labels: [],
    hold: false,
    mergeable: null,
    reviewDecision: null,
    reviewers: [],
    threads: [],
    checks: [],
    firstSeenAt: 1,
    lastPolledAt: 1,
    lastChangedAt: 1,
    nextPollAt: 0,
    quietPolls: 0,
    watchedUntil: 0,
    ...over,
  };
}

beforeEach(() => {
  for (const request of [checks, rows, list, listed]) request.mockReset();
  usePrs.getState().hydrate([]);
});

describe("PR catalog store", () => {
  it("keys by repo#number, so two repos' PR #42 coexist", () => {
    // The hazard that stopped the old project overlay from folding live events
    // in at all: PR numbers restart at 1 per repository.
    usePrs.getState().hydrate([
      rec({ key: "octo/repo#42", repo: "octo/repo" }),
      rec({ key: "other/repo#42", repo: "other/repo", title: "different PR" }),
    ]);
    expect(Object.keys(usePrs.getState().byKey)).toHaveLength(2);
    expect(usePrs.getState().byKey["other/repo#42"]!.title).toBe("different PR");
  });

  it("applies a pr-record-update in place", () => {
    usePrs.getState().hydrate([rec({ key: "octo/repo#42" })]);
    usePrs
      .getState()
      .upsert(rec({ key: "octo/repo#42", reviewDecision: "approved", lastChangedAt: 9 }));
    expect(usePrs.getState().byKey["octo/repo#42"]!.reviewDecision).toBe("approved");
    expect(Object.keys(usePrs.getState().byKey)).toHaveLength(1);
  });

  it("adds a PR it has never seen — a brand-new one needs no refetch", () => {
    usePrs.getState().hydrate([]);
    usePrs.getState().upsert(rec({ key: "octo/repo#7", number: 7 }));
    expect(selectPrs(usePrs.getState())).toHaveLength(1);
  });

  it("orders by last CHANGE, not by number or poll time", () => {
    // What you want at the top is the PR something just happened to.
    usePrs.getState().hydrate([
      rec({ key: "octo/repo#1", number: 1, lastChangedAt: 100, lastPolledAt: 999 }),
      rec({ key: "octo/repo#2", number: 2, lastChangedAt: 300 }),
      rec({ key: "octo/repo#3", number: 3, lastChangedAt: 200 }),
    ]);
    expect(selectPrs(usePrs.getState()).map((p) => p.number)).toEqual([2, 3, 1]);
  });

  it("replaces the whole roster on hydrate, so a reconnect drops stale rows", () => {
    usePrs.getState().hydrate([rec({ key: "octo/repo#42" })]);
    usePrs.getState().hydrate([rec({ key: "octo/repo#43", number: 43 })]);
    expect(Object.keys(usePrs.getState().byKey)).toEqual(["octo/repo#43"]);
  });
});

describe("the checks of a settled PR, which the roster leaves out", () => {
  const KEY = "octo/repo#42";
  const ci = (conclusion: "success" | "failure"): CheckRun[] => [{ name: "ci", status: "completed", conclusion }];
  const unsent: PrRosterRow = { ...rec({ key: KEY, state: "merged" }), checks: undefined };
  const shown = () => usePrs.getState().byKey[KEY]?.checks;

  it("are filled in when they are asked for", async () => {
    usePrs.getState().hydrate([unsent]);
    checks.mockResolvedValueOnce(ci("failure"));
    await loadPrChecks(KEY);
    expect(checks).toHaveBeenCalledWith(KEY);
    expect(usePrs.getState().byKey[KEY]).toEqual({ ...unsent, checks: ci("failure") });
  });

  it("do not replace newer ones an event brought meanwhile", async () => {
    usePrs.getState().hydrate([unsent]);
    checks.mockImplementationOnce(async () => {
      usePrs.getState().upsert(rec({ key: KEY, state: "merged", checks: ci("success") }));
      return ci("failure");
    });
    await loadPrChecks(KEY);
    expect(shown()).toEqual(ci("success"));
  });

  it("do not bring back a PR a reconnect dropped meanwhile", async () => {
    usePrs.getState().hydrate([unsent]);
    checks.mockImplementationOnce(async () => {
      usePrs.getState().hydrate([]);
      return ci("failure");
    });
    await loadPrChecks(KEY);
    expect(usePrs.getState().byKey).toEqual({});
  });

  it("say so when they cannot be read", async () => {
    usePrs.getState().hydrate([unsent]);
    checks.mockRejectedValueOnce(new Error("503"));
    await expect(loadPrChecks(KEY)).rejects.toThrow("503");
    expect(shown()).toBeUndefined();
  });
});

describe("the PRs a connect leaves out", () => {
  const pr = (number: number, more: Partial<PrRecord> = {}) => rec({ key: `o/r#${number}`, repo: "o/r", number, state: "merged", ...more });
  const here = () => selectPrs(usePrs.getState()).map((row) => row.key).sort();

  it("are asked for together, once, and not again when the server has none", async () => {
    rows.mockResolvedValueOnce([pr(1), pr(2)]);
    await Promise.all(["o/r#1", "o/r#2", "o/r#3", "o/r#1"].map(askForPrs));
    expect(rows.mock.calls).toEqual([[["o/r#1", "o/r#2", "o/r#3"]]]);
    expect(here()).toEqual(["o/r#1", "o/r#2"]);
    expect([...usePrs.getState().answered].sort()).toEqual(["o/r#1", "o/r#2", "o/r#3"]);
  });

  it("are asked for in as many requests as the server allows rows in one", async () => {
    rows.mockResolvedValue([]);
    await Promise.all(Array.from({ length: 51 }, (_, n) => askForPrs(`o/r#${n}`)));
    expect(rows.mock.calls.map(([keys]) => keys.length)).toEqual([50, 1]);
  });

  it("can be asked for again after a failure", async () => {
    rows.mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce([pr(1)]);
    await expect(askForPrs("o/r#1")).rejects.toThrow("503");
    expect(usePrs.getState().answered.size).toBe(0);
    await askForPrs("o/r#1");
    expect(here()).toEqual(["o/r#1"]);
  });

  it("do not replace what an event said while they were on their way", async () => {
    usePrs.getState().hydrate([pr(1, { state: "open" }), pr(2, { title: "before" })]);
    list.mockImplementationOnce(async () => {
      usePrs.getState().upsert(pr(1, { state: "merged" }));
      usePrs.getState().upsert(pr(3, { state: "merged" }));
      return [pr(1, { state: "open" }), pr(2, { title: "after" }), pr(3, { state: "open" })];
    });
    await loadAllPrs();
    const { byKey } = usePrs.getState();
    expect([byKey["o/r#1"]!.state, byKey["o/r#2"]!.title, byKey["o/r#3"]!.state]).toEqual(["merged", "after", "merged"]);
  });

  it("are read again when a reconnect came first: that answer is from before the gap", async () => {
    list
      .mockImplementationOnce(async () => {
        usePrs.getState().hydrate([]);
        return [pr(1, { state: "open" })];
      })
      .mockResolvedValueOnce([pr(1, { state: "merged" })]);
    await loadAllPrs();
    expect(usePrs.getState().byKey["o/r#1"]!.state).toBe("merged");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("are all here after the whole list, until the next connect", async () => {
    list.mockResolvedValue([pr(1)]);
    expect(usePrs.getState().complete).toBe(false);
    await Promise.all([loadAllPrs(), loadAllPrs()]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(usePrs.getState().complete).toBe(true);
    usePrs.getState().hydrate([]);
    expect(usePrs.getState()).toMatchObject({ byKey: {}, complete: false });
  });

  describe("found by a bare number", () => {
    const find = (chatId = "watcher") => findPr(usePrs.getState(), { number: 12 }, chatId, "p1")?.key;

    it("are the chat's own first", () => {
      usePrs.getState().hydrate([pr(12, { chatId: "watcher" }), rec({ key: "o/x#12", number: 12, projectId: "p1" })]);
      expect(find()).toBe("o/r#12");
    });

    it("are not guessed while another repo's PR with that number may be missing", async () => {
      usePrs.getState().hydrate([pr(12, { projectId: "p1" })]);
      expect(find()).toBeUndefined();

      list.mockResolvedValueOnce([rec({ key: "o/x#12", number: 12, projectId: "p1", state: "merged" })]);
      await askForPrs(numberedPrs("p1", 12));
      expect(list).toHaveBeenCalledWith({ scope: "project", projectId: "p1", q: "#12" });
      expect(find()).toBeUndefined();
    });

    it("are the project's only one, once the server has said so", async () => {
      usePrs.getState().hydrate([pr(12, { projectId: "p1" }), pr(12, { key: "o/elsewhere#12", projectId: "p2" })]);
      list.mockResolvedValueOnce([pr(12, { projectId: "p1" }), pr(121, { projectId: "p1" })]);
      await askForPrs(numberedPrs("p1", 12));
      expect(find()).toBe("o/r#12");
    });
  });
});
