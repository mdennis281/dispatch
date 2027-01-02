import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrRecordSchema, type PrRecord } from "@dispatch/shared";
import { StateDb } from "../store/db.js";
import { removeTemp } from "../temp.testkit.js";
import { PrFlowCollector } from "./pr-flow.js";
import { fetchMilestones, type FlowAnswer } from "./pr-flow-github.js";
import { PrFlowLedger, summarise, type PrFlowRecord } from "./pr-flow-ledger.js";
import { flowRows, workStarts, type FlowPr } from "./pr-flow-transcript.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 2, 12);
const at = (min: number) => T0 + min * MIN;
const iso = (min: number) => new Date(at(min)).toISOString();

const user = (min: number) => ({ kind: "user", ts: at(min), text: "do it" });
const tool = (min: number, name: string, input: Record<string, unknown> = {}) => ({
  kind: "tool_use", ts: at(min), name, input,
});
const cut = (min: number, branch: string) =>
  tool(min, "mcp__dispatch-workspace__worktree", { action: "create", branch });
const edit = (min: number, dir: string) => tool(min, "Edit", { file_path: `C:\\w\\${dir}\\a.ts` });
const transcript = (rows: object[]) => Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const pr = (branch: string, opened: number, merged?: number): FlowPr => ({
  key: branch, branch, openedAt: at(opened), mergedAt: merged === undefined ? null : at(merged),
});
const starts = async (rows: object[], prs: FlowPr[]) => {
  const found = await workStarts(await flowRows(transcript(rows)), prs);
  return Object.fromEntries(
    [...found].map(([k, v]) => [
      k,
      [v.startedAt, v.editedAt].map((t) => (t === null ? null : (t - T0) / MIN)),
    ]),
  );
};

