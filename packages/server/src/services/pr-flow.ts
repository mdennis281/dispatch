/**
 * Measures merged PRs into the PR flow table: GitHub's milestones, plus when the
 * work began from the chat that did it.
 *
 * ONE path for history and for the PR that merged a moment ago. Both are "merged
 * PRs with no row yet", so an install that was off when a PR landed, or that
 * could not reach GitHub, catches up at its next start with no second import to
 * keep in step.
 *
 * In the BACKGROUND and well after boot. An install's history is gigabytes of
 * transcript, and the boot path already has other work waiting on that disk.
 */
import { existsSync } from "node:fs";
import { prRecordKey, type PrRecord } from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { logger } from "../log.js";
import { fetchMilestones, PR_FLOW_BATCH, type FlowGraphql, type GithubMilestones } from "./pr-flow-github.js";
import type { PrFlowLedger, PrFlowRecord } from "./pr-flow-ledger.js";
import { readFlowRows, workStarts, type FlowPr, type WorkStart } from "./pr-flow-transcript.js";

const log = logger("pr-flow");

const START_DELAY_MS = 90_000;
/** Lets a burst of merges become one request, and the chat finish writing. */
const SETTLE_MS = 20_000;
/** PRs GitHub gave no answer for are asked about again, less and less often. */
const RETRY_MS = 10 * 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

export interface PrFlowCollectorDeps {
  store: Pick<Store, "getPrRecord" | "chatOrNull" | "chatTranscriptPath">;
  bus: Pick<EventBus, "subscribe">;
  ledger: PrFlowLedger;
  graphql: FlowGraphql;
}

export class PrFlowCollector {
  private readonly queued = new Set<string>();
  /** Asked for and not answered: signed out, rate limited, or a repo that is gone. */
  private readonly unanswered = new Set<string>();
  private retryMs = RETRY_MS;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<number> | null = null;
  private off: (() => void) | null = null;
  private stopped = false;

  constructor(private readonly deps: PrFlowCollectorDeps) {}

  start(): void {
    this.off = this.deps.bus.subscribe((evt) => {
      if (evt.type !== "pr-record-update" || evt.record.state !== "merged") return;
      if (this.deps.ledger.has(evt.record.key)) return;
      this.queued.add(evt.record.key);
      this.arm(SETTLE_MS);
    });
    const boot = setTimeout(() => {
      for (const key of this.deps.ledger.unmeasured()) this.queued.add(key);
      this.arm(0);
    }, START_DELAY_MS);
    boot.unref?.();
    const off = this.off;
    this.off = () => {
      clearTimeout(boot);
      off();
    };
  }

