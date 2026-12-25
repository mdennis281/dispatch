import { expect, it, vi } from "vitest";
import type { GitHubService } from "../github.js";
import { makePrApprovalBinding } from "./pr-bindings.js";

/**
 * A merge sends the PR to every window, and the panel files it by project. An
 * agent may merge in a repo that is not its own project's, whose PR 7 is not the
 * project's PR 7.
 */
it.each([
  ["the chat's own repo", undefined, "p1"],
  ["its own repo by name", "Acme/Widgets", "p1"],
  ["another repo", "acme/gadgets", undefined],
])("a merge in %s", async (_, repo, projectId) => {
  const merge = vi.fn(async () => null);
  const github = {
    isRepository: async () => true,
    isRepositoryRoot: async () => true,
    resolveRepo: async () => "acme/widgets",
    merge,
  } as unknown as GitHubService;
  const dirs = { candidates: async () => [{ path: "/repos/widgets", requireRoot: false }] };
  const policy = { requireChecks: true, requireReview: true, reviewers: [] };
  const binding = makePrApprovalBinding(github, dirs, "c1", "squash", policy, async () => true as never, undefined, "p1");

  await binding.merge(7, repo, "squash");
  expect(merge).toHaveBeenCalledWith(repo ?? "acme/widgets", 7, "squash", { chatId: "c1", projectId });
});
