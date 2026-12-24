/**
 * The tools a chat paces ITSELF with: `wait`, `wait_for_chat`, and the two
 * that manage its own context window. `wait_for_chat` is served on
 * `dispatch-chat`, but it blocks and unwinds exactly as `wait` does, so the two
 * are kept side by side.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { type ChatStatus, COMPACT_FOCUS_MAX, WAIT_CAP_SECONDS } from "@dispatch/shared";
import type { BackgroundEnd } from "../terminal.js";
import { exitNoticeLine, formatDuration } from "../terminal-exit-notice.js";
import { textResult } from "./tool-result.js";
import {
  tool,
  TERMINAL_STATES,
  clampSeconds,
  extraSignal,
  steerInterrupt,
  steeredResult,
  sleep,
} from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

interface WaitForChatOutcome {
  finalState: ChatStatus | "unknown";
  timedOut: boolean;
  aborted: boolean;
}

/**
 * Resolve when `chatId` reaches a terminal broker state, its timeout fires, or a
 * signal aborts. Subscribes to `chat-status` BEFORE reading the current status
 * so a transition that lands between the two can't be missed.
 */
function waitForChatState(
  ctx: ManagerMcpContext,
  chatId: string,
  timeoutMs: number,
  signals: (AbortSignal | undefined)[],
): Promise<WaitForChatOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const cleanups: (() => void)[] = [];
    const finish = (r: WaitForChatOutcome): void => {
      if (settled) return;
      settled = true;
      for (const c of cleanups) c();
      resolve(r);
    };

    const off = ctx.bus.on("chat-status", (e) => {
      if (e.chatId !== chatId) return;
      if (TERMINAL_STATES.has(e.status)) {
        finish({ finalState: e.status, timedOut: false, aborted: false });
      }
    });
    cleanups.push(off);

    const timer = setTimeout(() => {
      finish({
        finalState: ctx.broker.getStatus(chatId) ?? "unknown",
        timedOut: true,
        aborted: false,
      });
    }, timeoutMs);
    cleanups.push(() => clearTimeout(timer));

    for (const sig of signals) {
      if (!sig) continue;
      if (sig.aborted) {
        finish({ finalState: "unknown", timedOut: false, aborted: true });
        return;
      }
      const onAbort = (): void =>
        finish({ finalState: "unknown", timedOut: false, aborted: true });
      sig.addEventListener("abort", onAbort);
      cleanups.push(() => sig.removeEventListener("abort", onAbort));
    }

    // Already at rest? Resolve now (subscribe-first guarantees no missed edge).
    const cur = ctx.broker.getStatus(chatId);
    if (cur && TERMINAL_STATES.has(cur)) {
      finish({ finalState: cur, timedOut: false, aborted: false });
    }
  });
}