describe("work starts", () => {
  it("starts at the request and finds the first edit in the PR's own worktree", async () => {
    expect(
      await starts(
        [user(0), tool(1, "Read"), tool(2, "Write", { file_path: "C:\\Temp\\notes.md" }), cut(5, "feat/one"), edit(9, "feat-one")],
        [pr("feat/one", 20)],
      ),
    ).toEqual({ "feat/one": [0, 9] });
  });

  it("does not charge a chat's idle night to the PR that came after it", async () => {
    expect(
      await starts([user(0), tool(2, "Read"), user(600), cut(603, "feat/one"), edit(605, "feat-one")], [pr("feat/one", 620)]),
    ).toEqual({ "feat/one": [600, 605] });
  });

  it("starts a second PR no earlier than the first one was opened", async () => {
    expect(
      await starts(
        [user(0), cut(2, "feat/one"), edit(4, "feat-one"), tool(20, "Read"), cut(22, "feat/two"), edit(25, "feat-two")],
        [pr("feat/two", 40), pr("feat/one", 18)],
      ),
    ).toEqual({ "feat/one": [0, 4], "feat/two": [20, 25] });
  });

  it("does not charge a PR with the review loop of the one before", async () => {
    const watch = (min: number) => tool(min, "mcp__dispatch-github__watch_pr", { number: 1 });
    const rows = [
      user(0), cut(2, "feat/one"), edit(4, "feat-one"),
      watch(20), edit(45, "feat-one"), watch(50), edit(75, "feat-one"), watch(80), tool(100, "mcp__dispatch-github__approve_pr"),
      user(103), cut(105, "feat/two"), edit(108, "feat-two"),
    ];
    // Landed first, then still open while the second one starts.
    expect(await starts(rows, [pr("feat/one", 18, 102), pr("feat/two", 120)])).toMatchObject({ "feat/two": [103, 108] });
    expect(await starts(rows, [pr("feat/one", 18), pr("feat/two", 120)])).toMatchObject({ "feat/two": [100, 108] });
  });

  it("keeps two PRs opened a minute apart to their own worktrees", async () => {
    const create = (min: number, name: string) =>
      tool(min, "mcp__dispatch-github__create_pr", { cwd: `/r/.worktrees/repo/${name}` });
    const rows = [user(0), edit(2, "tree-b"), user(600), edit(605, "tree-a"), create(619, "tree-a"), create(620.5, "tree-b")];
    expect(await starts(rows, [pr("feat/a-side", 619.2), pr("feat/b-side", 620.7)])).toEqual({
      // Its first sign, not the request at 600: B was unfinished, so the
      // minutes before could be either's.
      "feat/a-side": [605, 605],
      "feat/b-side": [0, 2],
    });
  });

  it("does not give a follow-up the work of the PR its branch or worktree came from", async () => {
    const create = (min: number) =>
      tool(min, "mcp__dispatch-github__create_pr", { cwd: "/r/.worktrees/repo/feat-one" });
    const rows = [user(0), edit(2, "feat-one"), create(17), user(1440), edit(1445, "feat-one"), create(1459)];
    const first = pr("feat/one", 18, 40);
    // The same branch again, then a new branch in the same worktree.
    for (const branch of ["feat/one", "feat/other"]) {
      const next = { ...pr(branch, 1460), key: "next" };
      expect(await starts(rows, [first, next])).toEqual({ "feat/one": [0, 2], next: [1440, 1445] });
    }
  });

  it("does not count the wait between a merge and the next request", async () => {
    const rows = [
      user(0), cut(2, "feat/one"), edit(4, "feat-one"), tool(60, "mcp__dispatch-github__watch_pr", { number: 1 }),
      user(125), cut(127, "feat/two"), edit(130, "feat-two"),
    ];
    expect(await starts(rows, [pr("feat/one", 18, 100), pr("feat/two", 140)])).toMatchObject({ "feat/two": [125, 130] });
  });

  it("finds edits made in an earlier PR's worktree before that one merged", async () => {
    const rows = [
      user(0), edit(4, "feat-one"), tool(26, "Bash", { command: "git checkout -b feat/two" }),
      ...[30, 50, 75, 105].map((t) => edit(t, "feat-one")),
      tool(109, "mcp__dispatch-github__create_pr", { cwd: "/r/.worktrees/repo/feat-one" }),
    ];
    for (const merged of [100, undefined]) {
      expect(await starts(rows, [pr("feat/one", 18, merged), pr("feat/two", 110)])).toMatchObject({ "feat/two": [26, 30] });
    }
  });

  it("starts a PR stacked on an unopened one where it was first touched", async () => {
    expect(
      await starts(
        [user(0), cut(2, "feat/one"), edit(4, "feat-one"), cut(10, "feat/two"), edit(12, "feat-two")],
        [pr("feat/one", 18), pr("feat/two", 19)],
      ),
    ).toMatchObject({ "feat/two": [10, 12] });
  });

  it("does not take one branch for another it is a prefix of", async () => {
    expect(
      await starts([user(0), cut(2, "fix/a-thing-2"), edit(3, "fix-a-thing-2"), cut(8, "fix/a-thing"), edit(9, "fix-a-thing")], [pr("fix/a-thing", 20)]),
    ).toEqual({ "fix/a-thing": [0, 9] });
  });

  it("takes a worktree's name from create_pr, but never a plain folder's", async () => {
    const rows = (cwd: string) => [
      user(0), tool(1, "Edit", { file_path: "C:\\p\\myrepo\\client\\a.ts" }), user(600),
      cut(601, "feat/two"), edit(605, "feat-two"), tool(619, "mcp__dispatch-github__create_pr", { cwd }),
    ];
    for (const cwd of ["C:\\p\\myrepo", "C:\\w\\.worktrees\\myrepo\\feat-two\\packages\\client"]) {
      expect(await starts(rows(cwd), [pr("feat/two", 620)])).toEqual({ "feat/two": [600, 605] });
    }
    // Named differently from its branch.
    expect(
      await starts(
        [user(0), edit(3, "odd-name"), tool(19, "mcp__dispatch-github__create_pr", { cwd: "/r/.claude/worktrees/odd-name" })],
        [pr("feat/two", 20)],
      ),
    ).toEqual({ "feat/two": [0, 3] });
  });

  it("counts a file written from a shell as an edit", async () => {
    expect(
      await starts(
        [
          user(0),
          cut(2, "feat/one"),
          tool(4, "Bash", { command: "cat /w/feat-one/a.ts" }),
          tool(6, "Bash", { command: "cat > /w/feat-one/a.ts <<'EOF'\nx\nEOF" }),
        ],
        [pr("feat/one", 20)],
      ),
    ).toEqual({ "feat/one": [0, 6] });
  });

  it("says nothing about a PR the chat never worked on", async () => {
    expect(await starts([user(0), edit(1, "other")], [pr("feat/one", 20)])).toEqual({ "feat/one": [null, null] });
  });

  it("ignores a marker quoted in another row, and a torn last line", async () => {
    const quoted = { kind: "tool_result", ts: at(1), output: '{"kind":"user","ts":1}' };
    const buf = Buffer.concat([transcript([user(0), quoted]), Buffer.from('{"kind":"user","ts":17')]);
    expect(await flowRows(buf)).toHaveLength(1);
  });
});

