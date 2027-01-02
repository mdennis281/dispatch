/** Against real repositories: what this service gets wrong is git's ranges, not arithmetic. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PrRecord, Project } from "@dispatch/shared";
import { removeTemp } from "../temp.testkit.js";
import * as exec from "./exec-binary.js";
import { ProjectPulseService } from "./project-pulse.js";

const DAY = 86_400_000;
const NOW = Date.now();

let repo: string;
let prs: Partial<PrRecord>[];
let service: ProjectPulseService;

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1", name: "P", repoPath: repo, worktreeRoot: join(repo, ".wt"), subApps: [], createdAt: 1, defaultBranch: "main", ...over,
});
const git = (args: string[], daysAgo = 0) => {
  const date = new Date(NOW - daysAgo * DAY - 1000).toISOString();
  return execa("git", args, { cwd: repo, env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
};
async function commit(subject: string, files: Record<string, string>, daysAgo = 0) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), body);
  }
  await git(["add", "-A"], daysAgo);
  await git(["commit", "-m", subject], daysAgo);
}
const subjects = async (p = project()) => (await service.read(p)).commits.map((c) => c.subject);

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "cm-pulse-"));
  prs = [];
  service = new ProjectPulseService({ prs: { list: async () => prs as PrRecord[] }, now: () => NOW });
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "t@example.com"]);
  await git(["config", "user.name", "T"]);
  await git(["config", "core.autocrlf", "false"]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeTemp(repo);
});

describe("ProjectPulseService", () => {
  it("has the month's commits, newest first, without what a tool wrote", async () => {
    await commit("old", { "a.ts": "1\n" }, 40);
    await commit("feat: two\tparts", { "src/a.ts": "1\n2\n", "pnpm-lock.yaml": "x\n".repeat(500) }, 10);
    await commit("fix: one", { "src/a.ts": "1\n" }, 2);
    const pulse = await service.read(project());
    expect(pulse.ref).toBe("main");
    expect(pulse.commits).toMatchObject([
      { subject: "fix: one", additions: 0, deletions: 1, files: 1, author: "T" },
      { subject: "feat: two\tparts", additions: 2, deletions: 0, files: 1 },
    ]);
    expect(pulse.areas["30d"]).toMatchObject([{ path: "src", additions: 2, deletions: 1, commits: 2 }]);
    expect(pulse.areas["7d"]).toMatchObject([{ path: "src", additions: 0, deletions: 1, commits: 1 }]);
    expect(pulse.areas["24h"]).toEqual([]);
  });

  it("reads only what is new the second time, and no history at all when nothing is", async () => {
    await commit("one", { "a.ts": "1\n" }, 3);
    await service.read(project());
    const run = vi.spyOn(exec, "execBinary");
    const logs = () => run.mock.calls.flatMap(([, args]) => (args?.includes("log") ? [args.find((a) => /^[0-9a-f]{40}/.test(a))] : []));
    expect(await subjects()).toEqual(["one"]);
    expect(logs()).toEqual([]);
    await commit("two", { "a.ts": "2\n" }, 1);
    expect(await subjects()).toEqual(["two", "one"]);
    expect(logs()).toEqual([expect.stringMatching(/^[0-9a-f]{40}\.\.[0-9a-f]{40}$/)]);
  });

  it("forgets commits a reset took off the trunk", async () => {
    await commit("one", { "a.ts": "1\n" }, 3);
    await commit("gone", { "a.ts": "2\n" }, 2);
    expect(await subjects()).toEqual(["gone", "one"]);
    await git(["reset", "--hard", "HEAD~1"]);
    expect(await subjects()).toEqual(["one"]);
    await commit("instead", { "a.ts": "3\n" }, 1);
    expect(await subjects()).toEqual(["instead", "one"]);
  });

  it("reads the trunk, not the branch that is checked out, and origin's where that is newer", async () => {
    await commit("one", { "a.ts": "1\n" }, 3);
    await git(["checkout", "-b", "feature"]);
    await commit("elsewhere", { "a.ts": "2\n" }, 1);
    expect(await subjects()).toEqual(["one"]);
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(await subjects()).toEqual(["elsewhere", "one"]);
  });

  it("keeps to origin's trunk where the local one has a newer commit but not all of origin's", async () => {
    await commit("base", { "a.ts": "1\n" }, 5);
    await git(["checkout", "-b", "theirs"]);
    await commit("merged on origin", { "b.ts": "1\n" }, 3);
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await git(["checkout", "main"]);
    await commit("mine, not pushed", { "c.ts": "1\n" }, 1);
    expect(await subjects()).toEqual(["merged on origin", "base"]);
    await git(["rebase", "theirs"]);
    expect(await subjects()).toEqual(["mine, not pushed", "merged on origin", "base"]);
  });

  it("does not count twice what a merge brought in from origin", async () => {
    await commit("base", { "a.ts": "1\n" }, 5);
    await git(["checkout", "-b", "theirs"]);
    await commit("theirs", { "b.ts": "1\n2\n" }, 3);
    await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(await subjects()).toEqual(["theirs", "base"]);
    await git(["checkout", "main"]);
    await commit("mine, not pushed", { "c.ts": "1\n" }, 4);
    await git(["merge", "--no-ff", "theirs", "-m", "pull"], 1);
    const { commits } = await service.read(project());
    expect(commits.map((c) => c.subject)).toEqual(["pull", "mine, not pushed", "base"]);
    expect(commits.reduce((n, c) => n + c.additions, 0)).toBe(4);
  });

  it("counts a merge as what it landed", async () => {
    await commit("one", { "a.ts": "1\n" }, 5);
    await git(["checkout", "-b", "feature"]);
    await commit("part a", { "b.ts": "1\n2\n" }, 4);
    await commit("part b", { "c.ts": "1\n" }, 3);
    await git(["checkout", "main"]);
    await git(["merge", "--no-ff", "feature", "-m", "merge it"], 2);
    expect((await service.read(project())).commits).toMatchObject([
      { subject: "merge it", additions: 3, files: 2 },
      { subject: "one" },
    ]);
  });

  it("is only the project's own directory in a monorepo", async () => {
    await commit("mine", { "apps/web/src/a.ts": "1\n" }, 3);
    await commit("not mine", { "apps/api/a.ts": "1\n" }, 2);
    const pulse = await service.read(project({ repoPath: join(repo, "apps/web") }));
    expect(pulse.commits.map((c) => c.subject)).toEqual(["mine"]);
    expect(pulse.areas["30d"].map((a) => a.path)).toEqual(["src"]);
  });

  it("answers for a repo with no commit, and for a trunk by another name", async () => {
    expect(await service.read(project())).toMatchObject({ ref: null, commits: [] });
    await commit("one", { "a.ts": "1\n" }, 1);
    expect(await service.read(project({ defaultBranch: "trunk" }))).toMatchObject({ ref: "main", commits: [{ subject: "one" }] });
  });

  it("says what git said where there is no repository", async () => {
    await expect(service.read(project({ repoPath: join(repo, ".git", "nowhere") }))).rejects.toThrow();
  });

  it("has the pull requests that merged in the month, in that order, and then the open ones", async () => {
    const at = (days: number) => new Date(NOW - days * DAY).toISOString();
    const pr = (number: number, state: PrRecord["state"], createdAt?: string, mergedAt?: string) =>
      ({ key: `o/r#${number}`, number, title: `T${number}`, url: "u", state, createdAt, mergedAt });
    prs = [pr(1, "merged", at(50), at(40)), pr(2, "merged", at(9), at(1)), pr(3, "open", at(2)), pr(4, "merged", at(5), at(4)), pr(5, "merged", undefined, at(1)), pr(6, "closed", at(3)), pr(7, "open", at(60))];
    expect((await service.read(project())).prs.map((p) => p.number)).toEqual([4, 2, 7, 3]);
  });

  it("leaves out what merged into another branch than the trunk, but not what is open on one", async () => {
    await commit("one", { "a.ts": "1\n" }, 3);
    const at = new Date(NOW - DAY).toISOString();
    const pr = (number: number, baseBranch: string, mergedAt?: string) =>
      ({ key: `o/r#${number}`, number, title: "T", url: "u", state: mergedAt ? "merged" as const : "open" as const, createdAt: at, mergedAt, baseBranch });
    prs = [pr(1, "main", at), pr(2, "feat/a", at), pr(3, "", at), pr(4, "feat/a")];
    expect((await service.read(project())).prs.map((p) => p.number)).toEqual([1, 3, 4]);
  });

  it("shares one walk between two that ask at once", async () => {
    await commit("one", { "a.ts": "1\n" }, 1);
    const [a, b] = await Promise.all([service.read(project()), service.read(project())]);
    expect(a).toBe(b);
  });
});
