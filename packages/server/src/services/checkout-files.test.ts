/**
 * The marks against a real repository: each must move with everything that changes
 * git's answer, and hold still through what does not. And the three callers that
 * rely on them, counted in processes.
 */
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "@dispatch/shared";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../bus.js";
import { removeTemp } from "../temp.testkit.js";
import { checkoutAt, remotesOf, worktreesMark } from "./checkout-files.js";
import { GitHubService } from "./github.js";
import { WorktreeService, realExec } from "./worktree.js";

let root: string;
let repo: string;
let common: string;

const git = async (cwd: string, ...args: string[]): Promise<string> => (await execa("git", args, { cwd })).stdout;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "checkout-files-"));
  repo = join(root, "repo");
  common = join(repo, ".git");
  await mkdir(repo);
  await git(repo, "-c", "init.defaultBranch=main", "init");
  for (const [k, v] of [["user.email", "t@example.invalid"], ["user.name", "t"], ["commit.gpgsign", "false"]]) await git(repo, "config", k!, v!);
  await writeFile(join(repo, "a.txt"), "a\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", "init");
});
afterEach(() => removeTemp(root));

describe("checkoutAt", () => {
  it("finds the shared directory from the main checkout and from a worktree, and nowhere else", async () => {
    const wt = join(root, "wt");
    await git(repo, "worktree", "add", "-b", "one", wt);
    expect(await checkoutAt(repo)).toEqual({ gitDir: common, commonDir: common });
    expect((await checkoutAt(wt))?.commonDir).toBe(common);
    await mkdir(join(repo, "inside"));
    expect(await checkoutAt(join(repo, "inside"))).toBeNull();
    expect(await checkoutAt(join(root, "nowhere"))).toBeNull();
    // What a half-removed worktree leaves behind: the folder, pointing at nothing.
    await removeTemp(join(common, "worktrees", "wt"));
    expect(await checkoutAt(wt)).toBeNull();
  });
});

describe("worktreesMark", () => {
  it("moves with every change to the list, and not with a commit", async () => {
    const wt = join(root, "wt");
    const seen = [await worktreesMark(common)];
    const step = async (...args: string[]): Promise<void> => {
      await git(repo, ...args);
      const next = await worktreesMark(common);
      expect(next, args.join(" ")).not.toBe(seen.at(-1));
      seen.push(next);
    };
    await step("worktree", "add", "-b", "one", wt);
    await step("-C", wt, "switch", "-c", "two");
    await step("worktree", "lock", wt);
    await step("worktree", "unlock", wt);
    await step("switch", "-c", "elsewhere");
    await writeFile(join(wt, "b.txt"), "b\n");
    await git(wt, "add", "-A");
    await git(wt, "commit", "-m", "more");
    await git(wt, "status");
    expect(await worktreesMark(common)).toBe(seen.at(-1));
    await step("worktree", "move", wt, join(root, "moved"));
    await step("worktree", "remove", "--force", join(root, "moved"));
  });

  it("cannot tell for a repository that keeps its branches in a table", async () => {
    await mkdir(join(common, "reftable"));
    expect(await worktreesMark(common)).toBeNull();
  });
});

describe("remotesOf", () => {
  it("moves with the remotes, and not with a branch that starts tracking one", async () => {
    expect((await remotesOf(common))!.any).toBe(false);
    await git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    const before = (await remotesOf(common))!;
    expect(before.any).toBe(true);
    await git(repo, "config", "branch.main.remote", "origin");
    await git(repo, "config", "branch.main.merge", "refs/heads/main");
    expect(await remotesOf(common)).toEqual(before);
    await git(repo, "remote", "set-url", "origin", "https://github.com/o/other.git");
    expect((await remotesOf(common))!.text).not.toBe(before.text);
  });

  it("cannot tell when the config takes in another file", async () => {
    await appendFile(join(common, "config"), "[include]\n\tpath = ../more\n");
    expect(await remotesOf(common)).toBeNull();
  });
});

/* ------------------------------------------------------- who relies on them */

const project = (): Project =>
  ({ id: "p1", name: "p", repoPath: repo, worktreeRoot: join(root, "wts"), subApps: [], createdAt: 1 }) as unknown as Project;

