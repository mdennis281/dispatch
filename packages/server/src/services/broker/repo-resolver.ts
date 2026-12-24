/**
 * Which directory, and which GitHub repo, a session acts on right now. Asked
 * per call, because both answers can change under a running chat.
 */
import type { Project } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import type { GitHubService } from "../github.js";
import type { LiveSession } from "./live-session.js";

/**
 * One directory a session may act in, and how strictly it may be judged.
 *
 * The strictness is per-candidate because the two things that can be wrong with
 * a directory look IDENTICAL to git, and only provenance tells them apart.
 * `git rev-parse` walks UP the parent chain, so both of these answer with the
 * outer repo's `.git` and exit 0:
 *
 *   · a REAPED WORKTREE at `<repo>/.worktrees/feat-x` — dead, and every question
 *     about it is answered by the trunk instead of by the chat's branch;
 *   · a MONOREPO SUBDIRECTORY at `<repo>/apps/service` — perfectly alive, and a
 *     supported shape for `project.repoPath`. `ensureRepo` in routes/projects.ts
 *     returns early on `enclosingRepoRoot` precisely so that `apps/service`
 *     "has no `.git` of its own but is thoroughly tracked" is never `git init`-ed
 *     into a nested repo.
 *
 * So `requireRoot` cannot be inferred from the path — it is declared by whoever
 * supplies it, who knows which kind it is. A worktree is a checkout root by
 * construction; a project checkout is not necessarily one.
 */
export interface DirCandidate {
  path: string;
  /**
   * Demand a checkout ROOT rather than merely somewhere inside one.
   *
   * True for `session.worktreeCwd` and `Chat.worktrees[]`. False for
   * `project.repoPath` — requiring a root there would make `dirFor()` answer
   * `undefined` for every monorepo-subdirectory project, which takes down not
   * just `create_pr` but `watch_pr` and `approve_pr` with it. That is a strictly
   * worse failure than the one this file exists to fix, and it would hit
   * projects that never had a worktree at all.
   */
  requireRoot: boolean;
}

/**
 * The directories a session may act in, best first.
 *
 * A FUNCTION rather than an array because the answer changes during the chat.
 * The bound directory — `session.worktreeCwd ?? project.repoPath`, fixed when
 * the session is built — is authoritative for exactly as long as it is still a
 * checkout, and it can stop being one WHILE THE CHAT IS STILL RUNNING: the
 * worktree reaper removes a chat's landed trees when its turn ends, and on
 * Windows that removal unlinks the tree's `.git` and then fails on
 * `node_modules`, leaving a full directory with no git identity. The session
 * goes on pointing at it forever. The tree that then rescues the chat is
 * typically one it cut afterwards, long after these options were built.
 */
export interface SessionDirs {
  candidates: () => Promise<DirCandidate[]>;
}

/**
 * Resolve the directory this session should actually run git in — the first
 * candidate that is still a checkout.
 *
 * `undefined` means nothing survives, which is a real answer and not an error:
 * every caller already degrades on it.
 *
 * NOT memoised, deliberately. The value it computes is precisely the one that
 * changes underneath a live session, and a resolver that answered from a cache
 * would reproduce the bug it exists to fix one layer up. The cost is one
 * `git rev-parse` on a code path that is about to spend a `gh` call anyway.
 *
 * EVERY candidate is checked, including the ones the chat record supplies: the
 * reaped path is usually STILL in `Chat.worktrees`, because
 * `WorktreeService.remove` throws on the failed `git worktree remove` before it
 * ever reaches `detachFromChat`. Taking `worktrees[0]` on faith would just pick
 * the husk a second time.
 */
export function makeDirResolver(
  github: Pick<GitHubService, "isRepository" | "isRepositoryRoot">,
  dirs: SessionDirs,
): () => Promise<string | undefined> {
  const alive = (c: DirCandidate): Promise<boolean> =>
    (c.requireRoot ? github.isRepositoryRoot(c.path) : github.isRepository(c.path)).catch(
      () => false,
    );
  return async (): Promise<string | undefined> => {
    const candidates = await dirs.candidates().catch(() => []);
    const seen = new Set<string>();
    for (const c of candidates) {
      // Dedupe: the bound cwd is usually also in the chat's worktree list, and
      // a `git rev-parse` per duplicate is pure waste. First occurrence wins,
      // which is also the strictest one — the list is ordered most-specific
      // first.
      if (!c?.path || seen.has(c.path)) continue;
      seen.add(c.path);
      if (await alive(c)) return c.path;
    }
    return undefined;
  };
}

