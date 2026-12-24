/**
 * What chats used, and what each account has left. Two steps, because the
 * ledger is built early (the broker records into it from its first turn) and
 * the limit readings on top of it are not needed until later.
 */
import type { ServiceOverrides, Services } from "../container.js";
import { LimitLedger } from "../limit-ledger.js";
import { LimitSampler } from "../limit-sampler.js";
import { MetricsBackfill } from "../metrics-backfill.js";
import { MetricsReader } from "../metrics-reader.js";
import { TokenBackfill } from "../metrics-tokens-backfill.js";
import { TokenLedger } from "../metrics-tokens.js";
import { MetricsService } from "../metrics.js";
import { snapshotOfLimits } from "../usage-read.js";

export function wireUsageLedger({ store, overrides }: Pick<Services, "store"> & {
  overrides: Pick<ServiceOverrides, "metrics" | "metricsBackfill" | "tokens">;
}): Pick<Services, "metrics" | "metricsBackfill" | "tokens"> & { tokenBackfill: TokenBackfill } {
  // The usage ledger. Constructed before the broker because the broker RECORDS
  // into it; per-instance (it lives in `.data`, never the shared `config/`) for
  // the same reason `runners.json` is — two processes writing one SQLite file
  // over a shared/network path is a corruption story nobody needs.
  const metrics = overrides.metrics ?? new MetricsService({ db: store.stateDb });
  const metricsBackfill =
    overrides.metricsBackfill ?? new MetricsBackfill({ store, metrics });
  const tokens = overrides.tokens ?? new TokenLedger(store.stateDb);
  const tokenBackfill = new TokenBackfill({ store, metrics, tokens });
  return { metrics, metricsBackfill, tokens, tokenBackfill };
}

/** Also has `tokens` nudge the sampler after a turn that spent from an account. */
export function wireUsageLimits(
  { store, bus, harnesses, metrics, tokens, overrides }: Pick<Services, "store" | "bus" | "harnesses" | "metrics" | "tokens"> & {
    overrides: Pick<ServiceOverrides, "metricsWorker">;
  },
): Pick<Services, "limits" | "limitSampler" | "metricsReader"> {
  // Limit history, and the header meter's live feed. Every provider that
  // declares `usageLimits` is read on one adaptive schedule through
  // `Harness.readLimits`, and each good read fans out to every tab as
  // `usage-update` — one read per account, however many tabs are open. There
  // is no Claude poller here any more: it is the Claude harness's own, so an
  // install that never uses Claude never calls Anthropic (#425).
  const limits = new LimitLedger(store.stateDb);
  const limitSampler = new LimitSampler({
    ledger: limits,
    harnesses,
    settings: () => store.getSettings(),
    onRead: (sub, read) => bus.publish({ type: "usage-update", usage: snapshotOfLimits(sub, read) }),
  });
  // A turn that just spent from an account is the best reason to look at that
  // account's windows again; the sampler's floor keeps it to one read per
  // five minutes however many turns run.
  tokens.onRecord = (lines) => {
    for (const id of new Set(lines.map((l) => l.subscriptionId))) limitSampler.nudge(id);
  };
  const metricsReader = new MetricsReader({
    db: store.stateDb,
    metrics,
    tokens,
    limits,
    useWorker: overrides.metricsWorker ?? !process.env.VITEST,
  });
  return { limits, limitSampler, metricsReader };
}
