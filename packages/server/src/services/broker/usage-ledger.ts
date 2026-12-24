/**
 * What a chat used and what it cost: one ledger row per tool, instruction and
 * memory, one span per stretch of activity, and each finished turn's tokens and
 * price. Owns the baselines a provider's session-cumulative totals are measured
 * against ({@link UsageBaseline}).
 */
import { tokenTotal, type Chat, type MetricEvent, type TokenFigures } from "@dispatch/shared";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import type { SpanOpen, SpanSink } from "../metrics-activity.js";
import type { TokenLedger, TokenLine } from "../metrics-tokens.js";
import type { MetricsService } from "../metrics.js";
import type { LiveSession } from "./live-session.js";

const log = logger("broker");

/**
 * The running totals the next turn is measured against. Held on the session as
 * `usageBaseline`; only {@link UsageLedger} reads or writes what is inside.
 */
export interface UsageBaseline {
  /**
   * The provider's session-cumulative `total_cost_usd` as of the last result —
   * the baseline the next turn's own cost is measured against (see
   * {@link UsageLedger.turnCost}). Seeded from the chat record, which is where
   * it survives a restart.
   */
  lastCostUsd?: number;
  /**
   * This chat was already running before the baseline was ever recorded, so its
   * first result here has nothing to subtract from and no way to guess.
   */
  costBaselineUnknown?: boolean;
  /**
   * {@link lastCostUsd}'s twin for Claude's per-model `modelUsage`, which is
   * session-cumulative in exactly the same way. See {@link UsageLedger.bookTokens}.
   */
  lastModelUsage?: Record<string, TokenFigures>;
  /** {@link costBaselineUnknown}'s twin: no baseline to diff the first result against. */
  tokenBaselineUnknown?: boolean;
}

/** A session's baseline as its chat record left it. */
export function restoreUsageBaseline(
  chat: Pick<Chat, "sessionId" | "costBaselineUsd" | "tokenBaseline">,
): UsageBaseline {
  return {
    // Only alongside a live `sessionId`: a baseline outliving the session it
    // measured (a `/clear` retires the thread) would be subtracted from a
    // fresh session's total, understating its first turn.
    lastCostUsd: chat.sessionId ? chat.costBaselineUsd : undefined,
    // A chat that already had a session before the baseline was recorded has
    // nothing to subtract from. See {@link UsageLedger.turnCost}.
    costBaselineUnknown: Boolean(chat.sessionId) && chat.costBaselineUsd === undefined,
    lastModelUsage: chat.sessionId ? chat.tokenBaseline : undefined,
    tokenBaselineUnknown: Boolean(chat.sessionId) && chat.tokenBaseline === undefined,
  };
}

export interface UsageLedgerDeps {
  store: Pick<Store, "patchChat">;
  metrics: Pick<MetricsService, "record" | "openSpan" | "closeSpan"> | undefined;
  tokens: Pick<TokenLedger, "record"> | undefined;
  /** The live sessions, looked up by id. */
  sessions: { get(chatId: string): LiveSession | undefined };
  now: () => number;
}

export class UsageLedger {
  private readonly store: UsageLedgerDeps["store"];
  private readonly metrics: UsageLedgerDeps["metrics"];
  private readonly tokens: UsageLedgerDeps["tokens"];
  private readonly sessions: UsageLedgerDeps["sessions"];
  private readonly now: UsageLedgerDeps["now"];

  constructor(deps: UsageLedgerDeps) {
    this.store = deps.store;
    this.metrics = deps.metrics;
    this.tokens = deps.tokens;
    this.sessions = deps.sessions;
    this.now = deps.now;
  }

