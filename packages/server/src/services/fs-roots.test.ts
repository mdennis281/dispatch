import { expect, it, vi } from "vitest";
import type { Services } from "./container.js";
import { FsExplorerService } from "./fs-explorer.js";
import { fsRoots } from "./fs-roots.js";

it("answers the quick form without listing worktrees, which runs git per project", async () => {
  const listAll = vi.fn(async () => [{ path: "/w/one", branch: "one" }]);
  const services = {
    store: { listProjects: async () => [{ id: "p", name: "P", repoPath: "/code/p" }] },
    worktrees: { listAll },
    fsExplorer: new FsExplorerService(),
  } as unknown as Services;

  const quick = await fsRoots(services, { quick: true });
  expect(listAll).not.toHaveBeenCalled();
  expect(quick.home).toBeTruthy();
  expect(quick.roots.some((r) => r.kind === "project")).toBe(true);

  const full = await fsRoots(services);
  expect(full.roots.some((r) => r.kind === "worktree")).toBe(true);
});
