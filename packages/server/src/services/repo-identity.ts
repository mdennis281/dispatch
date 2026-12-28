/**
 * Which repository a directory belongs to, for git and for GitHub. Taken out of
 * `GitHubService`, which hands its four questions on to here.
 *
 * Asked before nearly every other call, so an answer is kept for as long as the
 * files it came from say it stands (checkout-files.ts).
 */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { checkoutAt, remotesOf } from "./checkout-files.js";
import { NoGithubRemoteError, repoViewFailure } from "./gh-fault.js";
import type { ExecaLike } from "./github.js";

/**
 * How long a directory's owner/repo is trusted when there is no telling whether its
 * remotes have changed. Matches CiService's `REPO_TTL_MS`: a checkout's remote
 * changing under a running server is rare, and GitHub redirects a renamed repo's
 * API calls anyway.
 */
const REPO_CACHE_TTL_MS = 5 * 60_000;
/**
 * And when there is: the remotes are compared on every call, so all that is left
 * to go stale is a rename on GitHub's side, or the user's own git config.
 */
const REPO_KNOWN_TTL_MS = 6 * 60 * 60_000;

export interface RepoIdentityDeps {
  exec: ExecaLike;
  /** Run `gh` and return what it printed; throws when it fails. */
  gh: (args: string[], opts: { cwd: string }) => Promise<string>;
  /** Throws unless this has the shape of an owner/repo. */
  assertRepo: (repo: string) => string;
}

export class RepoIdentity {
  /** Repository (or cwd) → its owner/repo lookup, settled or in flight. See {@link resolveRepo}. */
  private readonly repoBy = new Map<string, { at: number; remotes?: string; repo: Promise<string> }>();
  /** Directory → the git directory it had when git last vouched for it, and its answer. */
  private readonly vouched = new Map<string, { gitDir: string; commonDir?: string; root?: boolean }>();

  constructor(private readonly deps: RepoIdentityDeps) {}