describe("the worktree list, asked for again and again", () => {
  it("starts git once, until a tree is added", async () => {
    const ran: string[] = [];
    const service = new WorktreeService({
      exec: (file, args, opts) => {
        ran.push(args.slice(0, 2).join(" "));
        return realExec(file, args, opts);
      },
    });
    const paths = async (): Promise<string[]> => (await service.list(project(), { reuse: true })).map((w) => w.branch);
    expect(await paths()).toEqual(["main"]);
    ran.length = 0;
    for (let i = 0; i < 5; i++) expect(await paths()).toEqual(["main"]);
    expect(ran).toEqual([]);
    await git(repo, "worktree", "add", "-b", "one", join(root, "wt"));
    expect(await paths()).toEqual(["main", "one"]);
    expect(ran).toEqual(["worktree list"]);
    // Everyone else still gets git's own word, with the sha a commit has moved.
    ran.length = 0;
    await service.list(project());
    expect(ran).toContain("worktree list");
  });
});

describe("which GitHub repository a checkout belongs to", () => {
  /** A `gh` that answers from the config, as the real one does, and counts. */
  function service(signedOut = () => false): { gh: GitHubService; asked: string[] } {
    const asked: string[] = [];
    const gh = new GitHubService({
      bus: new EventBus(),
      exec: async (file, args = [], options) => {
        if (file === "git") {
          asked.push(`git ${args[0]}`);
          const r = await execa("git", args, { cwd: options?.cwd, reject: false });
          return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
        }
        asked.push(`gh ${args.slice(0, 2).join(" ")}`);
        if (signedOut()) return { stdout: "", stderr: "please run:  gh auth login", exitCode: 4 };
        const url = await execa("git", ["remote", "get-url", "origin"], { cwd: options?.cwd, reject: false });
        const name = /github\.com\/(.+?)\.git/.exec(url.stdout)?.[1];
        return name ? { stdout: name, stderr: "", exitCode: 0 } : { stdout: "", stderr: "no git remotes found", exitCode: 1 };
      },
    });
    return { gh, asked };
  }

  it("is asked once for all its worktrees, and again when a remote changes", async () => {
    await git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    const wt = join(root, "wt");
    await git(repo, "worktree", "add", "-b", "one", wt);
    const { gh, asked } = service();
    expect(await Promise.all([gh.resolveRepo(repo), gh.resolveRepo(wt), gh.resolveRepo(repo)])).toEqual(["o/r", "o/r", "o/r"]);
    expect(asked).toEqual(["gh repo view"]);
    await git(repo, "remote", "set-url", "origin", "https://github.com/o/renamed.git");
    expect(await gh.resolveRepo(wt)).toBe("o/renamed");
  });

  it("remembers that a repository has no remote, until it has one", async () => {
    const { gh, asked } = service();
    for (let i = 0; i < 3; i++) await expect(gh.resolveRepo(repo)).rejects.toThrow("This project has no GitHub remote");
    expect(asked).toEqual(["gh repo view"]);
    await git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    expect(await gh.resolveRepo(repo)).toBe("o/r");
  });

  // Kept, "please run gh auth login" would be the answer for hours after somebody had.
  it("does not remember that gh was signed out, though there is no remote either", async () => {
    let signedOut = true;
    const { gh, asked } = service(() => signedOut);
    await expect(gh.resolveRepo(repo)).rejects.toThrow("gh auth login");
    signedOut = false;
    await expect(gh.resolveRepo(repo)).rejects.toThrow("This project has no GitHub remote");
    expect(asked).toEqual(["gh repo view", "gh repo view"]);
  });

  it("does not remember a failure that says nothing about the checkout", async () => {
    await git(repo, "remote", "add", "origin", "https://example.invalid/o/r.git");
    const { gh, asked } = service();
    for (let i = 0; i < 2; i++) await expect(gh.resolveRepo(repo)).rejects.toThrow();
    expect(asked).toEqual(["gh repo view", "gh repo view"]);
  });

  it("knows a checkout it has asked git about, until the checkout is gone", async () => {
    const wt = join(root, "wt");
    await git(repo, "worktree", "add", "-b", "one", wt);
    const { gh, asked } = service();
    for (let i = 0; i < 3; i++) {
      expect(await gh.isRepositoryRoot(wt)).toBe(true);
      expect(await gh.isRepository(wt)).toBe(true);
    }
    expect(asked).toEqual(["git rev-parse", "git rev-parse"]);
    await rm(join(wt, ".git"));
    expect(await gh.isRepositoryRoot(wt)).toBe(false);
    expect(await gh.isRepository(wt)).toBe(false);
  });
});
