/**
 * What the `review` workflow refuses: which shell commands bypass the PR, and the
 * sentence the agent reads instead. The rules only. Which folder a command runs
 * in, and what is checked out there, is for the caller to find out
 * (`createWorkflowGuard` on the server).
 */
import { moveTo, readShellCalls, type ShellCall, type ShellMoves } from "./shell-calls.js";
import type { WorkflowViolation } from "./workflow.js";

/** Context the classifier needs about where a command is about to run. */
export interface WorkflowCommandContext {
  /** The protected trunk (project `defaultBranch`, typically `main`). */
  defaultBranch: string;
  /** The branch checked out where the command runs, when known. */
  currentBranch?: string | null;
  /** True when the command runs inside a task worktree. */
  inWorktree?: boolean;
  /**
   * The folder `currentBranch` was read in, for the refusal to name. Null says
   * the command names a folder that could not be read, so the branch is the
   * chat's own and the agent should spell the folder out.
   */
  folder?: string | null;
  /**
   * True when this session may land its own PR (`autoMerge: "on-green"`). A raw
   * `gh pr merge` stays REFUSED either way — auto-merge goes through
   * `mcp__dispatch-github__approve_pr`, which runs the readiness checks, honours the
   * `hold` label, and tells the manager the trunk moved. This flag only changes
   * the sentence the agent reads, pointing it at the sanctioned path instead of
   * telling it to wait for a human who isn't coming.
   */
  autoMerge?: boolean;
  /**
   * True when this project's change reaches the trunk through a PR
   * (`ResolvedWorkflow.requirePr`) — i.e. opening one is a first-class step
   * of the workflow, so it goes through `mcp__dispatch-github__create_pr`. On the rungs
   * that don't open PRs at all there is nothing to redirect a `gh pr create` TO,
   * so it's left alone rather than refused with no alternative.
   */
  requirePr?: boolean;
}

/** A `git` call with its global flags read off. */
export interface GitCall {
  /** The subcommand: `commit`, `push`. */
  sub: string;
  args: string[];
  /** The folder it works in, `-C` included. */
  moves: ShellMoves;
}

/** Read `git [-C dir] [-c cfg] <sub> …`, or null when the call is not git. */
export function readGitCall(call: ShellCall): GitCall | null {
  if (call.exe !== "git") return null;
  const { args } = call;
  let { moves } = call;
  let i = 0;
  for (; args[i]?.startsWith("-"); i++) {
    const flag = args[i] ?? "";
    if (flag === "-C") moves = moveTo(moves, args[++i] ?? "");
    else if (flag === "-c") i++;
    else if (/^--(?:git-dir|work-tree)\b/.test(flag)) {
      // Points git at a repository the folder says nothing about.
      moves = null;
      if (!flag.includes("=")) i++;
    }
  }
  return { sub: args[i] ?? "", args: args.slice(i + 1), moves };
}

/** Where a `git checkout` or `git switch` goes. */
export interface BranchMove {
  /** The branch, or null for somewhere the text does not name. */
  to: string | null;
  /** `git checkout x`: a branch, or a file to restore. Only the repository can say which. */
  maybeFile?: boolean;
  /** `-b x`: makes the branch, which git will not do when it is there already. `-B` does. */
  makes?: boolean;
}