const RAW = {
  createdAt: iso(20),
  mergedAt: iso(60),
  author: { login: "me" },
  first: { nodes: [{ commit: { authoredDate: iso(18) } }] },
  last: {
    nodes: [{
      commit: {
        committedDate: iso(35),
        statusCheckRollup: { contexts: { nodes: [{ completedAt: iso(38) }, { createdAt: iso(42) }, {}, { completedAt: iso(75) }] } },
      },
    }],
  },
  reviews: {
    nodes: [
      { author: { login: "github-advanced-security" }, submittedAt: iso(21) },
      { author: { login: "me" }, submittedAt: iso(22) },
      { author: { login: "reviewer" }, submittedAt: iso(30) },
    ],
  },
};
const answering = (answer: FlowAnswer | null) => async () => answer;

describe("GitHub milestones", () => {
  it("skips scanners, the author's own replies and checks that ran after the merge", async () => {
    const got = await fetchMilestones(answering({ data: { repository: { p7: RAW } } }), "o/r", [7]);
    expect(got.get(7)).toEqual({
      openedAt: at(20), mergedAt: at(60), committedAt: at(18), reviewedAt: at(30), readyAt: at(42),
    });
  });

  it("does not count a review that came after the merge", async () => {
    const late = { ...RAW, reviews: { nodes: [{ author: { login: "reviewer" }, submittedAt: iso(61) }] } };
    const got = await fetchMilestones(answering({ data: { repository: { p7: late } } }), "o/r", [7]);
    expect(got.get(7)?.reviewedAt).toBeNull();
  });

  it("remembers a missing PR but not one GitHub failed to answer for", async () => {
    const got = await fetchMilestones(
      answering({
        data: { repository: { p1: null, p2: null } },
        errors: [
          { type: "NOT_FOUND", path: ["repository", "p1"] },
          { type: "RESOURCE_LIMITS_EXCEEDED", path: ["repository", "p2"] },
        ],
      }),
      "o/r",
      [1, 2],
    );
    expect([...got]).toEqual([[1, null]]);
    expect((await fetchMilestones(answering(null), "o/r", [1])).size).toBe(0);
  });
});