  /**
   * Stamp one ledger row with WHO and WHERE, from the live session.
   *
   * The session is the only place that knows all of it — the chat's agent, the
   * model the runtime actually reported at `init`, the runtime itself and the
   * turn index — which is why recording happens HERE rather than off the bus.
   * A bus subscriber would have to re-read the chat record per event and would
   * still get the CURRENT agent rather than the one that made the call.
   *
   * Never throws and never awaits: `record()` buffers. Telemetry is not allowed
   * to be a reason a turn fails or slows down.
   */
  recordUse(
    session: LiveSession,
    row: {
      category: MetricEvent["category"];
      identifier: string;
      detail?: string;
      subagent?: string;
      toolUseId?: string;
      ok?: boolean;
    },
  ): void {
    if (!this.metrics) return;
    try {
      this.metrics.record({
        ...row,
        projectId: session.projectId,
        chatId: session.chatId,
        agent: session.agentId,
        model: session.model,
        harness: session.harnessKind,
        turn: session.turn,
      });
    } catch {
      /* a broken ledger must never break a turn */
    }
  }

  /**
   * Where {@link ActivityTracker}'s spans go.
   *
   * Looks the session up by id rather than closing over the object, because the
   * tracker is built as part of building that object. Every span is stamped with
   * the session's coordinates HERE, so the tracker itself never has to know what
   * a project or a harness is.
   */
  activitySink(chatId: string): SpanSink {
    return {
      now: () => this.now(),
      open: (span: SpanOpen) => this.openActivitySpan(chatId, span),
      close: (key, at, extra) => {
        if (!key) return;
        try {
          this.metrics?.closeSpan(key, at, extra);
        } catch {
          /* a broken ledger must never break a turn */
        }
      },
    };
  }

  /** Stamp a tracker span with its session's coordinates and record it. */
  private openActivitySpan(chatId: string, span: SpanOpen): string {
    const session = this.sessions.get(chatId);
    if (!this.metrics || !session) return "";
    try {
      return this.metrics.openSpan({
        state: span.state,
        identifier: span.identifier,
        // "" is the main loop; the column is NULL for it, matching the ledger's
        // convention that an absent value reads back as "".
        runId: span.runId || undefined,
        subagent: span.subagent,
        detail: span.detail,
        startTs: span.startTs,
        toolUseId: span.toolUseId,
        projectId: session.projectId,
        chatId: session.chatId,
        agent: session.agentId,
        model: session.model,
        harness: session.harnessKind,
        turn: session.turn,
      });
    } catch {
      /* a broken ledger must never break a turn */
      return "";
    }
  }

  /** The native session is gone, and the next one counts from zero. The caller clears the chat record. */
  resetBaseline(session: LiveSession): void {
    session.usageBaseline = { costBaselineUnknown: false, tokenBaselineUnknown: false };
  }

  /**
   * This turn's cost, from the provider's SESSION-CUMULATIVE `total_cost_usd`.
   *
   * The transcript's turn footer prints it beside per-turn numbers (steps,
   * duration), where a running total reads as the price of the turn you just
   * watched — off by the whole chat. A restarted harness restarts the provider's
   * counter, so a FALL is a new baseline, not a refund.
   *
   * Returns undefined — "not known" — rather than a guess for the one turn that
   * cannot be measured: the first result of a chat that was already running
   * before the baseline was ever recorded. The footer then shows the running
   * total, labelled as one, which is the honest answer.
   *
   * Mutates the baseline: call it exactly once per emitted result.
   */
  turnCost(session: LiveSession, total: number | undefined): number | undefined {
    if (typeof total !== "number") return undefined;
    const last = session.usageBaseline.lastCostUsd;
    session.usageBaseline.lastCostUsd = total;
    // Straight to the store, deliberately not through `patchChat`: this is
    // bookkeeping no client renders, so it must not broadcast a `chat-update`
    // per turn, and it must not bump `updatedAt` — that field means the chat
    // changed, not that we wrote down a number about it.
    void this.store.patchChat(session.chatId, { costBaselineUsd: total })
      .catch(log.swallow("cost baseline persist failed", { chatId: session.chatId }));
    if (last !== undefined) return total < last ? total : total - last;
    if (session.usageBaseline.costBaselineUnknown) {
      session.usageBaseline.costBaselineUnknown = false;
      return undefined;
    }
    return total;
  }

