/**
 * `create_pr` — open the pull request for this chat's work, and the pre-flight
 * checks that refuse the mistakes which produce a useless one.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { MERGE_HOLD_LABEL } from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { prToolResult } from "./pr-tool-kit.js";

/* ---------------------------------------------------------------- create_pr */

/**
 * The branch state `create_pr` checks before opening anything. Mirrors
 * {@link import("../github.js").PrCreatePreflight}; kept structural so this
 * module stays decoupled from GitHubService.
 */
export interface PrCreateState {
  branch: string | null;
  trunk: string;
  base: string;
  /** null = we genuinely couldn't tell (no local base ref, shallow clone). */
  aheadOfBase: number | null;
  dirty: boolean;
  /** A PR that already exists for this branch, if any. */
  existing: { number: number; url: string; state: string; labels: string[] } | null;
  /**
   * The directory actually inspected. Reported in every refusal, because the
   * whole class of bug here is looking at the wrong checkout and saying nothing
   * about it. See {@link PrCreateWhere}.
   */
  cwd: string;
}

/** The escape hatches a caller passes when it genuinely knows better. */
export interface PrCreateOverrides {
  allowTrunk?: boolean;
  allowNoCommits?: boolean;
  allowDirty?: boolean;
  allowHold?: boolean;
}

/** One reason a PR may not be opened, with the sentence shown to the agent. */
export interface PrCreateBlocker {
  code: "detached" | "on-trunk" | "no-commits" | "dirty" | "hold";
  detail: string;
}

/**
 * Decide whether a branch may have a PR opened on it, and say exactly why not.
 *
 * Pure + exhaustive, exactly like {@link prLandingBlockers}: one complete list
 * rather than one obstacle per round-trip.
 *
 * The owner's chosen posture here is **enforce, with an escape hatch** — so
 * every refusal NAMES the argument that overrides it. A guard with no override
 * is a guard that gets routed around the first time it's wrong (that's how the
 * hand-rolled `gh pr create` happened in the first place); one that makes the
 * override explicit and auditable gets used correctly instead.
 *
 * An existing PR is deliberately NOT a blocker — see the tool, which returns it.
 */
export function prCreateBlockers(
  st: PrCreateState,
  overrides: PrCreateOverrides = {},
): PrCreateBlocker[] {
  const blockers: PrCreateBlocker[] = [];

  if (!st.branch) {
    blockers.push({
      code: "detached",
      detail:
        "This checkout is on a detached HEAD, so there's no branch to open a PR from. " +
        "Check out a task branch first.",
    });
    // Everything below is about a named branch; piling on is just noise.
    return blockers;
  }
  if (st.branch === st.trunk && !overrides.allowTrunk) {
    blockers.push({
      code: "on-trunk",
      detail:
        `You're on \`${st.trunk}\`, the protected trunk — a PR from the trunk to itself is ` +
        "not the workflow. Get a task worktree and branch, then open the PR from there. " +
        "Pass `allowTrunk: true` only if this repo genuinely PRs from its default branch.",
    });
  }
  // `null` means the probe couldn't tell — don't block on a guess (same rule the
  // trunk guard follows: a false positive is worse than a miss).
  if (st.aheadOfBase === 0 && !overrides.allowNoCommits) {
    blockers.push({
      code: "no-commits",
      detail:
        `This branch has no commits that \`${st.base}\` doesn't already have, so the PR ` +
        "would be empty. Commit your work first. Pass `allowNoCommits: true` to open it anyway.",
    });
  }
  if (st.dirty && !overrides.allowDirty) {
    blockers.push({
      code: "dirty",
      detail:
        "The working tree has uncommitted changes — they would NOT be in the PR, so the " +
        "reviewer would be reading a different change than the one you made. Commit them " +
        "(or stash them) first, or pass `allowDirty: true` if leaving them out is deliberate.",
    });
  }
  if (
    st.existing?.labels.some((l) => l.toLowerCase() === MERGE_HOLD_LABEL) &&
    !overrides.allowHold
  ) {
    blockers.push({
      code: "hold",
      detail:
        `The existing PR for this branch carries the \`${MERGE_HOLD_LABEL}\` label — someone ` +
        "parked it deliberately. Leave it alone and say so; pass `allowHold: true` only if " +
        "the human just told you to proceed.",
    });
  }

  return blockers;
}

/** What `create_pr` produced, for the summary it hands back to the agent. */
export interface PrCreateResult {
  number: number;
  url: string;
  branch: string;
  base: string;
  draft: boolean;
  /** Reviewers actually requested. */
  reviewersRequested: string[];
  /** Reviewers the request FAILED for (bad login, no access, bot not installed). */
  reviewersFailed: Array<{ reviewer: string; error: string }>;
  /** Whether the PR was recorded on this chat (the ownership record). */
  attached: boolean;
  /** Whether the server-side review watcher is now watching it. */
  watching: boolean;
}

