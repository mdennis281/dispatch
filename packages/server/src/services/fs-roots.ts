/** Where a folder picker starts: home, the usual projects folder, and every project and worktree. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep as pathSep } from "node:path";
import { realProjects, type Project } from "@dispatch/shared";
import { readFault } from "../store/read-fault.js";
import type { Services } from "./container.js";
import { fwd } from "./fs-explorer.js";

/**
 * Where this human keeps their projects.
 *
 * The honest answer is "wherever the existing ones are": if every project sits
 * under `C:/Users/me/projects`, that's the root, and the form can offer a path
 * the moment you type a name. Only when there's nothing to learn from does it
 * fall back to a convention (`~/projects` if it exists, else `~`).
 */
export function inferProjectsRoot(projects: Project[], home: string): string {
  const counts = new Map<string, number>();
  for (const p of projects) {
    if (!p.repoPath) continue;
    const parent = dirname(resolve(p.repoPath));
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [parent, n] of counts) {
    // Ties go to the first-seen parent, which is stable across calls because
    // project order is stable — a root that flips between reloads would move
    // the path out from under someone mid-type.
    if (n > bestCount) {
      best = parent;
      bestCount = n;
    }
  }
  if (best) return fwd(best);
  const conventional = join(home, "projects");
  return fwd(existsSync(conventional) ? conventional : home);
}

/**
 * `quick` leaves the worktrees out. Listing them runs git in every project,
 * which takes seconds on a machine with a few busy repos, and a picker needs
 * only the home folder and the path rules before it can open anywhere.
 */
export async function fsRoots(
  { store, worktrees, fsExplorer }: Pick<Services, "store" | "worktrees" | "fsExplorer">,
  { quick = false }: { quick?: boolean } = {},
) {
  const home = homedir();
  // Real repos only: the pseudo-project's dir is an empty scratch folder,
  // which is noise in a file picker and has no worktrees to list.
  const projects = realProjects(await store.listProjects().catch(readFault("project list", {}, [] as Project[])));
  // Worktrees are best-effort: they cost a `git worktree list` per project,
  // and a picker that fails to open because one repo is mid-rebase would be a
  // bad trade for a few extra shortcuts.
  const trees: Array<{ path: string; branch?: string; projectId?: string }> = quick
    ? []
    : await worktrees.listAll(projects).catch(() => []);
  const nameOf = new Map(projects.map((p) => [p.id, p.name]));
  return {
    home: fwd(home),
    projectsRoot: inferProjectsRoot(projects, home),
    sep: pathSep,
    // The client needs this to compute breadcrumbs and parents without a
    // round trip, and it is the SERVER's platform — the browser's is
    // irrelevant to a disk it can't see.
    platform: fsExplorer.pathPlatform,
    roots: await fsExplorer.roots({
      projects: projects
        .filter((p) => p.repoPath)
        .map((p) => ({ id: p.id, name: p.name, repoPath: p.repoPath })),
      worktrees: trees.map((w) => ({
        path: w.path,
        branch: w.branch,
        projectName: w.projectId ? nameOf.get(w.projectId) : undefined,
      })),
    }),
  };
}