export function createSessionTools(ctx: ManagerMcpContext) {
  const wait = tool(
    "wait",
    "Pause yourself before continuing, for at most `seconds` (caps at " +
      `${WAIT_CAP_SECONDS}s). ` +
      "Pass `terminal` to return EARLY, the moment that terminal's background command " +
      "ends — use it only when your very next step needs that result. Otherwise do not " +
      "wait on a background command at all: you are sent a message when it ends, so do " +
      "other work or end your turn. Never use a wait to space out polling.",
    {
      seconds: z.number().describe(`The longest to wait (0–${WAIT_CAP_SECONDS}s).`),
      terminal: z
        .string()
        .optional()
        .describe(
          "Name of one of this chat's terminals running a background command: return " +
            "as soon as it ends, with its exit code and last lines.",
        ),
      reason: z
        .string()
        .optional()
        .describe("Shown in the UI while paused, e.g. 'CI to finish'."),
    },
    async (args, extra): Promise<CallToolResult> => {
      const seconds = clampSeconds(args.seconds, WAIT_CAP_SECONDS);
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      const termName = typeof args.terminal === "string" ? args.terminal.trim() : "";

      // Checked before parking: a wait on a command that already ended (or
      // never started) would otherwise sleep its whole duration for nothing —
      // the exact waste `terminal` exists to remove.
      if (termName) {
        if (!ctx.terminals?.waitForBackground || !ctx.terminals.backgroundOf) {
          return textResult("wait({ terminal }) is not available in this session.", true);
        }
        if (!ctx.terminals.backgroundOf(termName)) {
          return textResult(
            `Terminal '${termName}' is not running a background command — it already ended, ` +
              `or never started. Read what it printed with terminal_output({ name: "${termName}" }).\n` +
              JSON.stringify({ terminal: termName, running: false }),
          );
        }
      }

      // Surface the self-imposed pause via the working/typing status header.
      ctx.bus.publish({
        type: "chat-status",
        chatId: ctx.chatId,
        status: "running",
        activity: {
          state: "tool",
          label: `waiting ${seconds}s${termName ? ` or until ${termName} exits` : ""}${reason ? `: ${reason}` : ""}`,
          toolName: "wait",
        },
      });

      const steer = steerInterrupt(ctx);
      // The command ending is one more way out of the sleep, alongside the
      // session's abort and a steer — the same `sleep` sees all of them.
      const stopWatching = new AbortController();
      const endedCtl = new AbortController();
      let ended: BackgroundEnd | null = null;
      if (termName) {
        void ctx.terminals!.waitForBackground!(termName, stopWatching.signal).then((e) => {
          ended = e;
          if (e) endedCtl.abort();
        });
      }
      const startedAt = Date.now();
      const outcome = await sleep(seconds * 1000, [
        ctx.signal,
        extraSignal(extra),
        steer.signal,
        endedCtl.signal,
      ]);
      stopWatching.abort();
      steer.dispose();
      const end = ended as BackgroundEnd | null;
      if (end) {
        const tail = end.tail.trim() ? `\nLast lines:\n${end.tail}` : "";
        return textResult(
          `${exitNoticeLine(end)} Stopped waiting after ${formatDuration(Date.now() - startedAt)}.${tail}\n` +
            JSON.stringify({
              terminal: end.name,
              ended: true,
              exitCode: end.exitCode,
              waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
            }),
        );
      }
      if (outcome === "aborted") {
        if (steer.steered()) {
          return steeredResult(`The ${seconds}s wait`, "call wait again if you still need to pause.");
        }
        return textResult(`Wait cancelled after being interrupted (was ${seconds}s).`);
      }
      if (termName) {
        return textResult(
          `Waited ${seconds}s; '${termName}' is still running. You will get a message when it ` +
            `ends — end your turn or do other work rather than waiting again.\n` +
            JSON.stringify({ terminal: termName, ended: false, waitedSeconds: seconds }),
        );
      }
      return textResult(
        `Waited ${seconds}s${reason ? ` for: ${reason}` : ""}. Continuing.`,
      );
    },
  );

  const waitForChat = tool(
    "wait_for_chat",
    "Block until ANOTHER manager chat/session goes idle, done, or errors (or " +
      "until a timeout). Use to sequence work behind a subagent/sibling chat. " +
      "Returns that chat's final state.",
    {
      chatId: z.string().describe("The id of the chat/session to wait on."),
      timeoutSeconds: z
        .number()
        .optional()
        .describe(`Give up after this long (default/cap ${WAIT_CAP_SECONDS}s).`),
    },
    async (args, extra): Promise<CallToolResult> => {
      const chatId = typeof args.chatId === "string" ? args.chatId.trim() : "";
      if (!chatId) {
        return textResult("wait_for_chat requires a non-empty chatId.", true);
      }
      if (!ctx.broker.has(chatId)) {
        return textResult(
          `Unknown chatId "${chatId}" — no such session is registered with ` +
            "the manager, so there is nothing to wait on.",
          true,
        );
      }

      const timeoutMs =
        clampSeconds(args.timeoutSeconds ?? WAIT_CAP_SECONDS, WAIT_CAP_SECONDS) *
        1000;

      // Advertise the wait in the UI header (reuses the working-status surface).
      // Not from an EXTERNAL context: it has no chat, and a status event for an
      // empty id would put a phantom "running" row in every client's store.
      if (ctx.chatId) {
        ctx.bus.publish({
          type: "chat-status",
          chatId: ctx.chatId,
          status: "running",
          activity: {
            state: "tool",
            label: `waiting for chat ${chatId}`,
            toolName: "wait_for_chat",
          },
        });
      }

      const steer = steerInterrupt(ctx);
      // Declared for the scheduler: that chat is what this one is stuck on, so
      // if it is queued it goes ahead of unrelated work.
      ctx.broker.noteWaitingOn(ctx.chatId, { chatId }, true);
      let outcome: Awaited<ReturnType<typeof waitForChatState>>;
      try {
        outcome = await waitForChatState(ctx, chatId, timeoutMs, [
          ctx.signal,
          extraSignal(extra),
          steer.signal,
        ]);
      } finally {
        ctx.broker.noteWaitingOn(ctx.chatId, { chatId }, false);
      }
      steer.dispose();
      if (outcome.aborted) {
        if (steer.steered()) {
          return steeredResult(
            `Waiting for chat ${chatId}`,
            `chat ${chatId} is still ${ctx.broker.getStatus(chatId) ?? "unknown"} — call ` +
              "wait_for_chat again if you still need it to finish.",
          );
        }
        return textResult(
          `Wait for chat ${chatId} was cancelled after being interrupted.`,
        );
      }
      const summary = outcome.timedOut
        ? `Timed out waiting for chat ${chatId} (last state: ${outcome.finalState}).`
        : `Chat ${chatId} reached state "${outcome.finalState}".`;
      return textResult(
        `${summary}\n${JSON.stringify({
          chatId,
          finalState: outcome.finalState,
          timedOut: outcome.timedOut,
        })}`,
      );
    },
  );

  const contextUsage = tool(
    "context_usage",
    "Report how full YOUR OWN context window is — total tokens used, the model's " +
      "window size, percent filled, and a per-category breakdown (system prompt, " +
      "tools, MCP tools, memory files, messages). Use it to decide whether to " +
      "compact before you run low. Prefer this over guessing from message counts.",
    {},
    async (): Promise<CallToolResult> => {
      const usage = await ctx.broker.getContextUsage(ctx.chatId);
      if (!usage) {
        return textResult(
          "Context usage is unavailable for this session right now (the " +
            "subprocess must be live to report it). Try again after a turn runs.",
          true,
        );
      }
      const pct = Math.round(usage.percentage);
      // `?? []` as well as the broker's fix: a missing breakdown must degrade
      // to totals-only, never take the tool down — see getContextUsage.
      const cats = (usage.categories ?? [])
        .filter((c) => c.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens)
        .map((c) => `  ${c.name}: ${c.tokens.toLocaleString()}`)
        .join("\n");
      const summary =
        `Context: ${usage.totalTokens.toLocaleString()} / ` +
        `${usage.maxTokens.toLocaleString()} tokens (${pct}% full)` +
        (usage.model ? ` — ${usage.model}` : "");
      return textResult(
        `${summary}\n${cats ? `${cats}\n` : "(this runtime reports totals only — no per-category breakdown)\n"}${JSON.stringify({
          totalTokens: usage.totalTokens,
          maxTokens: usage.maxTokens,
          percentage: usage.percentage,
          model: usage.model,
        })}`,
      );
    },
  );

  const compactContext = tool(
    "compact_context",
    "Compact YOUR OWN context in place — summarize the conversation so far and " +
      "continue with a much smaller window, keeping the session. Use when " +
      "`context_usage` shows the window filling up (e.g. past ~80%) and you have " +
      "more work to do. Compaction runs right after the current turn ends. " +
      "Pass `focus` to tell the summary what it must keep — the task and its " +
      "acceptance criteria, decisions already made, file paths and commands you " +
      "will need again, the PR number. Without it the summary keeps what it " +
      "judges important, which is where a half-finished plan gets lost.",
    {
      focus: z
        .string()
        .trim()
        .max(COMPACT_FOCUS_MAX)
        .optional()
        .describe(
          "What the summary must preserve, in one or two sentences. Omit for the app's default focus.",
        ),
    },
    async ({ focus }): Promise<CallToolResult> => {
      await ctx.broker.compact(ctx.chatId, focus);
      return textResult(
        "Compaction requested — it will run after this turn ends. Your next turn " +
          "starts from a summarized, much smaller context" +
          (focus ? `, steered to keep: ${focus}` : "") +
          ".",
      );
    },
  );

  return { wait, waitForChat, contextUsage, compactContext };
}
