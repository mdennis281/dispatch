/**
 * How full a chat's context window is: the reading pushed to the composer meter
 * as it moves, and the answer behind the meter's detail view. When to compact is
 * `context-control.ts`'s business; this only reports.
 */
import type { ContextUsage } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { LiveSession } from "./live-session.js";

type MeteredSession = Pick<
  LiveSession,
  "chatId" | "harnessSession" | "lastContextTokens" | "contextWindow" | "compactLimit"
>;

export class ContextMeter {
  constructor(private readonly bus: Pick<EventBus, "publish">) {}

  /**
   * The live context-window breakdown for a chat: total/max tokens, percentage,
   * model, and — where the runtime reports one — per-category token counts
   * (system prompt, tools, MCP tools, memory files, messages…). Powers the meter
   * dropup's detail view. Returns null when the session isn't live (never
   * started this process, or torn down).
   */
  async usage(session: MeteredSession | undefined): Promise<ContextUsage | null> {
    if (session?.harnessSession?.contextUsage) {
      // The runtime's own breakdown, where it has one — the dropup's category
      // detail. Undefined (no live process yet, a CLI too old to answer) falls
      // through to the two totals the host tracks itself.
      const u = await session.harnessSession.contextUsage().catch(() => undefined);
      if (u && u.maxTokens > 0) {
        session.contextWindow = u.maxTokens;
        const max = this.meterWindow(session, u.maxTokens);
        // `categories ?? []`: the harness contract is typed, but a plugin
        // runtime answers it at runtime and nothing parses what it returns.
        const usage = { ...u, categories: u.categories ?? [] };
        return max === u.maxTokens
          ? usage
          : { ...usage, maxTokens: max, percentage: Math.round((u.totalTokens / max) * 1000) / 10 };
      }
    }
    if (session?.harnessSession) {
      const maxTokens = await session.harnessSession.contextWindow().catch(() => undefined);
      if (maxTokens) session.contextWindow = maxTokens;
      if (!maxTokens) return null;
      // A goose/codex session has no per-category breakdown, only these two
      // totals. This used to be cast `as ContextUsage` with `categories` and
      // `percentage` simply missing, so the type promised fields that weren't
      // there: the `context_usage` MCP tool died on `usage.categories.filter`
      // ("Cannot read properties of undefined") as the FIRST call of every
      // scheduled goose run, and a small model read that error as the user
      // talking and gave up. Build the whole shape, with an honest empty list.
      const max = this.meterWindow(session, maxTokens);
      const totalTokens = session.lastContextTokens ?? 0;
      return {
        totalTokens,
        maxTokens: max,
        percentage: max > 0 ? Math.round((totalTokens / max) * 1000) / 10 : 0,
        categories: [],
      };
    }
    return null;
  }

  /**
   * The meter's denominator for a window the runtime reported: the chat's
   * compact threshold when one is in force and smaller — see `compactLimit`.
   * Display only; `session.contextWindow` keeps the runtime's true window,
   * because the spec hands it on (goose sizes its model context from it).
   */
  private meterWindow(session: MeteredSession, maxTokens: number): number {
    const limit = session.compactLimit;
    return limit && limit < maxTokens ? limit : maxTokens;
  }

  /** {@link meterWindow} of the session's current window, for a result row. */
  displayWindow(session: MeteredSession): number | undefined {
    const w = session.contextWindow;
    return w === undefined ? undefined : this.meterWindow(session, w);
  }

  /**
   * Record the main loop's context occupancy and push it the moment it moves.
   * The result row alone was not enough: it lands once per turn, so mid-turn
   * the composer meter could only read the PREVIOUS turn's row — and once the
   * transcript window trimmed that row away, the meter went blank while the
   * popover (which asks the live session) showed the right number.
   */
  noteContext(session: MeteredSession, tokens?: number, window?: number): void {
    const nextTokens = tokens ?? session.lastContextTokens;
    const nextWindow = window ?? session.contextWindow;
    if (nextTokens === session.lastContextTokens && nextWindow === session.contextWindow) return;
    session.lastContextTokens = nextTokens;
    session.contextWindow = nextWindow;
    this.bus.publish({
      type: "chat-context",
      chatId: session.chatId,
      contextTokens: nextTokens,
      contextWindow: nextWindow === undefined ? undefined : this.meterWindow(session, nextWindow),
    });
  }
}
