/**
 * The agent-context pane shows what the project actually GETS, and starts from
 * what is already in `project.yaml`.
 *
 * `saveProjectAgentContext` replaces the block WHOLE, so the pane renders
 * `draft ?? saved` and every edit spreads it: a pane that showed blank where
 * the file says 3000 is the state whose Save would delete the 3000. And an
 * override nobody pinned shows the inherited number in the box with a line
 * saying where it is from — the blank box with a grey placeholder it replaced
 * made "what does this repo get?" a guess.
 *
 * Static markup rather than a DOM test: the client's vitest runs in a `node`
 * environment (see `vitest.config.ts`), same as `reviewerRoster.test.tsx`. That
 * also means the `useEffect`s never fire, so this renders without a network.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProjectAgentContext } from "@dispatch/shared";
import { AgentContextPane } from "./AgentContextPane.js";

const render = (value: ProjectAgentContext | null): string =>
  renderToStaticMarkup(
    <AgentContextPane projectId="p1" hasConfigDir value={value} onChange={() => {}} />,
  );

describe("the agent-context pane", () => {
  it("shows every override the saved block pins, and says it is pinned here", () => {
    const html = render({
      houseRulesLimit: 3000,
      memory: { surfaceLimit: 10, fullLimit: 4, charBudget: 9000 },
    });
    expect(html).toContain('value="3000"');
    expect(html).toContain('value="10"');
    expect(html).toContain('value="4"');
    expect(html).toContain('value="9000"');
    expect(html).toContain("Set for this project.");
  });

  it("shows the inherited value in the box, with where it comes from", () => {
    // No app layer in this render, so every field bottoms out at the shipped
    // default — and says so, rather than leaving a blank box.
    const html = render(null);
    expect(html).toContain('value="1000"');
    expect(html).toContain('value="6"');
    expect(html).toContain("Inheriting");
    expect(html).toContain("the built-in default");
    expect(html).not.toContain("Set for this project.");
  });

  it("inherits 'in full' clamped to this project's own surface pin, and says when it is", () => {
    // `resolveAgentContext` clamps fullLimit to surfaceLimit. Resolved with no
    // project layer, the inherited 2 ignored a project surface pin of 1.
    const html = render({ memory: { surfaceLimit: 1 } });
    expect(html).toMatch(/<input[^>]*aria-label="Of those, in full"[^>]*value="1"/);
    expect(html).toContain("Capped at 1 by Memories per turn");
    expect(render(null)).not.toContain("Capped at");
  });

  it("shows the authored mode rather than the resolved one", () => {
    // `GET /api/house-rules` reports the RESOLVED mode — "append" whether the
    // project chose it or chose nothing — so seeding from it would pin a
    // default. The manifest block is the only honest source.
    expect(render({ houseRulesMode: "replace" })).toContain("Instead of");
    expect(render(null)).toContain("Alongside");
    expect(render(null)).not.toContain("Instead of");
  });
});
