/**
 * What a person can do to a pull request or workflow from the app: ship, merge,
 * hold, label, re-run, resolve a thread, ask for a review, start a workflow. The
 * WS action and `POST /api/github/action` both land here, so they cannot drift.
 */
import { resolve as resolvePath } from "node:path";
import { HttpError, prRecordKey, type Chat, type Project, type WsClientAction } from "@dispatch/shared";
import type { Services } from "./container.js";
import { GhError, GhInputError } from "./gh-fault.js";
import { COPILOT_LOGIN } from "./github.js";
import { catalogFault } from "./pr-registry.js";
import { resolveReviewer } from "./reviewer.js";

/** Resolve the project a gh/worktree action targets (by id, or via its chat). */
export async function resolveProject(
  services: Pick<Services, "store">,
  a: { projectId?: string; chatId?: string },
): Promise<Project> {
  const { store } = services;
  if (a.projectId) {
    const p = await store.getProject(a.projectId);
    if (!p) throw new HttpError(404, `project "${a.projectId}" not found`);
    return p;
  }
  if (a.chatId) {
    const chat = await store.getChat(a.chatId);
    if (!chat) throw new HttpError(404, `chat "${a.chatId}" not found`);
    const p = await store.getProject(chat.projectId);
    if (!p) throw new HttpError(404, `project "${chat.projectId}" not found`);
    return p;
  }
  throw new GhInputError("gh-action requires a projectId or chatId");
}

/** Best-effort: the branch of a chat's first worktree (for `ship`). */
async function chatBranch(
  services: Pick<Services, "worktrees">,
  chat: Chat | null,
  project: Project,
): Promise<{ branch?: string; cwd?: string }> {
  const wtPath = chat?.worktrees[0];
  if (!wtPath) return {};
  try {
    const list = await services.worktrees.list(project);
    const found = list.find(
      (w) => resolvePath(w.path) === resolvePath(wtPath),
    );
    return { branch: found?.branch, cwd: wtPath };
  } catch {
    return { cwd: wtPath };
  }
}

type GhAction = Extract<WsClientAction, { type: "gh-action" }>;

/** Map a `gh-action` op to the GitHubService. Publishes pr/workflow/notice events. */
export async function runGhAction(
  services: Pick<Services, "github" | "store" | "prRegistry" | "worktrees" | "workflowRunWatcher">,
  action: GhAction,
): Promise<void> {
  const { github, store } = services;
  const project = await resolveProject(services, action);
  const repo = await github.repoForProject(project);
  const ctx = { chatId: action.chatId, projectId: project.id };
  const needPr = (): number => {
    if (action.prNumber === undefined) {
      throw new GhInputError(`gh-action "${action.op}" requires a prNumber`);
    }
    return action.prNumber;
  };

  /**
   * Re-poll the catalog after a mutation.
   *
   * Every branch below CHANGES the PR — merges it, labels it, re-runs its CI,
   * resolves a thread on it. Without this the roster keeps showing the state
   * from before the click until the next sweep comes round, which for a parked
   * PR is ten minutes; the human who just pressed Hold watches nothing happen
   * and presses it again. Best-effort: the action itself already succeeded.
   */
  const recatalog = async (prNumber: number): Promise<void> => {
    await services.prRegistry
      .refresh(prRecordKey(repo, prNumber))
      .catch(catalogFault("refresh", { repo, number: prNumber }));
  };

  switch (action.op) {
    case "ship": {
      const chat = action.chatId ? await store.getChat(action.chatId) : null;
      const { branch, cwd } = await chatBranch(services, chat, project);
      if (!branch) {
        throw new GhInputError("ship requires a chat with a worktree branch");
      }
      const shipped = await github.ship(project, branch, { cwd, chatId: action.chatId });
      // `ship` runs the project's own command, which may open a PR Dispatch has
      // never heard of. Put it in the catalog the same way `create_pr` does, so
      // the UI path and the agent path produce the same tracked PR rather than
      // one that is watched and one that is not.
      if (shipped) {
        await services.prRegistry
          .track(
            {
              number: shipped.number,
              url: shipped.url,
              branch: shipped.branch,
              repo,
              title: shipped.title,
              state: shipped.state,
            },
            { chatId: action.chatId, projectId: project.id },
          )
          .catch(catalogFault("track", { repo, number: shipped.number, chatId: action.chatId }));
        await recatalog(shipped.number);
      }
      return;
    }
    case "refresh":
      await github.refreshPr(repo, needPr(), ctx);
      await recatalog(needPr());
      return;
    case "merge":
      await github.merge(repo, needPr(), "squash", ctx);
      await recatalog(needPr());
      return;
    case "hold":
      await github.hold(repo, needPr(), true, ctx);
      await recatalog(needPr());
      return;
    case "unhold":
      await github.hold(repo, needPr(), false, ctx);
      await recatalog(needPr());
      return;
    case "label":
      if (!action.label) throw new GhInputError("label op requires a label");
      await github.setLabel(repo, needPr(), action.label, true, ctx);
      await recatalog(needPr());
      return;
    case "unlabel":
      if (!action.label) throw new GhInputError("unlabel op requires a label");
      await github.setLabel(repo, needPr(), action.label, false, ctx);
      await recatalog(needPr());
      return;
    case "rerun":
      await github.rerunFailedChecks(repo, needPr(), ctx);
      services.workflowRunWatcher.expect(project.id, repo);
      await recatalog(needPr());
      return;
    case "resolve-thread":
      if (!action.threadId) {
        throw new GhInputError("resolve-thread op requires a threadId");
      }
      {
        const reviewer = await resolveReviewer(store, project);
        const outcome = await github.resolveThread(action.threadId, {
          ...ctx,
          reviewAgentLogin: reviewer.policy.enabled ? reviewer.policy.login : undefined,
        });
        if (outcome.dismissalError) {
          throw new GhError(
            `Review thread resolved, but Dispatch's changes-requested review could not be ` +
              `cleared: ${outcome.dismissalError}`,
          );
        }
      }
      // Thread-keyed: this op is the one that never carries a PR number.
      await services.prRegistry
        .findByThread(action.threadId)
        .then((row) => (row ? services.prRegistry.refresh(row.key) : null))
        .catch(catalogFault("refresh by thread", { threadId: action.threadId }));
      return;
    case "review":
      await github.requestReview(repo, needPr(), COPILOT_LOGIN, ctx);
      await recatalog(needPr());
      return;
    case "dispatch": {
      if (!action.workflow) throw new GhInputError("dispatch op requires a workflow");
      const ref = action.ref ?? project.defaultBranch ?? "main";
      await github.dispatch(repo, action.workflow, ref, action.inputs ?? {}, ctx);
      services.workflowRunWatcher.expect(project.id, repo);
      return;
    }
    default: {
      const _exhaustive: never = action.op;
      throw new Error(`unknown gh-action op ${String(_exhaustive)}`);
    }
  }
}
