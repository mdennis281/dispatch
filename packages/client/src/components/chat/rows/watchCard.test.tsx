/**
 * A `watch_pr` card whose PR a connect left out (stores/prs.ts). Static rendering
 * reads a store as it was created, so in here no PR is known at all.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { encodePrToolPayload, type PrSnapshot, type ToolResultRow, type ToolUseRow } from "@dispatch/shared";
import { PrMark } from "../../home/rowBits.js";
import { PrRunGroup } from "./PrRunGroup.js";

const use = (tool: string, input: object) =>
  ({ id: "use", chatId: "c1", ts: 1, kind: "tool_use", name: `mcp__dispatch-github__${tool}`, input }) as unknown as ToolUseRow;
const saved: PrSnapshot = {
  key: "o/r#7", repo: "o/r", number: 7, url: "https://gh/7", title: "T", branch: "b", baseBranch: "main", state: "open", isDraft: false, labels: [], hold: false,
  mergeable: null, reviewDecision: null, reviewers: [], threads: [], checks: [{ name: "ci", status: "completed", conclusion: "failure" }],
};
const result = {
  id: "result", chatId: "c1", ts: 2, kind: "tool_result",
  content: encodePrToolPayload({ v: 1, tool: "watch_pr", outcome: { ok: true, summary: "CI failed", details: [] }, pr: saved }),
} as unknown as ToolResultRow;
const card = (entry: { use: ToolUseRow; result?: ToolResultRow }) => renderToStaticMarkup(<PrRunGroup entries={[entry]} />);

it("shows the state saved with the call, and says that is what it is", () => {
  const html = card({ use: use("watch_pr", { number: 7 }), result });
  expect(html).toContain("1 failed");
  expect(html).toContain("as of this call");
  expect(html).not.toContain("live");
});

it("says the state is loading while a watch that has saved none still runs", () => {
  expect(card({ use: use("watch_pr", { number: 7, repo: "o/r" }) })).toContain("Loading the state of #7");
});

it("leaves the cards of other tools as they are: they are about their moment", () => {
  const html = card({ use: use("create_pr", {}), result });
  expect(html).toContain("1 failed");
  expect(html).not.toContain("as of this call");
});

it("a chat's row on Home names its PR and claims no state for it", () => {
  // The chat remembers "open" of 76 PRs where 13 are.
  const refs = [7, 8].map((number) => ({ number, repo: "o/r", url: "u", branch: "b", state: "open" as const }));
  expect(renderToStaticMarkup(<PrMark prs={[]} refs={refs} />)).toContain("PR #7 state not loaded yet, +1 more");
});