  /**
   * Discover owner/repo from a working directory via `gh repo view`, remembered
   * per REPOSITORY until its remotes change.
   *
   * WHY. Every `/api/github/*` request resolves its repo first, and the PRs
   * panel polls every 8 s per open tab — so each poll paid a `gh` spawn plus a
   * GitHub round-trip to re-learn a fact that does not change. On 2026-11-04
   * `gh repo view` was the second most common gh call caught running under the
   * stable server while its loop stalled on spawns (14 in a two-minute sample,
   * behind only `watch_pr`'s GraphQL polls). Concurrent callers share one
   * in-flight lookup.
   *
   * It was then kept per directory for five minutes, and a failure not at all. On
   * 2026-12-24 that was still 3,662 runs in 23 hours: every worktree asked for
   * itself, and 6 of the 22 projects have no remote, so they failed on every sweep.
   */
  async resolveRepo(cwd: string): Promise<string> {
    const checkout = await checkoutAt(cwd);
    const remotes = checkout && (await remotesOf(checkout.commonDir));
    const key = remotes ? checkout.commonDir : cwd;
    const now = Date.now();
    const hit = this.repoBy.get(key);
    if (hit && hit.remotes === remotes?.text && now - hit.at < (remotes ? REPO_KNOWN_TTL_MS : REPO_CACHE_TTL_MS)) {
      return hit.repo;
    }
    const repo = this.deps.gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd }).then(
      (out) => this.deps.assertRepo(out.trim()),
      repoViewFailure,
    );
    this.repoBy.set(key, { at: now, remotes: remotes?.text, repo });
    repo.catch((err: unknown) => {
      // Without a remote there is no other answer until one is added. Any other
      // failure may be GitHub having a bad minute, and is asked about again: also
      // here, where a `gh` that was signed out would be quoted for hours after.
      if (err instanceof NoGithubRemoteError && remotes && !remotes.any) return;
      if (this.repoBy.get(key)?.repo === repo) this.repoBy.delete(key);
    });
    return repo;
  }

  /**
   * The repository a directory belongs to, as its absolute `--git-common-dir`;
   * `null` for anything that isn't a checkout.
   *
   * The identity primitive behind {@link sameRepository} and
   * {@link isRepository} — one `git rev-parse`, one place that knows how to read
   * it. Never throws: an unreadable, missing or non-git directory is `null`.
   */
  async gitCommonDir(dir: string): Promise<string | null> {
    const now = await checkoutAt(dir);
    const known = this.vouched.get(dir);
    if (now && known?.commonDir && known.gitDir === now.gitDir) return known.commonDir;
    const found = await this.askCommonDir(dir);
    if (now && found) this.vouch(dir, now.gitDir, { commonDir: found });
    return found;
  }

  /** Remember git's yes for as long as `dir` is a checkout of the same git directory. A no is never kept. */
  private vouch(dir: string, gitDir: string, answer: { commonDir?: string; root?: boolean }): void {
    const known = this.vouched.get(dir);
    this.vouched.set(dir, { ...(known?.gitDir === gitDir ? known : {}), gitDir, ...answer });
  }

  private async askCommonDir(dir: string): Promise<string | null> {
    const r = await this.deps.exec(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: dir, reject: false },
    ).catch(() => null);
    if (!r || r.exitCode !== 0) return null;
    const out = r.stdout.trim();
    if (!out) return null;
    // Resolve symlinks: on macOS a temp dir reached two ways is the same repo
    // but two different strings, and this comparison decides whether a PR opens.
    return await realpath(out).catch(() => resolve(out));
  }

  /**
   * Does this directory still have a git identity?
   *
   * Exists because "the directory is there" and "the directory is a checkout"
   * came apart on Windows: `git worktree remove` unlinks the worktree's `.git`
   * FIRST and then chokes on `node_modules`, leaving a full directory that no
   * git command will answer for (see the worktree reaper's notes). Anything
   * holding such a path — a session's bound cwd, a chat's `worktrees[]` — is
   * holding a dead pointer, and needs to be able to find that out.
   *
   * DELIBERATELY loose about WHERE in a checkout `dir` is: an agent that hands
   * `create_pr` a subdirectory of its worktree has named a directory git will
   * answer for, and every command run there works. Use
   * {@link isRepositoryRoot} where the difference matters.
   */
  async isRepository(dir: string): Promise<boolean> {
    return (await this.gitCommonDir(dir)) !== null;
  }

  /**
   * Is this directory the ROOT of a checkout — the repo itself, or a worktree —
   * rather than merely somewhere inside one?
   *
   * The distinction is load-bearing and cost a review round to spot.
   * `git rev-parse` WALKS UP the parent chain, so a directory with no `.git` of
   * its own still answers, with its parent's, and exits 0. That makes
   * {@link isRepository} say `true` for a reaped worktree that happens to sit
   * INSIDE the repository — which is not an exotic layout: `.worktrees/` is the
   * default `worktreeRoot` for a new project, and the Claude Code harness cuts
   * its own trees into `<repo>/.claude/worktrees/`. A husk there would be judged
   * alive, and git would then answer every question about it with the MAIN
   * checkout's state — reporting `on-trunk` for a chat whose commits are one
   * directory over, which is the exact class of lie this whole area exists to
   * stop telling.
   *
   * `--show-toplevel` is the fix because it names the enclosing worktree's root
   * from anywhere inside it, so comparing it to `dir` distinguishes "this IS a
   * checkout" from "this is under one".
   */
  async isRepositoryRoot(dir: string): Promise<boolean> {
    const now = await checkoutAt(dir);
    const known = this.vouched.get(dir);
    if (now && known?.root && known.gitDir === now.gitDir) return true;
    const root = await this.askIfRoot(dir);
    if (now && root) this.vouch(dir, now.gitDir, { root });
    return root;
  }

  private async askIfRoot(dir: string): Promise<boolean> {
    const r = await this.deps.exec("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      reject: false,
    }).catch(() => null);
    if (!r || r.exitCode !== 0) return false;
    const out = r.stdout.trim();
    if (!out) return false;
    // `resolve` before comparing: git answers with forward slashes even on
    // Windows (`C:/Users/...`), and `realpath` returns backslashes. Comparing
    // the raw strings would reject every candidate on the platform this bug
    // lives on.
    const canonical = async (p: string): Promise<string> =>
      await realpath(resolve(p)).catch(() => resolve(p));
    const [top, self] = await Promise.all([canonical(out), canonical(dir)]);
    return top === self;
  }

  /**
   * Are two directories checkouts of the SAME repository (any worktree of it)?
   *
   * `--git-common-dir` rather than a path-prefix test, deliberately: every linked
   * worktree shares one common dir wherever it physically sits, so this both
   * ACCEPTS a worktree parked outside the repo and REJECTS an unrelated repo
   * nested inside it. A prefix test gets each of those backwards.
   *
   * Never throws — an unreadable or non-git directory is simply "no".
   */
  async sameRepository(a: string, b: string): Promise<boolean> {
    const [x, y] = await Promise.all([this.gitCommonDir(a), this.gitCommonDir(b)]);
    return !!x && !!y && x === y;
  }
}
