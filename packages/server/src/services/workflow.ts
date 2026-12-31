/**
 * The injected workflow contract — a project's {@link ResolvedWorkflow} rendered
 * as a system-prompt append.
 *
 * WHY this exists rather than leaving it to the repo's CLAUDE.md: a CLAUDE.md is
 * prose competing with everything else in the window, it drifts per-repo, and
 * nothing verifies the agent followed it. Generating the rules from the profile
 * means (a) a repo with no CLAUDE.md still gets a coherent posture, (b) the rules
 * and the permission guard that ENFORCES them are derived from the same object so
 * they can't disagree, and (c) the low rungs get told what NOT to do — an agent
 * that opens a PR on a project whose human just wants files edited is as wrong as
 * one that pushes to a protected trunk.
 *
 * Kept deliberately short. This append rides on every turn of every session.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ResolvedWorkflow } from "@dispatch/shared";

/* ------------------------------------------------------- git dir inspection */

/** Where a working directory's git metadata lives, and how it's attached. */
export interface GitDirInfo {
  /** Absolute path to the git dir (`…/.git`, or the linked worktree's gitdir). */
  gitDir: string;
  /** True when `.git` was a FILE — i.e. this is a linked worktree, not the checkout. */
  linked: boolean;
}

/**
 * Locate the git dir for `cwd`, walking up until a `.git` is found. A linked
 * worktree has `.git` as a FILE containing `gitdir: <path>` — which is also how
 * we tell a worktree from the primary checkout without shelling out.
 * Returns null when `cwd` isn't inside a repo.
 */
