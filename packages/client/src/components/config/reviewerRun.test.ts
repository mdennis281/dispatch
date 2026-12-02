/**
 * What the Reviewer pane says an UNPINNED reviewer runs on.
 *
 * It has to match the server's chain (`runOn` → `launchAgentTask` →
 * `createChat`), or the pane is back to what it was: "Provider default ·
 * unpinned" on screen while the app's per-provider reviewer model ran.
 */
import { describe, expect, it } from "vitest";
import type { PostureSettings } from "@dispatch/shared";
import { resolveReviewerRun } from "./ReviewerSection.js";

const app = (p: PostureSettings["harness"]): PostureSettings => ({ harness: p });

describe("resolveReviewerRun", () => {
  it("names the app's reviewer model for the project's provider when nothing here pins one", () => {
    const run = resolveReviewerRun(
      undefined,
      { harness: "claude" },
      app({ defaults: { claude: { model: "sonnet", reviewer: { model: "opus" } } } }),
    );
    expect(run.provider).toBe("claude");
    expect(run.model).toMatchObject({ value: "opus", source: "app" });
    expect(run.model.from).toContain("reviewer default");
  });

  it("falls through to the chat model a new chat would get, project first", () => {
    const run = resolveReviewerRun(
      undefined,
      { harness: "claude", model: "haiku" },
      app({ defaults: { claude: { model: "sonnet" } } }),
    );
    expect(run.model).toMatchObject({ value: "haiku", source: "project" });
  });

  it("never carries the project's chat model onto a different reviewer provider", () => {
    const run = resolveReviewerRun(
      { harness: "codex" },
      { harness: "claude", model: "haiku" },
      app({ defaults: { codex: { model: "gpt-5" } } }),
    );
    expect(run.provider).toBe("codex");
    expect(run.model).toMatchObject({ value: "gpt-5", source: "app" });
    expect(run.model.from).toContain("chat default");
  });

  it("says when nothing pins a model at all", () => {
    const run = resolveReviewerRun(undefined, { harness: "claude" }, app({}));
    expect(run.model).toMatchObject({ value: undefined, source: "default" });
  });

  it("reads effort off the app's reviewer default for the provider the review runs on, else high", () => {
    const settings = app({ defaults: { claude: { reviewer: { effort: "max" } } } });
    expect(resolveReviewerRun(undefined, { harness: "claude" }, settings).effort).toMatchObject({
      value: "max",
      source: "app",
    });
    // Pinned to another provider, Claude's reviewer effort is not this review's.
    expect(resolveReviewerRun({ harness: "codex" }, { harness: "claude" }, settings).effort).toMatchObject(
      { value: "high", source: "default" },
    );
  });

  it("'Same as the project' follows the app's default provider when the project pins none", () => {
    const run = resolveReviewerRun(undefined, undefined, app({ defaultHarness: "codex" }));
    expect(run.projectProvider).toMatchObject({ value: "codex", source: "app" });
    expect(run.provider).toBe("codex");
  });
});