/**
 * Resolve this session's `owner/name` once — but only once it has actually
 * resolved.
 *
 * Every manager-MCP GitHub binding needs the repo and none of them should shell
 * out for it per call, so the promise is memoised. The trap is that
 * `resolveRepo` runs `gh repo view`, which fails for reasons that say nothing
 * about this checkout: a GitHub outage, a dropped network, an expired token.
 * Caching those was caching one bad minute for the life of the session.
 *
 * That is not hypothetical. On 2026-08-17 GitHub's GraphQL API returned 503
 * while a chat was open; the `create_pr` binding memoised the `null` and then
 * refused every PR for hours after GitHub had recovered, with "could not resolve
 * this chat's repo or branch" — pointing the agent at its worktree, which was
 * fine throughout. It is the worst shape a cache can have: wrong, and unable to
 * find out, because it never asks again.
 *
 * So the promise is shared while it is IN FLIGHT — concurrent callers must not
 * each spawn a `gh` — and dropped the moment it settles as a failure, making the
 * next call a retry. One helper rather than three copies because it was three
 * copies, and the two that weren't fixed first would have gone on poisoning
 * `watch_pr` and `approve_pr` in exactly the same way.
 *
 * It resolves from {@link makeDirResolver}, not from the bound cwd directly, for
 * the same reason: `gh repo view` needs a checkout to answer, so a bound cwd
 * that has been reaped out from under the session fails EVERY attempt — the
 * retry above spins forever on a directory that will never come back. That is
 * how one merge took `create_pr`, `watch_pr` and `approve_pr` down together for
 * the rest of a chat, all three reporting a repo they could not name.
 */
export function makeRepoResolver(
  github: Pick<GitHubService, "resolveRepo" | "isRepository" | "isRepositoryRoot">,
  dirs: SessionDirs,
): (override?: string) => Promise<string | null> {
  const dirFor = makeDirResolver(github, dirs);
  let repoP: Promise<string | null> | undefined;
  return async (override?: string): Promise<string | null> => {
    if (override) return override;
    const inflight = (repoP ??= (async () => {
      const dir = await dirFor();
      if (!dir) return null; // no live directory → can't auto-resolve the repo
      return await github.resolveRepo(dir).catch(() => null);
    })());
    const repo = await inflight;
    // Compare against the promise we awaited, not `repoP` as it stands now: a
    // concurrent caller may already have installed a fresh attempt, and clearing
    // that one would throw away a resolve that is about to succeed.
    if (repo === null && repoP === inflight) repoP = undefined;
    return repo;
  };
}

/**
 * What the GitHub tools resolve git against. `cwd` is the session's real
 * working directory and stays exactly as it is — this only decides where
 * `gh`/`git` are RUN when that directory has stopped being a checkout.
 * Re-read per call, never snapshotted: the tree that rescues a chat whose
 * bound worktree was reaped is usually one it cuts after this point.
 *
 * This is the one place that knows which candidates are worktrees (roots by
 * construction, so a husk among them is detectable) and which is the project
 * checkout (which may legitimately be a monorepo subdirectory) — hence
 * `requireRoot` per entry rather than one rule for the list.
 */
export function sessionDirs(
  store: Pick<Store, "chatOrNull">,
  session: LiveSession,
  project: Project | null,
): SessionDirs {
  return {
    candidates: async () => {
      const chat = await store.chatOrNull(session.chatId);
      const repoPath = project?.repoPath;
      return [
        // The bound worktree first. Only when it IS a worktree: with no
        // `session.worktreeCwd`, `cwd` is the project checkout, which the last
        // entry covers under the rule that actually applies to it.
        ...(session.worktreeCwd
          ? [{ path: session.worktreeCwd, requireRoot: true }]
          : []),
        // Then the chat's own trees — they carry the branch the work is on.
        ...(chat?.worktrees ?? []).map((path) => ({ path, requireRoot: true })),
        // The project checkout last: it always resolves, but it sits on the
        // trunk, so preferring it would answer `on-trunk` for a chat whose
        // commits are one directory over.
        ...(repoPath ? [{ path: repoPath, requireRoot: false }] : []),
      ];
    },
  };
}