/** `-`, a variable, a commit, `HEAD~2`, `origin/x`: checked out, but not as a branch of that name. */
const NOT_A_BRANCH = /^-$|\$|^[0-9a-f]{7,40}$|^HEAD$|[~^]|@\{|^origin\//;

/**
 * Where a git call leaves the checkout, or null when it stays on its branch.
 *
 * Without it `git checkout main && git merge feat/x`, the usual way to merge by
 * hand, was judged by the branch checked out before the command began.
 */
export function branchMove({ sub, args }: GitCall, trunk: string): BranchMove | null {
  if (sub !== "checkout" && sub !== "switch") return null;
  const made = args.findIndex((a) => /^(?:-[a-zA-Z]*[bBcC]|--create|--force-create|--orphan)$/.test(a));
  if (made >= 0) return { to: args[made + 1] ?? null, makes: !/[BC]$|^--force/.test(args[made] ?? "") };
  // With or without a commit to go to: on its own it leaves the branch where it stands.
  if (args.includes("--detach") || args.includes("-d")) return { to: null };
  // `git checkout main -- file` and `git checkout main file` restore files.
  const [name, ...more] = args.filter((a) => !a.startsWith("-") || a === "-");
  if (name === undefined || more.length || args.includes("--")) return null;
  if (NOT_A_BRANCH.test(name)) return { to: null };
  return { to: name, maybeFile: sub === "checkout" && name !== trunk };
}

/** The last two parts of a remote URL or a `[HOST/]OWNER/REPO`, lowercased: GitHub ignores case. */
export function repoSlug(remote: string): string {
  return remote.replace(/\.git$/i, "").split(/[/:]/).filter(Boolean).slice(-2).join("/").toLowerCase();
}

/** The repository a `gh pr` call names itself, or null when it leaves that to the folder it runs in. */
export function ghRepoNamed(args: string[]): string | null {
  const at = args.findIndex((a) => /^(?:-R|--repo)/.test(a));
  const named =
    at >= 0
      ? (/^(?:-R|--repo)=?(.+)$/.exec(args[at] ?? "")?.[1] ?? args[at + 1])
      : // `gh pr merge` also takes the PR's address.
        args[1] === "merge"
        ? args.map((a) => /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d/.exec(a)?.[1]).find(Boolean)
        : undefined;
  return named ? repoSlug(named) : null;
}

/** `git push` flags that take the next word, which is then neither remote nor branch. */
const PUSH_FLAG_WITH_VALUE = /^(?:-o|--push-option|--receive-pack|--exec|--repo)$/;

/** The branches a `git push` names as destinations. Empty for a bare push. */
function pushTargets(args: string[], current: string | null | undefined): string[] {
  const positional = args.filter((a, i) => !a.startsWith("-") && !PUSH_FLAG_WITH_VALUE.test(args[i - 1] ?? ""));
  // `git push origin main`, `git push origin HEAD:main`, `git push origin +main`
  return positional.slice(1).map((ref) => {
    const dst = (ref.split(":").pop() ?? "").replace(/^\+/, "").replace(/^refs\/heads\//, "");
    // `git push origin HEAD` pushes whatever is checked out.
    return (dst === "HEAD" || dst === "@") && current ? current : dst;
  });
}

/**
 * Decide whether a shell command violates the trunk contract. Takes a whole
 * command line, or one call read out of one when each has its own folder.
 *
 * Deliberately narrow: it only fires on the things the `review` loop
 * actually forbids, and it only fires when it can TELL. A `git commit` whose
 * branch we don't know is allowed through — a guard that blocks legitimate work
 * on a false positive gets turned off, which is worse than one that misses.
 *
 * Returns null when the command is fine (which is almost always).
 */
export function classifyWorkflowViolation(
  command: string | ShellCall,
  ctx: WorkflowCommandContext,
): WorkflowViolation | null {
  if (typeof command === "string") {
    for (const call of readShellCalls(command)) {
      const violation = classifyWorkflowViolation(call, ctx);
      if (violation) return violation;
    }
    return null;
  }
  const git = readGitCall(command);
  if (git) return classifyGit(git, ctx);
  return command.exe === "gh" ? classifyGh(command.args, ctx) : null;
}

function classifyGit({ sub, args }: GitCall, ctx: WorkflowCommandContext): WorkflowViolation | null {
  const trunk = ctx.defaultBranch || "main";
  // Only a KNOWN trunk checkout is a violation — see the docblock above.
  const onTrunk = ctx.currentBranch === trunk;
  const checkedOut = ctx.folder ? `, and \`${ctx.folder}\` has it checked out` : "";
  // The agent is told what to retry with, not left to work out why a commit that
  // was going to its own branch got refused.
  const spellOut =
    ctx.folder === null
      ? " The folder this runs in is not written out in full, or is not a checkout yet, so the chat's own was judged."
      : "";

  if (sub === "commit" && onTrunk) {
    return {
      kind: "commit-on-trunk",
      reason:
        `\`${trunk}\` is the protected trunk${checkedOut} — commit on a task branch in a worktree ` +
        `instead (\`git -C <worktree> commit …\` works from any folder).${spellOut}`,
    };
  }

  if (sub === "push") {
    const targets = pushTargets(args, ctx.currentBranch);
    if (targets.includes(trunk)) {
      return {
        kind: "push-to-trunk",
        reason: `Refusing to push to \`${trunk}\` — push your task branch and open a PR from it instead.`,
      };
    }
    // A bare `git push` from a trunk checkout pushes the trunk. With `--tags` it pushes only tags.
    if (!targets.length && onTrunk && !args.includes("--tags")) {
      return {
        kind: "push-to-trunk",
        reason:
          `A bare \`git push\` from \`${trunk}\` pushes the trunk${checkedOut} — push your task branch ` +
          `(\`git -C <worktree> push\`) and open a PR from it instead.${spellOut}`,
      };
    }
  }

  // A local `git merge` INTO the trunk checkout bypasses the PR entirely. Backing out of one does not.
  if (sub === "merge" && onTrunk && !ctx.inWorktree && !args.some((a) => a === "--abort" || a === "--quit")) {
    return {
      kind: "manual-merge",
      reason:
        `Merging into \`${trunk}\` by hand bypasses the PR — ship the branch and let the merge land it ` +
        `(to only bring \`${trunk}\` up to date, use \`git pull --ff-only\`).${spellOut}`,
    };
  }
  return null;
}

function classifyGh(args: string[], ctx: WorkflowCommandContext): WorkflowViolation | null {
  const positional = args.filter((a) => !a.startsWith("-"));
  if (positional[0] !== "pr") return null;
  if (positional[1] === "merge") {
    return {
      kind: "manual-merge",
      reason: ctx.autoMerge
        ? "Use `mcp__dispatch-github__approve_pr` to land this PR — it verifies CI, review threads " +
          "and the `hold` label first, and syncs the trunk afterwards. A raw `gh pr merge` " +
          "skips all of that."
        : "Merging the PR by hand skips the review loop — ship it and let the merge land once review is green.",
    };
  }
  // The counterpart to the `gh pr merge` refusal above. Same shape of
  // argument: the raw command "works", which is exactly why it was reached
  // for — and then every downstream guarantee the workflow promised is
  // quietly missing, with nothing to notice it until a human reads the PR
  // page by hand two review rounds later.
  if (ctx.requirePr && positional[1] === "create") {
    return {
      kind: "pr-create-by-hand",
      reason:
        "Use `mcp__dispatch-github__create_pr` to open this PR — it pushes the branch, requests " +
        "the reviewers this project configured, records the PR on this chat, and arms the " +
        "watcher so review activity comes back to you. A raw `gh pr create` does none of " +
        "that: the PR opens with nobody asked to look at it and no way for the review " +
        "round to reach you.",
    };
  }
  return null;
}
