/**
 * ProjectPulseService: the last month of one project's trunk, for its Home page.
 *
 * WHAT IT COSTS. Walking 30 days of this repo with `--numstat` takes 3 to 5 seconds
 * here, because git diffs every commit to count its lines. Asking which commit a branch
 * is at takes 70 ms, and the walk from there to the new tip 150 ms. So the walk happens
 * once per project and run of the server, and after that only what is new is read.
 *
 * Nothing runs unless somebody asks: no timer, and no warming at boot, where every
 * project's walk would compete with what a start already has to do. The page paints
 * without waiting for this, and keeps its last answer.
 */
import {
  GROWTH_GENERATED_KEY,
  HOME_WINDOW_MS,
  HomeWindowSchema,
  classifyPath,
  type Project,
  type ProjectPulse,
  type PulseArea,
  type HomeWindow,
  type PulseCommit,
  type PulsePr,
} from "@dispatch/shared";
import { execBinary } from "./exec-binary.js";
import { GitCommandError } from "./git-errors.js";
import { GIT_ENV, HEADER, parseNumstatLine } from "./growth.js";
import type { PrRegistry } from "./pr-registry.js";
import { pulseAreas, type TouchedFile } from "./project-pulse-areas.js";

/** The widest window the page offers. */
const WINDOW_MS = Math.max(...Object.values(HOME_WINDOW_MS));

interface Walk {
  repoPath: string;
  tip: string;
  commits: PulseCommit[];
  files: TouchedFile[];
}

/** `git log --numstat` with growth's header, as commits and the files in them. */
export function readLog(out: string): Pick<Walk, "commits" | "files"> {
  const commits: PulseCommit[] = [];
  const files: TouchedFile[] = [];
  let commit: PulseCommit | undefined;
  for (const line of out.split("\n")) {
    if (line.charCodeAt(0) === 0) {
      const [sha = "", ct = "0", author = "", ...subject] = line.slice(1).split("\t");
      commit = { sha, ts: Number(ct) * 1000, author, subject: subject.join("\t"), additions: 0, deletions: 0, files: 0 };
      commits.push(commit);
      continue;
    }
    const entry = parseNumstatLine(line);
    // A lockfile is the largest change in most repos and the least interesting.
    if (!entry || !commit || classifyPath(entry.path) === GROWTH_GENERATED_KEY) continue;
    commit.additions += entry.additions;
    commit.deletions += entry.deletions;
    commit.files += 1;
    files.push({ path: entry.path, additions: entry.additions, deletions: entry.deletions, sha: commit.sha, ts: commit.ts });
  }
  return { commits, files };
}

export class ProjectPulseService {
  private readonly walks = new Map<string, Walk>();
  /** So that two windows opening at once share one walk. */
  private readonly inFlight = new Map<string, Promise<ProjectPulse>>();

  constructor(
    private readonly deps: {
      prs: Pick<PrRegistry, "list">;
      now?: () => number;
    },
  ) {}

