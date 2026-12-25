/**
 * Project creation, shared by `POST /api/projects` and the `project_create`
 * manager tool.
 *
 * It used to live inline in the route, and a REST route is the one place an
 * agent can't reach: integration tokens are fenced to `/api/integration/*`, and
 * the SPA surface wants a browser session. So "set up a new project for me"
 * ended with the agent asking the human to click Add project. One function,
 * two callers, means the tool can't drift from what the UI does (the reserved
 * id check, the repo-init guard, the config scaffold).
 */
import { mkdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { nanoid } from "nanoid";
import { HttpError, ProjectSchema, isGlobalProject, type Project } from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { enclosingRepoRoot } from "./fs-explorer.js";
import { describeIssues } from "../http/validate.js";
import { logger } from "../log.js";

const log = logger("project-config");

/** A create the caller got wrong — the route answers 400, the tool an error result. */
export class ProjectCreateError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

export interface ProjectCreateDeps {
  store: Pick<Store, "saveProject" | "listProjects">;
  bus: Pick<EventBus, "publish">;
  git: {
    init(repoPath: string, branch?: string): Promise<void>;
    /** HEAD's branch, or undefined when detached / not a repo. Never throws. */
    currentBranch?(dir: string): Promise<string | undefined>;
  };
  projectConfigArchive: { scaffold(projectId: string): Promise<unknown> };
}

/**
 * Make sure `repoPath` is a git repo: create the directory if it's missing, and
 * `git init` it if it isn't inside one yet. The "I'm starting a project, not
 * adopting one" half of project create.
 *
 * Only runs when the caller explicitly asked (`initRepo: true`), and only when
 * the path isn't ALREADY INSIDE a repo — so it can't touch an existing checkout,
 * and the worst case for a mistyped path is one empty repo rather than a damaged
 * one. Deciding here rather than trusting the client's read of the path is what
 * makes that guarantee hold: the form probed the disk a moment ago, and a moment
 * is long enough for the answer to have changed.
 *
 * That check walks UP (`enclosingRepoRoot`), not just one level. `apps/service`
 * inside a monorepo has no `.git` of its own but is thoroughly tracked, and
 * `git init`-ing it there yields a nested repo whose worktrees and diffs
 * describe an empty tree while the real history sits in the outer checkout.
 *
 * `git init` on a directory that already has files is additive — it writes
 * `.git/` and nothing else — which is why an untracked folder with content is
 * offered the same path instead of being refused.
 */
async function ensureRepo(
  git: ProjectCreateDeps["git"],
  repoPath: string,
  defaultBranch: string,
): Promise<void> {
  if (enclosingRepoRoot(repoPath)) return;
  await mkdir(repoPath, { recursive: true });
  // `-b <trunk>` up front rather than a rename after: the project record already
  // says which branch is the trunk, and an `init` that lands on `master` while
  // the config says `main` breaks every diff-vs-base in the app.
  await git.init(repoPath, defaultBranch);
}

/**
 * The existing project whose repo IS `repoPath`, if any. A second record for
 * the same checkout splits its chats, worktrees and config across two sidebar
 * entries. Trailing separators are ignored; case is folded only where the
 * filesystem folds it — on Linux `/a/Foo` and `/a/foo` are two different repos.
 */
export function projectAtPath<P extends { repoPath: string }>(
  projects: readonly P[],
  repoPath: string,
  platform: NodeJS.Platform = process.platform,
): P | undefined {
  const norm = (p: string) => {
    const t = p.trim().replace(/[\\/]+$/, "");
    return platform === "win32" ? t.replace(/\//g, "\\").toLowerCase() : t;
  };
  const want = norm(repoPath);
  return projects.find((p) => norm(p.repoPath) === want);
}

/**
 * Validate, optionally init the repo, save, announce, scaffold config.
 * `body` is the raw request: `initRepo` is an instruction about the create,
 * not a field of the project, so it's read off the body (ProjectSchema strips it).
 */
export async function createProject(
  deps: ProjectCreateDeps,
  body: Record<string, unknown>,
): Promise<Project> {
  const draft = {
    subApps: [],
    ...body,
    id: (body.id as string) || nanoid(),
    createdAt: (body.createdAt as number) ?? Date.now(),
  };
  const parsed = ProjectSchema.safeParse(draft);
  if (!parsed.success) throw new ProjectCreateError(describeIssues(parsed.error, draft, "the project"));
  // The reserved id BEFORE any side effect. `store.saveProject` refuses it
  // too, and that is the real guard — but it runs after `ensureRepo` has
  // already made a directory and `git init`ed it, so refusing only there
  // leaves a repo behind for a request that was never going to succeed.
  if (isGlobalProject(parsed.data.id)) {
    throw new ProjectCreateError(`"${parsed.data.id}" is reserved for the global chat`);
  }

  // A relative path resolves against the SERVER's cwd — which would quietly
  // create a repo inside the Dispatch install — and leaves a stored `repoPath`
  // that means something different every time the server's cwd changes. Checked
  // for EVERY create, not just `initRepo`: the Add project form always sends an
  // absolute path, but `project_create` takes whatever a model typed, and
  // `initRepo: false` used to persist "projects/rea" as-is.
  if (!isAbsolute(parsed.data.repoPath)) {
    throw new ProjectCreateError(`could not create ${parsed.data.repoPath}: repo path must be absolute`);
  }

  if (body.initRepo === true) {
    try {
      await ensureRepo(deps.git, parsed.data.repoPath, parsed.data.defaultBranch || "main");
    } catch (err) {
      throw new ProjectCreateError(
        `could not create ${parsed.data.repoPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Record the trunk when the caller didn't name one. Every reader falls back
  // to a literal "main" on an unset `defaultBranch`, so adopting a checkout
  // whose trunk is `master` silently pointed diffs, PR bases and trunk-sync at
  // a branch that doesn't exist. A repo we just initialised is on `main`
  // (`ensureRepo` passes it to `git init -b`); an adopted one says what HEAD is.
  if (!parsed.data.defaultBranch) {
    const detected = enclosingRepoRoot(parsed.data.repoPath)
      ? await deps.git.currentBranch?.(parsed.data.repoPath).catch(() => undefined)
      : undefined;
    parsed.data.defaultBranch = detected || "main";
  }

  const saved = await deps.store.saveProject(parsed.data);
  deps.bus.publish({ type: "project-update", project: saved });
  // Auto-scaffold a config dir for the new project from its `.data` record, so
  // a created project gets its source-of-truth folder without a separate step.
  // WHERE that lands is `resolvePlacementDir`'s call. Best-effort: never fails
  // the create, and a no-op when a config dir is already present.
  await deps.projectConfigArchive.scaffold(saved.id).catch(log.swallow("project config not scaffolded", { projectId: saved.id }));
  return saved;
}
