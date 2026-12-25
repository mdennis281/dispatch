/**
 * A client is sent less than the server keeps of a PR (shared/src/pr-roster.ts).
 * Whatever draws a PR from the roster has to look the same as from the record.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PrRecordSchema, prRosterRow, type PrRosterRow } from "@dispatch/shared";
import { OrphanPrRow, PrMark } from "../../home/rowBits.js";
import { ReviewAgentChip } from "../../pr/ReviewAgentChip.js";
import { PrStatePanel, PrStateStrip } from "./PrStateView.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00Z`;

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

const record = (more: object) =>
  PrRecordSchema.parse({
    key: "o/r#5", repo: "o/r", number: 5, url: "https://gh/5", title: "T", branch: "b", baseBranch: "main", author: "ann",
    projectId: "p1", chatId: "c1", headRefOid: "0123456789", labels: ["x"], additions: 1, deletions: 2, changedFiles: 3,
    firstSeenAt: 1, lastPolledAt: 2, lastChangedAt: NOW - 60_000, nextPollAt: 4, quietPolls: 5, watchedUntil: 6,
    createdAt: at(1), updatedAt: at(2), mergedAt: at(3), closedAt: at(3), commentCount: 7, mergeStateStatus: "DIRTY",
    threads: [
      { id: "open", isResolved: false, author: "bob", path: "a.ts", line: 3, body: "why?", url: "https://gh/5#1", createdAt: at(4) },
      { id: "resolved", isResolved: true, body: "fixed" },
      { id: "outdated", isResolved: false, isOutdated: true, body: "gone" },
    ],
    checks: [
      { name: "test", workflowName: "CI", status: "completed", conclusion: "failure", startedAt: at(5), completedAt: at(6), url: "https://gh/run" },
      { name: "lint", workflowName: "CI", status: "in_progress", startedAt: at(11) },
    ],
    reviewers: [{ login: "bob", state: "commented", submittedAt: at(7), stale: true }, { login: "eve", state: "in_progress" }],
    reviewAgent: { chatId: "r1", requestedBy: "c1", reviewedAt: NOW - 9_000, postedAt: NOW - 5_000, rounds: 1, maxRounds: 1, findings: 2 },
    ...more,
  });

const everywhere = (pr: PrRosterRow) =>
  renderToStaticMarkup(
    <>
      <PrStateStrip pr={pr} live />
      <PrStatePanel pr={pr} reviewAgent={pr.reviewAgent} live />
      <ReviewAgentChip state={pr.reviewAgent} />
      <PrMark prs={[pr]} />
      <OrphanPrRow pr={pr} />
    </>,
  );

it.each([
  ["an open PR", { state: "open", mergeable: false, reviewDecision: "changes_requested" }],
  ["a merged PR", { state: "merged" }],
  ["a closed draft on hold, its review asked for", { state: "closed", isDraft: true, hold: true, reviewAgent: { requestedBy: "c1", requestedAt: NOW - 1_000, requestedSha: "s" } }],
])("%s looks the same from the roster", (_, more) => {
  const full = record(more);
  const row = prRosterRow(full);
  expect(JSON.stringify(row).length).toBeLessThan(JSON.stringify(full).length * 0.8);
  // A settled PR's checks arrive when its card is opened.
  const opened = { ...row, checks: row.checks ?? full.checks };
  expect(everywhere(opened)).toBe(everywhere(full));
  expect(everywhere(opened)).toContain("why?");
});

const NONE = "No checks are reporting";

it.each(["merged", "closed"])("a %s PR says its checks are loading, not that it has none", (state) => {
  const row = prRosterRow(record({ state }));
  const panel = (failed: boolean) =>
    renderToStaticMarkup(<PrStatePanel pr={row} live checksLoad={{ failed, retry: () => {} }} />);

  expect(row).not.toHaveProperty("checks");
  expect(panel(false)).toContain("Loading checks…");
  expect(panel(false)).not.toContain(NONE);
  expect(panel(true)).toContain("Couldn&#x27;t load the checks");
  expect(panel(true)).not.toContain(NONE);
});

it("a settled PR that has no checks says so without asking", () => {
  const row = prRosterRow(record({ state: "merged", checks: [] }));
  expect(renderToStaticMarkup(<PrStatePanel pr={row} live />)).toContain(NONE);
});