/**
 * The PR-CREATION surface, bound by the broker when the project's workflow has
 * `requirePr`. This is the sanctioned path the guard redirects a raw
 * `gh pr create` to, and it exists because every one of the things it does was
 * something the hand-rolled command silently skipped:
 *
 *   push with upstream → create → REQUEST THE CONFIGURED REVIEWERS → record the
 *   PR on this chat (`Chat.prs`, the ownership record) → ARM THE WATCHER.
 */
export interface ManagerMcpPrCreate {
  /** Reviewers the project configured (`workflow.pr.reviewers`). */
  reviewers: readonly string[];
  /**
   * Whether PRs here get reviewed (`ResolvedWorkflow.reviewLoop`). Only an
   * explicit `false` quiets the "nobody is reviewing this" warnings, here and in
   * `watch_pr`.
   */
  expectReview?: boolean;
  /** Whether the project opens PRs as drafts by default. */
  draft: boolean;
  /**
   * Fresh branch state; null = the repo couldn't be resolved from this session.
   *
   * `cwd` overrides the directory inspected — see {@link PrCreateWhere}. The
   * resolved directory comes back on the state so every refusal can say WHERE it
   * looked, which is the difference between "get a worktree" (baffling, when you
   * are standing in one) and "I inspected X, which is on main".
   */
  preflight(base?: string, cwd?: string): Promise<PrCreateState | null>;
  /** Do all five steps. Throws with the underlying message when git/gh refuses. */
  create(input: {
    base?: string;
    title?: string;
    body?: string;
    draft: boolean;
    cwd?: string;
  }): Promise<PrCreateResult>;
}

/**
 * Why `create_pr` takes a directory at all.
 *
 * The binding's cwd is fixed when the SESSION is built — `session.worktreeCwd ??
 * project.repoPath`. That is right for a chat given a Dispatch worktree up front,
 * and wrong for every other way an agent legitimately ends up somewhere else:
 * the Claude Code harness's own `EnterWorktree` moves the agent into
 * `.claude/worktrees/<name>` without telling the server, and a session that
 * started in the primary checkout can be handed a worktree later.
 *
 * The failure this caused is not a refusal to work — it is a refusal that reads
 * as the OPPOSITE of the truth. On 2026-08-08 a complete, committed, tested
 * change sat on a task branch while `create_pr` reported `on-trunk` and
 * `no-commits`, because it had inspected the primary checkout. Both overrides it
 * named (`allowTrunk`, `allowNoCommits`) would have opened an EMPTY `main`→`main`
 * PR — the guard's own escape hatches pointed away from the fix.
 *
 * So: let the caller say where, and VALIDATE it — the directory must be a
 * worktree of the same repository the chat is bound to. That keeps the useful
 * case (this repo's other worktree) and refuses the dangerous one (some other
 * repo entirely, or another project's checkout).
 *
 * The validation is against a LIVE directory, which is not always the bound one:
 * a chat's worktree can be removed out from under it after a merge, and a
 * directory with no git identity answers "not the same repository" about
 * everything, so validating against one would reject every hint including the
 * right one. See `makeDirResolver` in session-broker.ts.
 *
 * In the corner where the chat has NO live directory at all — bound cwd dead,
 * every recorded worktree dead, project record missing — there is nothing left
 * to validate against and a hint that is itself a checkout is taken as given.
 * The `cwd` argument's description says so; the guarantee is real but
 * conditional, and stating it unconditionally would be the more dangerous
 * error.
 */
export type PrCreateWhere = string | undefined;