  /**
   * Book one finished turn's tokens to the token ledger: split by model, and
   * stamped with the account the turn ACTUALLY ran on — which only this moment
   * knows, since a fallback or a manual switch moves the chat's account later.
   *
   * The per-model split comes from Claude's `modelUsage`, which is cumulative
   * over the session exactly like `total_cost_usd` and so needs the same
   * treatment as {@link turnCost}: diff against the last result, persist the
   * baseline on the chat, and treat a FALL (a restarted provider counter) as a
   * fresh start rather than a negative turn. Without the split, a turn whose
   * Explore subagent ran on Haiku would book Haiku's tokens under Opus.
   *
   * Everything else (Codex, goose, and the one unmeasurable first Claude turn
   * of a chat that predates the baseline) books its per-turn figures to the
   * session's current model at the turn's own cost.
   *
   * Mutates the baseline: call exactly once per emitted result, like `turnCost`.
   * Never throws — the ledger write swallows its own errors.
   */
  bookTokens(
    session: LiveSession,
    row: { id: string; ts: number; turn: number },
    event: {
      turnTokens?: TokenFigures;
      modelUsage?: Record<string, TokenFigures>;
      durationMs?: number;
    },
    turnCostUsd: number | undefined,
  ): void {
    let split: Record<string, TokenFigures> | undefined;
    const now = event.modelUsage;
    if (now) {
      const last = session.usageBaseline.lastModelUsage;
      session.usageBaseline.lastModelUsage = now;
      // Straight to the store, like `costBaselineUsd`: bookkeeping no client
      // renders must not broadcast a chat-update or bump `updatedAt`.
      void this.store.patchChat(session.chatId, { tokenBaseline: now })
        .catch(log.swallow("token baseline persist failed", { chatId: session.chatId }));
      if (last) {
        const fell = Object.entries(last).some(([model, was]) => {
          const is = now[model];
          return !is || tokenTotal(is) < tokenTotal(was);
        });
        split = fell ? now : diffModelUsage(now, last);
      } else if (session.usageBaseline.tokenBaselineUnknown) {
        session.usageBaseline.tokenBaselineUnknown = false;
      } else {
        split = now;
      }
    }
    if (!this.tokens) return;
    const stamp = {
      ts: row.ts,
      resultId: row.id,
      projectId: session.projectId,
      chatId: session.chatId,
      harness: session.harnessKind,
      subscriptionId: session.account?.subscriptionId ?? session.subscriptionId,
      turn: row.turn,
      durationMs: event.durationMs,
    };
    const lines: TokenLine[] = split
      ? Object.entries(split)
          .filter(([, f]) => tokenTotal(f) > 0 || (f.costUsd ?? 0) > 0)
          .map(([model, f]) => ({ ...stamp, ...f, model }))
      : event.turnTokens
        ? [{ ...stamp, ...event.turnTokens, model: session.model, costUsd: turnCostUsd }]
        : [];
    this.tokens.record(lines);
  }
}

/**
 * `now − last`, per model: one turn's share of Claude's session-cumulative
 * `modelUsage`. A model new this turn counts in full; one that spent nothing
 * this turn drops out rather than booking a row of zeros.
 */
function diffModelUsage(
  now: Record<string, TokenFigures>,
  last: Record<string, TokenFigures>,
): Record<string, TokenFigures> {
  const out: Record<string, TokenFigures> = {};
  for (const [model, is] of Object.entries(now)) {
    const was = last[model];
    const d: TokenFigures = was
      ? {
          input: Math.max(0, is.input - was.input),
          output: Math.max(0, is.output - was.output),
          cacheRead: Math.max(0, is.cacheRead - was.cacheRead),
          cacheWrite: Math.max(0, is.cacheWrite - was.cacheWrite),
          ...(is.costUsd !== undefined
            ? { costUsd: Math.max(0, is.costUsd - (was.costUsd ?? 0)) }
            : {}),
        }
      : is;
    if (tokenTotal(d) > 0 || (d.costUsd ?? 0) > 0) out[model] = d;
  }
  return out;
}
