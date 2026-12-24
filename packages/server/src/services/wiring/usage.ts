/**
 * The usage ledger, and what reads and fills it. It is built early, because
 * the broker records into it from its first turn.
 */
import type { ServiceOverrides, Services } from "../container.js";
import { MetricsBackfill } from "../metrics-backfill.js";
import { TokenBackfill } from "../metrics-tokens-backfill.js";
import { TokenLedger } from "../metrics-tokens.js";
import { MetricsService } from "../metrics.js";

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