export function createPrCreateTools(ctx: ManagerMcpContext) {
  const createPr = tool(
    "create_pr",
    "Open the pull request for the work in this chat — the ONLY sanctioned way to " +
      "create a PR on this project. Do NOT run `gh pr create` yourself: that's " +
      "refused, and it skips everything this does. In one call it pushes the branch " +
      "with an upstream, opens the PR, REQUESTS THE REVIEWERS this project " +
      "configured, records the PR on this chat, and arms the server-side watcher so " +
      "review comments and failing checks come back to you instead of sitting unseen " +
      "on a page nobody is looking at. It refuses on the mistakes that produce a " +
      "useless PR — you're on the trunk, the branch has no commits, the tree is " +
      "dirty, the branch's PR is on `hold` — and every refusal names the argument " +
      "that overrides it if you genuinely know better. If a PR already exists for " +
      "this branch it hands that one back rather than failing. It inspects the " +
      "chat's worktree (or project root) by default — if you moved since the chat " +
      "started, pass `cwd` so it opens the PR for the branch you actually " +
      "committed on rather than the one the STARTING directory is sitting on.",
    {
      title: z
        .string()
        .optional()
        .describe("PR title. Omit to derive title+body from the branch's commits."),
      body: z.string().optional().describe("PR body (markdown)."),
      base: z
        .string()
        .optional()
        .describe("Base branch to target; defaults to the project's trunk."),
      draft: z
        .boolean()
        .optional()
        .describe("Open as a draft. Defaults to the project's configured setting."),
      allowTrunk: z
        .boolean()
        .optional()
        .describe("Override: open the PR even though you're on the trunk branch."),
      allowNoCommits: z
        .boolean()
        .optional()
        .describe("Override: open the PR even with no commits ahead of the base."),
      allowDirty: z
        .boolean()
        .optional()
        .describe("Override: open the PR with uncommitted changes left out of it."),
      allowHold: z
        .boolean()
        .optional()
        .describe("Override: proceed even though this branch's PR carries `hold`."),
      cwd: z
        .string()
        .optional()
        .describe(
          "Directory whose branch to open the PR for. Defaults to the chat's " +
            "worktree, or its project root. Pass this when you are working " +
            "somewhere the chat wasn't bound to at startup — e.g. a worktree you " +
            "entered mid-session, or when the chat's own directory was removed " +
            "after a merge — otherwise the PR is opened for whatever branch the " +
            "STARTING directory is on. While the chat still has a live directory " +
            "of its own, this must be a worktree of the same repository and " +
            "anything else is ignored in favour of the default; if the chat has " +
            "NO live directory left, a directory that is a checkout is used as " +
            "given, because there is nothing left to check it against.",
        ),
    },
    async (args): Promise<CallToolResult> => {
      const prCreate = ctx.prCreate;
      if (!prCreate) {
        return textResult(
          "The create_pr tool is not available in this session — this project's workflow " +
            "doesn't ship change through pull requests.",
          true,
        );
      }
      const base =
        typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined;

      const at = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;

      let st: PrCreateState | null;
      try {
        st = await prCreate.preflight(base, at);
      } catch (e) {
        return textResult(
          `Could not inspect this branch: ${e instanceof Error ? e.message : String(e)}`,
          true,
        );
      }
      if (!st) {
        // Two causes, and the remedy differs, so name both rather than the one
        // that used to be printed alone. "Make sure the chat has a worktree" was
        // the whole message for a year, and it was the WRONG advice in the case
        // that produced it most often: the chat had a worktree, and its bound
        // one had merely been reaped out from under it after a merge. An agent
        // told to get a worktree it already has has nowhere to go.
        return textResult(
          "Could not resolve this chat's repo or branch, so there's nothing to open a PR " +
            "from.\n" +
            "  · If you have committed work somewhere, pass `cwd` pointing at that " +
            "worktree — it is used as long as it belongs to this chat's repository.\n" +
            "  · Otherwise `gh` could not name the repository at all (not signed in, " +
            "no `origin`, or GitHub is down). `gh repo view` in your worktree says which.",
          true,
        );
      }
      // A `cwd` that was asked for but not honoured is the single most confusing
      // thing that can happen here — every downstream sentence would describe a
      // directory the caller didn't name. Say so before any of them are printed.
      const ignoredCwd = at && at !== st.cwd ? at : undefined;

      // An existing PR is an ANSWER, not an error: the agent asked for "the PR for
      // this branch to exist", and it does. Failing here would only push it back
      // toward the raw `gh` command to find out what already happened.
      if (st.existing && st.existing.state === "open") {
        return textResult(
          `PR #${st.existing.number} is already open for \`${st.branch}\` — reusing it ` +
            `rather than opening a second one.\n${st.existing.url}\n` +
            "Push more commits to update it, and use `mcp__dispatch-github__watch_pr` to follow " +
            "review.\n" +
            JSON.stringify({
              number: st.existing.number,
              url: st.existing.url,
              created: false,
              existing: true,
            }),
        );
      }

      const blockers = prCreateBlockers(st, {
        allowTrunk: args.allowTrunk === true,
        allowNoCommits: args.allowNoCommits === true,
        allowDirty: args.allowDirty === true,
        allowHold: args.allowHold === true,
      });
      if (blockers.length) {
        // Not an error — "not like this" is a normal, expected answer, and each
        // line already says which argument overrides it.
        //
        // The directory is named unconditionally. Every one of these refusals is
        // a statement ABOUT a checkout, and the expensive failure is a true
        // statement about the wrong one: `on-trunk` + `no-commits` reads as "you
        // haven't done the work" when the work is committed one directory over.
        return textResult(
          `Not opening a PR yet (inspected \`${st.cwd}\`):\n` +
            blockers.map((b) => `  · ${b.detail}`).join("\n") +
            (ignoredCwd
              ? `\n\nNOTE: you passed cwd \`${ignoredCwd}\`, which is NOT a worktree of ` +
                `this chat's repository, so it was ignored and the above describes ` +
                `\`${st.cwd}\` instead.`
              : "") +
            "\n\nIf that is not where your work is, pass `cwd` pointing at the worktree " +
            "you committed in — the default is where the chat STARTED, which is stale " +
            "if you moved since.\n" +
            "\n\nFix these (or pass the named override) and call create_pr again.\n" +
            JSON.stringify({
              created: false,
              blockers: blockers.map((b) => b.code),
              inspected: st.cwd,
              ...(ignoredCwd ? { ignoredCwd } : {}),
            }),
        );
      }

      const draft = typeof args.draft === "boolean" ? args.draft : prCreate.draft;
      ctx.bus.publish({
        type: "chat-status",
        chatId: ctx.chatId,
        status: "running",
        activity: {
          state: "tool",
          label: `opening PR from ${st.branch}`,
          toolName: "create_pr",
        },
      });

      let res: PrCreateResult;
      try {
        res = await prCreate.create({
          base,
          title: typeof args.title === "string" ? args.title : undefined,
          body: typeof args.body === "string" ? args.body : undefined,
          draft,
          // The SAME directory preflight approved. Deciding from one checkout and
          // pushing from another is how you ship a branch nobody reviewed.
          cwd: st.cwd,
        });
      } catch (e) {
        return prToolResult(
          "create_pr",
          {
            summary: "Could not open the PR",
            ok: false,
            details: [e instanceof Error ? e.message : String(e)],
          },
          null,
          {
            isError: true,
            text: `Could not open the PR: ${e instanceof Error ? e.message : String(e)}`,
          },
        );
      }

      // Persist a refused reviewer BEFORE the summary is built. The warning line
      // below has always said this; what it could not do is survive being read
      // once. In `dedicated` mode a refused queue entry means no review will ever
      // start on this PR, and the row is where somebody goes to ask why.
      //
      // `create_pr` takes no repo argument — the binding resolves it from the
      // session's checkout, the same way every other PR tool here does.
      await ctx.prRegistry
        ?.noteReviewRequestError(res.number, undefined, res.reviewersFailed);

      const lines = [
        `Opened PR #${res.number} — ${res.url}`,
        `  · ${res.branch} → ${res.base}${res.draft ? " (draft)" : ""}`,
      ];
      if (res.reviewersRequested.length) {
        lines.push(`  · review requested from ${res.reviewersRequested.join(", ")}`);
      } else if (!prCreate.reviewers.length && prCreate.expectReview !== false) {
        // Say it out loud. Silence here is exactly how a PR ends up with nobody
        // looking at it and everyone assuming somebody is.
        lines.push(
          "  · ⚠ no reviewers are configured for this project (`workflow.pr.reviewers` " +
            "in `.dispatch/project.yaml` is empty, or every reviewer in it is switched " +
            "off), so NOBODY has been asked to look at this",
        );
      }
      for (const f of res.reviewersFailed) {
        lines.push(`  · ⚠ could not request ${f.reviewer}: ${f.error}`);
      }
      lines.push(
        res.attached
          ? "  · recorded on this chat"
          : "  · ⚠ could not record the PR on this chat",
        res.watching
          ? "  · watching for review activity — a new review, comment or failing check will " +
              "come back to this chat on its own"
          : "  · ⚠ the review watcher is not running; call `mcp__dispatch-github__watch_pr` yourself",
      );
      return prToolResult(
        "create_pr",
        {
          summary: `Opened PR #${res.number}`,
          ok: true,
          details: lines.slice(1).map((line) => line.replace(/^\s*·\s*/, "").trim()),
        },
        // The very first poll of a PR that did not exist a second ago. `create`
        // already recorded the ref; this is what fills the card with a title,
        // a diff size and whoever was just asked to review.
        (await ctx.prRegistry?.refresh(res.number)) ?? null,
        {
          text:
            `${lines.join("\n")}\n\nNow call \`mcp__dispatch-github__watch_pr\` ` +
            (prCreate.expectReview === false
              ? "to wait for CI. Nobody reviews PRs on this project.\n"
              : "in a loop to work the review round.\n") +
            JSON.stringify({
              number: res.number,
              url: res.url,
              created: true,
              draft: res.draft,
              reviewersRequested: res.reviewersRequested,
              watching: res.watching,
            }),
        },
      );
    },
  );

  return { createPr };
}
