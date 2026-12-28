/**
 * WorkflowRunWatcher — says when a GitHub Actions run starts, moves or finishes.
 *
 * The `workflow-update` event had a schema, a client handler and a place in the
 * plugin API for months, and nothing ever sent it: the one method that did had no
 * caller. So a run on the Actions panel said "in progress" until somebody pressed
 * Refresh.
 *
 * GitHub has no push for this without a public webhook URL, so it is a poll. What
 * keeps that cheap is that a repo is only polled while there is something to see:
 *
 *   - a list somebody just read has a run in it that is not finished ({@link seen}),
 *   - Dispatch just started, re-ran or cancelled a run ({@link expect}), or
 *   - a tracked PR has checks running, or was just merged (off the bus). That is
 *     how a run started by a push gets noticed with no panel open.
 *
 * Once every run it knows of is finished, it forgets the repo.
 */
import type { PrRecord, WorkflowRun } from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import { logger } from "../log.js";
import type { GitHubService } from "./github.js";
import { drainWithin } from "./sweep-timer.js";

const log = logger("workflow-runs");

/** Between two looks at a repo with something running. One `gh run list` each. */
export const RUN_POLL_MS = 15_000;
/** The same, once nothing has changed for {@link SLOW_AFTER_MS}, or while `gh` is failing. */
export const RUN_SLOW_POLL_MS = 60_000;
/** The first look after something was started: GitHub takes a moment to list it. */
export const RUN_FIRST_LOOK_MS = 3_000;
/** How long to keep looking for a run that was started and is not listed yet. */
export const RUN_EXPECT_MS = 60_000;
const SLOW_AFTER_MS = 10 * 60_000;
/** A run waiting for an approval can wait for 30 days, and a dead repo fails for ever. */
const GIVE_UP_AFTER_MS = 6 * 60 * 60_000;
/** A PR merged longer ago than this has started whatever it was going to start. */
const JUST_MERGED_MS = 5 * 60_000;
/**
 * How long a finished run is remembered. `/workflows/status` reads one workflow
 * at a time, so its answer can be a minute old when it gets here, and without this
 * it said a run was going again after everybody was told it had finished.
 */
const REMEMBER_MS = 5 * 60_000;
/** Enough that a run in progress is rarely pushed off the list by newer ones. */
const LIST_LIMIT = 50;

/** What was last heard about one run. */
interface Known {
  /** See {@link stateOf}. */
  state: string;
  live: boolean;
  updatedAt: number;
}

interface Watched {
  repo: string;
  /** Two projects can be two folders of one repo; each hears about its runs. */
  projects: Set<string>;
  known: Map<number, Known>;
  /** Runs to ask for by id until `expectUntil`, wherever they are in the list. */
  wanted: Set<number>;
  since: number;
  /** Look until then even with nothing running. */
  expectUntil: number;
  changedAt: number;
  failing: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** When `timer` fires, so an earlier look can replace a later one. */
  dueAt: number;
}

export interface WorkflowRunWatcherOptions {
  bus: EventBus;
  github: Pick<GitHubService, "listRuns" | "getRun">;
  now?: () => number;
}

const isLive = (run: WorkflowRun): boolean => run.status !== "completed";

/**
 * What has to change for a run to be news. `updatedAt` counts only for a finished
 * run: GitHub moves it all through a run, and a re-run that failed again between
 * two looks differs in nothing else.
 */
const stateOf = (run: WorkflowRun): string =>
  isLive(run) ? run.status : `${run.status} ${run.conclusion ?? ""} ${run.updatedAt ?? ""}`;

export class WorkflowRunWatcher {
  private readonly bus: EventBus;
  private readonly github: WorkflowRunWatcherOptions["github"];
  private readonly now: () => number;
  private readonly repos = new Map<string, Watched>();
  /** `repo#id` of runs that finished lately, and the reading that said so. */
  private readonly finished = new Map<string, { updatedAt: number; at: number }>();
  private readonly inFlight = new Set<Promise<void>>();
  private off?: () => void;

  constructor(opts: WorkflowRunWatcherOptions) {
    this.bus = opts.bus;
    this.github = opts.github;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    this.off ??= this.bus.on("pr-record-update", ({ record }) => this.onPr(record));
  }

  dispose(): void {
    this.off?.();
    this.off = undefined;
    for (const w of this.repos.values()) clearTimeout(w.timer);
    this.repos.clear();
    this.finished.clear();
  }

  /** Let a look in flight finish, for a bounded time. */
  drain(): Promise<void> {
    return drainWithin(this.inFlight.size ? Promise.allSettled(this.inFlight) : undefined, "workflow runs");
  }

  /**
   * Something was just started, re-run or cancelled in this repo. `runIds` are
   * the runs, where the caller has them: a re-run keeps its place in the list, and
   * that can be far below what a look reads.
   */
  expect(projectId: string, repo: string, runIds: readonly number[] = []): void {
    if (!this.off) return;
    const w = this.watch(projectId, repo);
    for (const id of runIds) w.wanted.add(id);
    w.expectUntil = this.now() + RUN_EXPECT_MS;
    this.lookIn(w, RUN_FIRST_LOOK_MS);
  }