export async function findGitDir(cwd: string): Promise<GitDirInfo | null> {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    try {
      const st = await stat(dotGit);
      if (st.isDirectory()) return { gitDir: dotGit, linked: false };
      if (st.isFile()) {
        const raw = await readFile(dotGit, "utf8");
        const target = /^gitdir:\s*(.+)$/m.exec(raw)?.[1]?.trim();
        if (!target) return null;
        return { gitDir: isAbsolute(target) ? target : resolve(dir, target), linked: true };
      }
    } catch {
      /* not here — keep walking up */
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The branch checked out at `cwd`, or null when detached / not a repo. Reads
 * `HEAD` directly rather than spawning `git` — this runs on every turn, and a
 * subprocess per turn to learn one string isn't worth it.
 */
export async function readCurrentBranch(cwd: string): Promise<string | null> {
  const info = await findGitDir(cwd).catch(() => null);
  if (!info) return null;
  try {
    const head = await readFile(join(info.gitDir, "HEAD"), "utf8");
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

/** Branch + worktree-ness for a session cwd, in one pass. Never throws. */
export async function inspectCwd(
  cwd: string | undefined,
): Promise<{ branch: string | null; linked: boolean }> {
  return (cwd ? await inspectCallSite(cwd) : null) ?? { branch: null, linked: false };
}

/**
 * {@link inspectCwd}, but null when `cwd` is in no repo at all — so a caller
 * with a better fallback than "detached, primary checkout" can tell the two
 * apart. Never throws.
 */
export async function inspectCallSite(
  cwd: string,
): Promise<{ branch: string | null; linked: boolean } | null> {
  const info = await findGitDir(cwd).catch(() => null);
  if (!info) return null;
  let branch: string | null = null;
  try {
    const head = await readFile(join(info.gitDir, "HEAD"), "utf8");
    branch = /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
  } catch {
    /* detached or unreadable */
  }
  return { branch, linked: info.linked };
}

/** What the directive needs to know about the session it's being built for. */
export interface WorkflowDirectiveContext {
  /** The protected trunk (project `defaultBranch`, typically `main`). */
  defaultBranch: string;
  /** True when this session's cwd is a task worktree rather than the checkout. */
  inWorktree: boolean;
  /** The branch the session's cwd is on, when known. */
  branch?: string | null;
  /** Whether `mcp__dispatch-github__watch_pr` is available (GitHub wired up). */
  github: boolean;
  /** Whether `mcp__dispatch-github__create_pr` is available (GitHub + a PR workflow). */
  prCreate?: boolean;
  /** Whether the memory tools are available for this session. */
  memory: boolean;
}

/** Fenced heading every profile shares, so the section is easy to spot. */
const HEADING = "# How change ships here";

/**
 * Render the workflow contract for a session. Returns null when there's nothing
 * worth saying (never emits an empty section).
 */
export function buildWorkflowDirective(
  wf: ResolvedWorkflow,
  ctx: WorkflowDirectiveContext,
): string | null {
  const trunk = ctx.defaultBranch || "main";
  const lines: string[] = [HEADING, ""];

  if (wf.profile === "none") {
    lines.push(
      `This project is on the **\`none\`** workflow profile: it's still forming, and ` +
        `the ceremony would cost more than it's worth. Work directly in the checkout.`,
      "",
      `- **Don't** create branches, worktrees, or pull requests, and don't set up CI — ` +
        `none of that is wanted here yet.`,
      `- **Don't** commit on your own initiative. Leave your work in the working tree; ` +
        `the human batches commits. If you're asked to commit, commit.`,
      `- Do keep the tree coherent: if you leave something half-migrated, say so plainly ` +
        `at the end of the turn.`,
    );
  } else if (wf.profile === "commit") {
    lines.push(
      `This project is on the **\`commit\`** workflow profile: work happens in the ` +
        `checkout on \`${trunk}\`, but it has to LAND. Uncommitted work is lost work.`,
      "",
      `- Finish a task by committing it — small, coherent, conventional commits ` +
        `(\`feat(scope): …\`, \`fix(scope): …\`), not one end-of-session dump.`,
      `- Don't leave the tree dirty when you report a task done. If something is ` +
        `deliberately left uncommitted, say which files and why.`,
      `- **Don't** open pull requests or create branches — this project doesn't use them.`,
    );
  } else {
    // pr / review — the worktree → PR → merge contract, with or without the
    // review round in the middle.
    const reviewed = wf.reviewLoop;
    const worktreeCmd = wf.worktreeCmd ? ` (\`${wf.worktreeCmd} <type>/<slug>\`)` : "";
    // `create_pr` when we have it, because it is the only path that requests the
    // configured reviewers, links the PR to this chat and arms the watcher — the
    // three things a hand-rolled `gh pr create` silently skipped.
    const shipCmd = ctx.prCreate
      ? "`mcp__dispatch-github__create_pr`"
      : wf.shipCmd
        ? `\`${wf.shipCmd}\``
        : "`gh pr create`";
    lines.push(
      `This project is on the **\`${wf.profile}\`** workflow profile — a multi-agent repo where ` +
        `several agents work in parallel. **All work is isolated in a git worktree and ` +
        (reviewed
          ? `lands through a reviewed PR.** This is not negotiable; the loop is the point.`
          : `lands through a PR.** Nobody reviews it: CI decides, where there is CI.`),
      "",
      `**The loop**`,
      "",
      `1. **Isolate** — one task, one worktree, one branch off fresh \`origin/${trunk}\`` +
        `${worktreeCmd}. Never work in another agent's worktree or on their branch.`,
      `2. **Work** — small, coherent, conventional commits (\`feat(scope): …\`). Touch only ` +
        `what your task needs; an unrelated regression you didn't cause is not yours to ` +
        `fold in.`,
      `3. **Ship** — ${shipCmd} pushes the branch${
        reviewed ? ", opens the PR, and requests review" : " and opens the PR"
      }` +
        `${
          !ctx.prCreate
            ? ""
            : reviewed
              ? " — never `gh pr create` by hand, which opens a PR with nobody asked to " +
                "review it and nothing watching it"
              : " — never `gh pr create` by hand, which opens a PR with nothing watching it"
        }.`,
    );
    if (!reviewed) {
      lines.push(
        ctx.github
          ? `4. **Check** — call \`mcp__dispatch-github__watch_pr\`: it returns when CI finishes, ` +
              `or after about a minute if the PR has no checks at all. Fix anything red, push, and ` +
              `call it again. Don't request a review and don't wait for one. If someone comments ` +
              `anyway, deal with it and call \`mcp__dispatch-github__resolve_thread\`. Never ` +
              `hand-roll a \`gh pr checks\` polling loop.`
          : `4. **Check** — get CI green, if the repo has CI.`,
      );
    } else if (ctx.github) {
      lines.push(
        `4. **Review** — then call \`mcp__dispatch-github__watch_pr\` **in a loop**: it returns the ` +
          `instant a check fails or a review comment lands. Fix what it reports, call ` +
          `\`mcp__dispatch-github__resolve_thread\` on each thread you actually fixed (a reply alone ` +
          `leaves it outstanding), push, then \`mcp__dispatch-github__request_review\` to re-queue ` +
          `the reviewer — submitting a review clears their request and your new commits do ` +
          `NOT bring them back. Call \`watch_pr\` again until it returns \`done:true\`. Never ` +
          `hand-roll a \`gh pr checks\` polling loop.`,
      );
    } else {
      lines.push(`4. **Review** — get CI green and work the review comments until it's clean.`);
    }
    const autoMerge = wf.autoMerge === "on-green" && ctx.github;
    if (autoMerge) {
      lines.push(
        `5. **Land it** — once CI is green${
          reviewed ? "" : " (or the PR has no checks)"
        } and no review thread is open, call ` +
          `\`mcp__dispatch-github__approve_pr\` and the change is in. That is the DEFAULT here: ` +
          `${reviewed ? "this project has auto-merge on" : "agents land their own PRs"}, so finishing a task means the work is merged, not that ` +
          `a PR link is waiting for someone to click.`,
        "",
        `   **Unless the user said otherwise.** If they asked to look first or not to merge ` +
          `before they've seen it — don't merge. Put it in front of them with ` +
          `\`mcp__dispatch-confirm__request_human_review\` (screenshots, or a running preview ` +
          `from \`run_subapp\`) and act on the verdict it returns; do the same when YOU aren't ` +
          `sure the change is right. If they only said to "just open a PR" or leave it open, ` +
          `say the PR is ready and stop. A PR carrying a \`hold\` label was parked ` +
          `deliberately, so leave it (and never remove the label to get around that).`,
      );
    } else {
      lines.push(
        `5. **Done** — the merge lands the PR once ${reviewed ? "review" : "CI"} is green. You don't click merge and ` +
          `you don't hand back a link to click. When the user says "ship it", ship it and move on.`,
      );
    }
    lines.push(
      "",
      `**Hard rules**`,
      "",
      `- Never commit or push to \`${trunk}\`. It is the always-green trunk.`,
      autoMerge
        ? `- Never merge by hand — no \`gh pr merge\`, no local merge into \`${trunk}\`. ` +
          `\`approve_pr\` is the only way you land a PR; it re-checks everything first and ` +
          `syncs the trunk afterwards.`
        : `- Never merge your own PR by hand, and never \`stash\`/\`reset\`/\`rebase\`/force-push ` +
          `a branch or worktree you didn't create.`,
      ...(autoMerge
        ? [
            `- Never \`stash\`/\`reset\`/\`rebase\`/force-push a branch or worktree you didn't create.`,
            `- Only land YOUR OWN PR. Another agent's PR is not yours to merge.`,
          ]
        : []),
      `- Resolve only your own PR's threads.`,
    );
    // State where the session actually is — a PR-profile session sitting in
    // the primary checkout is the exact condition that produces trunk commits.
    if (!ctx.inWorktree) {
      lines.push(
        "",
        `⚠️ **You are running in the primary checkout, not a task worktree.** Before you ` +
          `change any code, get a worktree for this task${
            worktreeCmd ? ` — ${worktreeCmd.trim()}` : ""
          } (or ask the user to create one for this chat). Editing here puts uncommittable ` +
          `work on \`${trunk}\`.`,
      );
    } else if (ctx.branch) {
      lines.push("", `You are in a task worktree on \`${ctx.branch}\`. Work here.`);
    }
  }

  if (ctx.memory) {
    // NB: deliberately not "Project memory" — that's the heading MemoryService's
    // own injection uses, and two identically-titled sections in one prompt read
    // as a duplicate. This is the CONTRACT (how to write memory); that one is the
    // CONTENT (what's already recorded).
    lines.push("", "**Recording what you learn**", "");
    lines.push(
      `- Record durable facts with \`mcp__dispatch-memory__remember\` as you learn them — not as an ` +
        `end-of-task chore. Anything a future session would have to re-derive belongs there.`,
    );
    // The correction for the failure this profile work was built to fix: memory
    // lives in the PRIMARY checkout, so hand-editing it from a worktree forks it.
    lines.push(
      `- Memory is project-scoped and lives in the primary checkout's ` +
        `\`.dispatch/memory/\`. Always go through the \`remember\`/\`recall\`/\`forget\` ` +
        `tools — **never** hand-edit those files${
          ctx.inWorktree ? " (your worktree's copy is not the live one)" : ""
        }.`,
    );
    if (wf.memory === "commit") {
      lines.push(`- Dispatch commits memory changes for you; don't add them to your PR.`);
    }
  }

  return lines.length > 2 ? lines.join("\n") : null;
}