  stop(): void {
    this.stopped = true;
    this.off?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.retry) clearTimeout(this.retry);
  }

  /** How many PRs are waiting on a retry rather than on their turn. */
  get unansweredCount(): number {
    return this.unanswered.size;
  }

  private armRetry(): void {
    if (this.retry || this.stopped || !this.unanswered.size) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      for (const key of this.unanswered) this.queued.add(key);
      this.arm(0);
    }, this.retryMs);
    this.retry.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  private arm(ms: number): void {
    if (this.timer || this.running || this.stopped || !this.queued.size) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const keys = [...this.queued];
      this.queued.clear();
      this.running = this.measure(keys)
        .then((n) => {
          if (n > 1) log.info("measured merged PRs", { prs: n });
          return n;
        })
        .catch((err: unknown) => {
          for (const key of keys) if (!this.deps.ledger.has(key)) this.unanswered.add(key);
          log.warn("measuring merged PRs failed", { prs: keys.length, err });
          return 0;
        })
        .finally(() => {
          this.running = null;
          this.arm(SETTLE_MS);
          if (this.unanswered.size) this.armRetry();
          else this.retryMs = RETRY_MS;
        });
    }, ms);
    this.timer.unref?.();
  }

  /** Measure these PRs. Returns how many were written. */
  async measure(keys: readonly string[]): Promise<number> {
    const byRepo = new Map<string, PrRecord[]>();
    for (const key of keys) {
      const pr = await this.deps.store.getPrRecord(key);
      if (!pr || pr.state !== "merged") continue;
      const list = byRepo.get(pr.repo);
      if (list) list.push(pr);
      else byRepo.set(pr.repo, [pr]);
    }
    let written = 0;
    for (const [repo, prs] of byRepo) {
      for (let i = 0; i < prs.length && !this.stopped; i += PR_FLOW_BATCH) {
        const batch = prs.slice(i, i + PR_FLOW_BATCH);
        // Per batch: one bad response must not cost every repo after it.
        const found = await fetchMilestones(this.deps.graphql, repo, batch.map((p) => p.number)).catch(
          (err: unknown) => {
            log.warn("GitHub did not answer for some merged PRs", { repo, prs: batch.length, err });
            return new Map<number, GithubMilestones | null>();
          },
        );
        for (const pr of batch) {
          if (found.has(pr.number)) this.unanswered.delete(pr.key);
          else this.unanswered.add(pr.key);
        }
        const records = await this.records(batch, found);
        if (this.stopped) return written;
        this.deps.ledger.write(records);
        written += records.length;
      }
    }
    return written;
  }

  private async records(
    batch: readonly PrRecord[],
    found: ReadonlyMap<number, GithubMilestones | null>,
  ): Promise<PrFlowRecord[]> {
    const known = batch.filter((pr) => found.has(pr.number));
    const starts = new Map<string, WorkStart>();
    for (const chatId of new Set(known.map((pr) => pr.chatId))) {
      if (!chatId || this.stopped) continue;
      const mine = known.filter((pr) => pr.chatId === chatId && found.get(pr.number));
      if (!mine.length) continue;
      try {
        for (const [key, start] of await this.startsIn(chatId, mine, found)) starts.set(key, start);
      } catch (err) {
        // The GitHub half is still worth having without it.
        log.warn("could not read a chat's transcript", { chatId, err });
      }
    }
    return known.map((pr) => {
      const gh = found.get(pr.number);
      const start = starts.get(pr.key);
      return {
        key: pr.key,
        repo: pr.repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        projectId: pr.projectId ?? null,
        chatId: pr.chatId ?? null,
        startedAt: start?.startedAt ?? null,
        editedAt: start?.editedAt ?? null,
        // Written before this work began (see `findWork`), so it says nothing
        // about when editing ended.
        committedAt:
          gh?.committedAt && gh.committedAt >= (start?.startedAt ?? 0) ? gh.committedAt : null,
        openedAt: gh?.openedAt ?? null,
        reviewedAt: gh ? firstReview(pr, gh) : null,
        readyAt: gh?.readyAt ?? null,
        mergedAt: gh?.mergedAt ?? null,
      };
    });
  }

  private async startsIn(
    chatId: string,
    prs: readonly PrRecord[],
    found: ReadonlyMap<number, GithubMilestones | null>,
  ): Promise<Map<string, WorkStart>> {
    const path = this.deps.store.chatTranscriptPath(chatId);
    if (!existsSync(path)) return new Map();
    const flow = new Map<string, FlowPr>();
    // The chat's OTHER PRs too: where this one's work begins depends on them.
    for (const ref of (await this.deps.store.chatOrNull(chatId))?.prs ?? []) {
      if (!ref.repo) continue;
      const pr = await this.deps.store.getPrRecord(prRecordKey(ref.repo, ref.number));
      const openedAt = Date.parse(pr?.createdAt ?? "");
      if (pr && openedAt > 0) flow.set(pr.key, { key: pr.key, branch: pr.branch, openedAt, mergedAt: Date.parse(pr.mergedAt ?? "") || null });
    }
    for (const pr of prs) {
      const gh = found.get(pr.number)!;
      flow.set(pr.key, {
        key: pr.key,
        branch: pr.branch,
        openedAt: gh.openedAt,
        mergedAt: gh.mergedAt,
      });
    }
    return workStarts(await readFlowRows(path), [...flow.values()]);
  }
}

/**
 * The first review, from GitHub or from Dispatch's own reviewer. The second
 * matters when that reviewer posts from the PR author's account: GitHub then
 * shows only the author commenting on their own PR.
 */
function firstReview(pr: PrRecord, gh: GithubMilestones): number | null {
  const agent = pr.reviewAgent;
  const times = [
    gh.reviewedAt,
    agent?.postedAt ?? null,
    ...(agent?.pastRounds ?? []).map((r) => r.postedAt),
  ].filter((t): t is number => t !== null && t <= gh.mergedAt);
  return times.length ? Math.min(...times) : null;
}