  read(project: Project): Promise<ProjectPulse> {
    const key = `${project.id} ${project.repoPath}`;
    let running = this.inFlight.get(key);
    if (!running) {
      running = this.compute(project).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, running);
    }
    return running;
  }

  private async compute(project: Project): Promise<ProjectPulse> {
    const now = this.deps.now?.() ?? Date.now();
    const from = now - WINDOW_MS;
    const tip = await this.tip(project);
    const prs = await this.pullRequests(project.id, tip?.name, from);
    const walk = tip ? await this.walk(project, tip.sha, from) : undefined;
    const files = walk?.files ?? [];
    return {
      projectId: project.id,
      ref: tip?.name ?? null,
      commits: walk?.commits ?? [],
      prs,
      areas: Object.fromEntries(
        HomeWindowSchema.options.map((w) => [w, pulseAreas(files.filter((f) => f.ts >= now - HOME_WINDOW_MS[w]))]),
      ) as Record<HomeWindow, PulseArea[]>,
      computedAt: now,
    };
  }

  private async git(repoPath: string, args: string[]) {
    const r = await execBinary("git", args, {
      cwd: repoPath, env: GIT_ENV, reject: false, windowsHide: true, timeout: 60_000,
    });
    // No exit code: it never ran, or ran out of time.
    return { exitCode: r.exitCode ?? -1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  }

  /** {@link git}, for a command whose failure is not an answer. */
  private async must(repoPath: string, args: string[]): Promise<string> {
    const r = await this.git(repoPath, args);
    if (r.exitCode !== 0) throw new GitCommandError([args.find((a) => /^[a-z]/.test(a) && !a.includes("=")) ?? "git"], r);
    return r.stdout;
  }

  /**
   * The newest commit of the trunk, here or on origin.
   *
   * Here only while that has all of origin's: somebody commits to the trunk and pushes
   * later. A checkout is behind origin until the sync after a merge has run, and where
   * each has commits of its own, the newer of the two can be one local commit without
   * any of the pull requests that were never pulled.
   */
  private async tip(project: Project): Promise<{ sha: string; name: string } | null> {
    const trunk = project.defaultBranch ?? "main";
    const refs = await this.must(project.repoPath, [
      "for-each-ref",
      "--format=%(objectname)",
      `refs/heads/${trunk}`,
      `refs/remotes/origin/${trunk}`,
    ]);
    // In the order of their names, so the local one is first where there are both.
    const [local, origin = local] = refs.split("\n").map((l) => l.trim()).filter(Boolean);
    if (local && origin) {
      const ahead =
        local === origin || (await this.git(project.repoPath, ["merge-base", "--is-ancestor", origin, local])).exitCode === 0;
      return { sha: ahead ? local : origin, name: trunk };
    }
    // No such branch: a repo whose trunk has another name than the project says.
    const head = await this.git(project.repoPath, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (head.exitCode !== 0) return null;
    const name = await this.must(project.repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return { sha: head.stdout.trim(), name: name.trim() };
  }

  private async walk({ id, repoPath }: Project, tip: string, from: number): Promise<Walk> {
    const before = this.walks.get(id);
    const known = before?.repoPath === repoPath ? before : undefined;
    let walk = known;
    if (known?.tip !== tip) {
      const extends_ = known && (await this.continues(repoPath, known.tip, tip));
      const fresh = await this.log(repoPath, extends_ ? `${known.tip}..${tip}` : tip, from);
      walk = {
        repoPath,
        tip,
        commits: extends_ ? [...fresh.commits, ...known.commits] : fresh.commits,
        files: extends_ ? [...fresh.files, ...known.files] : fresh.files,
      };
    }
    const kept: Walk = {
      ...walk!,
      commits: walk!.commits.filter((c) => c.ts >= from),
      files: walk!.files.filter((f) => f.ts >= from),
    };
    this.walks.set(id, kept);
    return kept;
  }

  /**
   * Whether the trunk went from `known` to `tip` by adding to it.
   *
   * Being an ancestor is not enough. A local trunk with a commit of its own that pulls
   * origin's has what it pulled as the second parent of a merge: that merge's lines ARE
   * the commits already known, and keeping those too would count them twice. After a
   * rebase or a reset, `known` is not behind the new tip at all.
   */
  private async continues(repoPath: string, known: string, tip: string): Promise<boolean> {
    const { exitCode, stdout } = await this.git(repoPath, ["rev-list", "--first-parent", "--parents", `${known}..${tip}`]);
    const oldest = stdout.trim().split("\n").at(-1)!;
    return exitCode === 0 && oldest.split(" ")[1] === known;
  }

  private async log(repoPath: string, range: string, from: number) {
    const log = await this.must(repoPath, [
      "-c",
      "core.quotePath=false",
      "log",
      // See growth.ts: the chain of states the trunk was in, a merge being what it landed.
      "--first-parent",
      "--diff-merges=first-parent",
      `--since=${new Date(from).toISOString()}`,
      "--numstat",
      `--format=${HEADER}`,
      // A project can be one directory of a monorepo, and then the rest is not its history.
      "--relative",
      range,
      "--",
      ".",
    ]);
    return readLog(log);
  }

  /** The open ones, and those that merged into the trunk: a stacked one that merged into another branch landed nothing. */
  private async pullRequests(projectId: string, trunk: string | undefined, from: number): Promise<PulsePr[]> {
    const records = await this.deps.prs.list({ scope: "project", projectId });
    return records
      .flatMap((r) => {
        const openedAt = Date.parse(r.createdAt ?? "");
        if (Number.isNaN(openedAt)) return [];
        const pr: PulsePr = { key: r.key, number: r.number, title: r.title, url: r.url, openedAt, chatId: r.chatId };
        if (r.state === "open") return [pr];
        // Rows from before the base was recorded have none, and nearly all of those went to the trunk.
        if (r.baseBranch && trunk && r.baseBranch !== trunk) return [];
        const mergedAt = Date.parse(r.mergedAt ?? "");
        return r.state === "merged" && mergedAt >= from ? [{ ...pr, mergedAt }] : [];
      })
      .sort((a, b) => (a.mergedAt ?? Infinity) - (b.mergedAt ?? Infinity) || a.openedAt - b.openedAt);
  }
}
