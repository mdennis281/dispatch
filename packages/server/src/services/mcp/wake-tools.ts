/**
 * `chat_wake` and its list/cancel — a message queued for this chat or another,
 * delivered at a set time. Delivery is services/chat-wakes.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { formatLocalTime, wakeTime, WAKE_SELF_MESSAGE_LIMIT, type ChatWake } from "@dispatch/shared";
import { PEER_MESSAGE_LIMIT } from "../chat-messenger.js";
import type { QueueWakeResult } from "../chat-wakes.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { tool } from "./tool-kit.js";
import { textResult } from "./tool-result.js";

/** The sender is bound by the broker, never an argument, so it can't be forged. */
export interface ManagerMcpWakes {
  queue(input: { to: string; message: string; at: number }): Promise<QueueWakeResult>;
  /** What will wake this chat, and what it queued for others. */
  list(): Promise<ChatWake[]>;
  cancel(id: string): Promise<boolean>;
}

const when = (ms: number): string => formatLocalTime(ms, undefined, { seconds: false });
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createWakeTools(ctx: ManagerMcpContext) {
  const missing = () => textResult("Queued wakes are not available in this session.", true);

  const chatWake = tool(
    "chat_wake",
    "Queue a message that WAKES a chat at a set time: this chat (omit chatId) or another. Use it to come " +
      "back to something later (check a deploy in an hour, follow up tomorrow at 9), then END YOUR TURN: " +
      "the message arrives as a new turn with this conversation as its context. It survives restarts, and " +
      "the human sees it queued in the chat and can cancel it. If the chat is mid-turn when it comes due, it " +
      "waits for that turn to end. It fires once; for something recurring use schedule_write. For a pause of " +
      "a few minutes inside this turn use wait; for a background command, a pull request or a chat you " +
      "spawned you are told when it finishes, so don't queue a wake to poll it.",
    {
      message: z.string().describe(
        "What the chat should do when it wakes, as an instruction. For yourself, up to " +
          `${WAKE_SELF_MESSAGE_LIMIT} characters. For another chat, self-contained and under ${PEER_MESSAGE_LIMIT}.`,
      ),
      at: z.string().optional().describe(
        "When, as an ISO 8601 date and time: 2026-11-04T15:00 is the server's local time, " +
          "2026-11-04T15:00-06:00 or …Z is exact. Pass this or inSeconds.",
      ),
      inSeconds: z.number().optional().describe("Or: how many seconds from now (at least 60)."),
      chatId: z.string().optional().describe("The chat to wake, as reported by chat_find. Omit for this chat."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.wakes) return missing();
      const to = args.chatId?.trim() || ctx.chatId;
      const self = to === ctx.chatId;
      const message = args.message.trim();
      if (!message) return textResult("chat_wake requires a non-empty message.", true);
      const limit = self ? WAKE_SELF_MESSAGE_LIMIT : PEER_MESSAGE_LIMIT;
      if (message.length > limit) {
        return textResult(
          `chat_wake: this message is ${message.length} characters and the limit is ${limit}. Nothing was queued. ` +
            "Put the detail in a file and send the path.",
          true,
        );
      }
      const due = wakeTime(args, (ctx.now ?? Date.now)());
      if (!due.ok) return textResult(`chat_wake: ${due.error} Nothing was queued.`, true);
      try {
        const result = await ctx.wakes.queue({ to, message, at: due.at });
        if (!result.ok) return textResult(`${result.error} Nothing was queued.`, true);
        return textResult(
          `Queued. ${self ? "This chat wakes" : `Chat ${to} wakes`} at ${when(due.at)}.` +
            `${self ? " End your turn when you are done here; don't wait for it." : ""}\n` +
            JSON.stringify({ ok: true, wakeId: result.wake.id, chatId: to, at: due.at }),
        );
      } catch (err) {
        return textResult(`Could not queue that wake: ${reason(err)}`, true);
      }
    },
  );

  const chatWakeList = tool(
    "chat_wake_list",
    "List the wake messages still queued for this chat, and the ones this chat queued for others, soonest first, with the ids chat_wake_cancel takes.",
    {},
    async (): Promise<CallToolResult> => {
      if (!ctx.wakes) return missing();
      try {
        const wakes = await ctx.wakes.list();
        if (!wakes.length) return textResult("No wakes are queued.");
        return textResult(
          wakes
            .map((w) => {
              const to = w.chatId === ctx.chatId ? "this chat" : `chat ${w.chatId}`;
              const from = w.fromChatId === ctx.chatId ? "this chat" : `chat ${w.fromChatId}`;
              return `- ${w.id}: ${when(w.at)}, wakes ${to}, queued by ${from}` +
                `${w.lastError ? ` (delivery failed, retrying: ${w.lastError})` : ""}\n  ${w.message.replace(/\s+/g, " ").slice(0, 300)}`;
            })
            .join("\n"),
        );
      } catch (err) {
        return textResult(`Could not list wakes: ${reason(err)}`, true);
      }
    },
  );

  const chatWakeCancel = tool(
    "chat_wake_cancel",
    "Cancel a queued wake message by id (from chat_wake or chat_wake_list). Only one that would wake this chat or that this chat queued.",
    { wakeId: z.string().describe("The wake's id.") },
    async (args): Promise<CallToolResult> => {
      if (!ctx.wakes) return missing();
      try {
        return (await ctx.wakes.cancel(args.wakeId.trim()))
          ? textResult(`Cancelled wake ${args.wakeId.trim()}.`)
          : textResult(`No wake "${args.wakeId}" is queued for or by this chat. It may have been delivered already.`, true);
      } catch (err) {
        return textResult(`Could not cancel that wake: ${reason(err)}`, true);
      }
    },
  );

  return { chatWake, chatWakeList, chatWakeCancel };
}
