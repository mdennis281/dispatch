/**
 * What the manager tool modules share: the definition shape, the `tool` builder,
 * the cancellation signals every blocking tool listens on, and the "a new message
 * ended this wait" result.
 *
 * Its own module rather than exports of manager-mcp.ts, for the reason
 * tool-result.ts is: manager-mcp.ts imports every tool module, so a tool module
 * importing a VALUE back from it is a load-order cycle. Import types from
 * manager-mcp.ts, values from here.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import type { ChatStatus } from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * One manager tool, before it is registered on any server: what the catalog
 * reads (`name`/`description`/`inputSchema`) and what a server calls
 * (`handler`).
 *
 * Ours, not the Claude Agent SDK's `SdkMcpToolDefinition`, though the shape is
 * deliberately the same. These tools are served to EVERY provider — Codex and
 * goose dial them over HTTP — and building them with the Claude SDK's `tool()`
 * meant Dispatch could not load its own toolbox without Claude installed (#422).
 * Args are typed the way that SDK typed them (every key present, optional ones
 * as `T | undefined`) so none of the handlers below had to change.
 */
export interface ManagerToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  inputSchema: Shape;
  /** `extra` is the MCP SDK's `RequestHandlerExtra`; only its `signal` is read. */
  handler: (args: ManagerToolArgs<Shape>, extra: unknown) => Promise<CallToolResult>;
}

export type ManagerToolArgs<Shape extends z.ZodRawShape> = {
  [K in keyof Shape]: z.output<Shape[K]>;
};

export function tool<Shape extends z.ZodRawShape>(
  name: string,
  description: string,
  inputSchema: Shape,
  handler: ManagerToolDefinition<Shape>["handler"],
): ManagerToolDefinition<Shape> {
  return { name, description, inputSchema, handler };
}

/** Broker states that end `wait_for_chat` (the target turn/session is at rest). */
export const TERMINAL_STATES: ReadonlySet<ChatStatus> = new Set<ChatStatus>([
  "idle",
  "done",
  "error",
]);

export function clampSeconds(value: unknown, cap: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.min(Math.max(n, 0), cap);
}

/** Pull an AbortSignal out of the MCP handler's `extra` arg, if present. */
export function extraSignal(extra: unknown): AbortSignal | undefined {
  const sig = (extra as { signal?: unknown } | undefined)?.signal;
  return sig instanceof AbortSignal ? sig : undefined;
}

/** One cancellation channel for both the MCP call and the owning chat session. */
export function combinedSignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal instanceof AbortSignal);
  if (present.length < 2) return present[0];
  return AbortSignal.any(present);
}

/**
 * A per-call abort that fires when a steering message lands on this chat, so a
 * blocking wait can be ended by "the human said something" as well as by the
 * session stopping. `steered` tells the tool WHICH happened — the two need
 * different words: a cancelled session gets no result at all, while a steered
 * wait must tell the agent the message is coming and the wait is unfinished.
 *
 * `dispose` MUST run once the wait settles: the listener lives on the session,
 * and a `watch_pr` loop that leaked one per call would fire every stale
 * controller on the next steer — harmless for the aborts, but a growing set of
 * dead closures for the life of the subprocess.
 */
export function steerInterrupt(ctx: ManagerMcpContext): {
  signal: AbortSignal | undefined;
  steered: () => boolean;
  dispose: () => void;
} {
  if (!ctx.onSteer) return { signal: undefined, steered: () => false, dispose: () => {} };
  const ac = new AbortController();
  const off = ctx.onSteer(() => ac.abort());
  return { signal: ac.signal, steered: () => ac.signal.aborted, dispose: off };
}

/**
 * What a wait tool returns when a steering message ended it. The message
 * itself arrives right after this result, so the agent has to be told two
 * things: read that first, and this wait did NOT reach its condition.
 */
export function steeredResult(what: string, resume: string): CallToolResult {
  return textResult(
    `${what} was interrupted by a new message from the user — it follows this result. ` +
      `Read and act on it before anything else. The wait did NOT complete: ${resume}\n` +
      JSON.stringify({ interrupted: true, done: false }),
  );
}

/**
 * Sleep `ms`, resolving `"elapsed"` on completion or `"aborted"` if any of the
 * supplied signals fires first. Every timer/listener is torn down on settle, so
 * an aborting session never strands a timer.
 */
export function sleep(
  ms: number,
  signals: (AbortSignal | undefined)[],
): Promise<"elapsed" | "aborted"> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanups: (() => void)[] = [];
    const finish = (r: "elapsed" | "aborted"): void => {
      if (settled) return;
      settled = true;
      for (const c of cleanups) c();
      resolve(r);
    };
    const timer = setTimeout(() => finish("elapsed"), ms);
    cleanups.push(() => clearTimeout(timer));
    for (const sig of signals) {
      if (!sig) continue;
      if (sig.aborted) {
        finish("aborted");
        return;
      }
      const onAbort = (): void => finish("aborted");
      sig.addEventListener("abort", onAbort);
      cleanups.push(() => sig.removeEventListener("abort", onAbort));
    }
  });
}