  /** Somebody read these runs. If one is still going, follow it to its end. */
  seen(projectId: string, repo: string, runs: readonly WorkflowRun[]): void {
    if (!this.off || (!this.repos.has(repo) && !runs.some((r) => isLive(r) && !this.isOld(repo, r)))) return;
    const w = this.watch(projectId, repo);
    this.take(w, runs);
    this.lookIn(w, RUN_POLL_MS);
  }

  private onPr(pr: PrRecord): void {
    if (!pr.projectId) return;
    const running = pr.state === "open" && pr.checks.some((c) => c.status !== "completed");
    const merged = pr.state === "merged" && pr.mergedAt !== undefined
      && this.now() - Date.parse(pr.mergedAt) < JUST_MERGED_MS;
    if (running || merged) this.expect(pr.projectId, pr.repo);
  }

  /** Whether we have heard later news of this run than `run` is. */
  private isOld(repo: string, run: WorkflowRun): boolean {
    const heard = Math.max(
      this.repos.get(repo)?.known.get(run.id)?.updatedAt ?? 0,
      this.finished.get(`${repo}#${run.id}`)?.updatedAt ?? 0,
    );
    return Date.parse(run.updatedAt ?? "") < heard;
  }

  private watch(projectId: string, repo: string): Watched {
    let w = this.repos.get(repo);
    if (!w) {
      const now = this.now();
      w = {
        repo, projects: new Set(), known: new Map(), wanted: new Set(), since: now, expectUntil: 0, changedAt: now, failing: false, dueAt: Infinity,
      };
      this.repos.set(repo, w);
    }
    w.projects.add(projectId);
    return w;
  }

  /** Look again in `ms`, or sooner if a look is already due before that. */
  private lookIn(w: Watched, ms: number): void {
    const at = this.now() + ms;
    if (w.timer && w.dueAt <= at) return;
    clearTimeout(w.timer);
    w.dueAt = at;
    w.timer = setTimeout(() => {
      w.timer = undefined;
      const look = this.look(w).finally(() => this.inFlight.delete(look));
      this.inFlight.add(look);
    }, ms);
    w.timer.unref?.();
  }

  /** One look at a repo. Never rejects. */
  private async look(w: Watched): Promise<void> {
    try {
      const runs = await this.github.listRuns(w.repo, undefined, { limit: LIST_LIMIT });
      this.take(w, runs);
      const listed = new Set(runs.map((r) => r.id));
      if (this.now() >= w.expectUntil) w.wanted.clear();
      const byName = new Set(w.wanted);
      // Pushed off the list by newer runs. One that is finished needs no more
      // looks; one that is not has to be asked for by name, or it would be
      // "in progress" for ever.
      for (const [id, { live }] of w.known) {
        if (live) byName.add(id);
        else if (!listed.has(id)) w.known.delete(id);
      }
      for (const id of byName) {
        if (listed.has(id)) continue;
        const run = await this.github.getRun(w.repo, id);
        if (run) this.take(w, [run]);
      }
      w.failing = false;
    } catch (err) {
      w.failing = true;
      log.swallow("workflow runs could not be read", { repo: w.repo }, { every: 10 * 60_000, key: w.repo })(err);
    }
    // Disposed, or forgotten, while `gh` was answering.
    if (this.repos.get(w.repo) !== w) return;
    const now = this.now();
    const quiet = now - w.changedAt;
    const expecting = now < w.expectUntil;
    const running = [...w.known.values()].some((r) => r.live);
    if (!expecting && (!running || quiet > GIVE_UP_AFTER_MS)) {
      clearTimeout(w.timer);
      this.repos.delete(w.repo);
      return;
    }
    this.lookIn(w, w.failing || (!expecting && quiet > SLOW_AFTER_MS) ? RUN_SLOW_POLL_MS : RUN_POLL_MS);
  }

  /** Remember these runs and announce the ones that are news, oldest first. */
  private take(w: Watched, runs: readonly WorkflowRun[]): void {
    // An answer that came in after dispose() has nobody left to tell.
    if (this.repos.get(w.repo) !== w) return;
    const now = this.now();
    for (const [key, { at }] of this.finished) if (now - at > REMEMBER_MS) this.finished.delete(key);
    for (const run of [...runs].reverse()) {
      if (this.isOld(w.repo, run)) continue;
      const state = stateOf(run);
      const before = w.known.get(run.id);
      const updatedAt = Date.parse(run.updatedAt ?? "") || 0;
      w.known.set(run.id, { state, live: isLive(run), updatedAt });
      // A run met for the first time is news if it is going, or if it finished
      // since we began to look. The rest of the list is history.
      const news = before
        ? before.state !== state
        : isLive(run) || Date.parse(run.updatedAt ?? "") >= w.since - RUN_EXPECT_MS;
      if (!news) continue;
      w.changedAt = now;
      if (!isLive(run)) this.finished.set(`${w.repo}#${run.id}`, { updatedAt, at: now });
      for (const projectId of w.projects) this.bus.publish({ type: "workflow-update", projectId, run });
    }
  }
}