describe("ledger and collector", () => {
  let dir: string;
  let db: StateDb;
  let ledger: PrFlowLedger;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cm-prflow-"));
    db = new StateDb(dir);
    ledger = new PrFlowLedger(db, () => at(4 * 24 * 60));
  });
  afterEach(async () => {
    db.close();
    await removeTemp(dir);
  });

  const row = (n: number, startMin: number, mergedMin: number, projectId = "p1"): PrFlowRecord => ({
    key: `o/r#${n}`, repo: "o/r", number: n, title: `PR ${n}`, url: "u", projectId, chatId: "c",
    startedAt: at(startMin), editedAt: null, committedAt: at(startMin + 1), openedAt: at(startMin + 2),
    reviewedAt: null, readyAt: null, mergedAt: at(mergedMin),
  });

  it("buckets by merge, keeps quiet buckets at both ends, and compares with the window before", () => {
    const day = 24 * 60;
    ledger.write([row(1, 0, 10), row(2, 0, 30), row(3, 2 * day, 2 * day + 60, "p2"), row(4, -3 * day, -3 * day + 5)]);
    const r = ledger.report({ from: at(-day), to: at(3 * day), bucket: "day", stat: "average" });
    expect(r.totals).toEqual([null, 20 * MIN, null, 60 * MIN, null]);
    expect(r.merged).toEqual([0, 2, 0, 1, 0]);
    expect(r.summary.merged).toBe(3);
    expect(r.summary.previousTotal).toMatchObject({ n: 1, median: 5 * MIN });
    expect(r.slowest.map((s) => s.number)).toEqual([3, 2, 1]);
    // Filtering narrows the numbers but not the list you filter from.
    const one = ledger.report({ projectIds: ["p2"] });
    expect(one.summary.merged).toBe(1);
    expect(one.projects).toEqual([{ value: "p1", count: 3 }, { value: "p2", count: 1 }]);
  });

  it("does not reach back before the first measured PR", () => {
    const day = 24 * 60;
    ledger.write([row(1, 0, 10)]);
    const r = ledger.report({ from: at(-30 * day), to: at(day), bucket: "day" });
    expect(r.from).toBe(at(10));
    expect(r.merged).toEqual([1, 0]);
  });

  it("answers an empty ledger", () => {
    expect(ledger.report({})).toMatchObject({ buckets: [], measured: 0, pending: 0, oldest: null });
  });

  it("measures a merged PR once, including the review Dispatch posted itself", async () => {
    const record: PrRecord = PrRecordSchema.parse({
      key: "o/r#7", repo: "o/r", number: 7, url: "u", title: "t", branch: "feat/one", baseBranch: "main",
      state: "merged", isDraft: false, labels: [], hold: false, mergeable: null, reviewDecision: null,
      reviewers: [], threads: [], checks: [], projectId: "p1", chatId: "c1", firstSeenAt: 1, lastChangedAt: 1,
      reviewAgent: { rounds: 1, postedAt: at(26) },
    });
    db.prepare("INSERT INTO pr (key, body) VALUES (?, ?)").run(record.key, JSON.stringify(record));
    const path = join(dir, "messages.jsonl");
    await writeFile(path, transcript([user(0), cut(5, "feat/one"), edit(9, "feat-one")]));
    expect(ledger.unmeasured()).toEqual(["o/r#7"]);

    const make = (graphql: () => Promise<FlowAnswer | null>) =>
      new PrFlowCollector({
        store: {
          getPrRecord: async () => record,
          chatOrNull: async () => null,
          chatTranscriptPath: () => path,
        },
        bus: { on: () => () => {} },
        ledger,
        graphql,
      });
    // No answer writes nothing and keeps the PR to try again, however it failed.
    const failures = [answering(null), async () => Promise.reject(new Error("not JSON"))];
    let answers: () => Promise<FlowAnswer | null> = failures[0]!;
    const collector = make(() => answers());
    for (const failure of failures) {
      answers = failure;
      expect(await collector.measure(["o/r#7"])).toBe(0);
      expect(collector.unansweredCount).toBe(1);
      expect(ledger.unmeasured()).toEqual(["o/r#7"]);
    }

    // A first commit written long before this work says nothing about the work.
    const old = { ...RAW, first: { nodes: [{ commit: { authoredDate: iso(-14_400) } }] } };
    answers = answering({ data: { repository: { p7: old } } });
    expect(await collector.measure(["o/r#7"])).toBe(1);
    expect(collector.unansweredCount).toBe(0);
    expect(ledger.report({}).slowest[0]).toMatchObject({
      totalMs: 60 * MIN,
      stages: { explore: 9 * MIN, edit: null, submit: 11 * MIN },
    });

    answers = answering({ data: { repository: { p7: RAW } } });
    expect(await collector.measure(["o/r#7"])).toBe(1);
    expect(ledger.unmeasured()).toEqual([]);
    expect(ledger.has("o/r#7")).toBe(true);
    expect(ledger.report({}).slowest[0]).toMatchObject({
      totalMs: 60 * MIN,
      stages: { explore: 9 * MIN, edit: 9 * MIN, submit: 2 * MIN, review: 6 * MIN, rework: 16 * MIN, land: 18 * MIN },
    });
  });

  it("summarises", () => {
    expect(summarise([null, 4, 1, 3, 2])).toEqual({ n: 4, average: 2.5, median: 2.5, p90: 4 });
    expect(summarise([null])).toEqual({ n: 0, average: null, median: null, p90: null });
  });
});
