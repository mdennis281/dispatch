/**
 * Wakes: a message queued for a chat, delivered at a set time.
 *
 * A chat queues one for itself ("look at the deploy again at 3") or for another
 * chat. Durable, one row each in `state.db`, because the wait is hours or days
 * and the whole point is that nobody has to keep a turn, or the app, open for it.
 */
import * as z from "zod";

export const ChatWakeSchema = z.object({
  id: z.string(),
  /** The chat that will be woken. */
  chatId: z.string(),
  /** The chat that queued it. Equal to `chatId` when a chat queued itself. */
  fromChatId: z.string(),
  /** The sender's title when it was queued, so the row reads after that chat is gone. */
  fromTitle: z.string().optional(),
  message: z.string().min(1),
  /** When it is due, epoch ms. */
  at: z.number().int(),
  createdAt: z.number().int(),
  /** Deliveries that failed so far. */
  attempts: z.number().int().optional(),
  /** Not before this, after a failed delivery. `at` stays what was asked for. */
  retryAt: z.number().int().optional(),
  lastError: z.string().optional(),
});
export type ChatWake = z.infer<typeof ChatWakeSchema>;

/** The messages queued to wake this chat changed. Always the FULL list, soonest first. */
export const ChatWakesEventSchema = z.object({
  type: z.literal("chat-wakes"),
  chatId: z.string(),
  wakes: z.array(ChatWakeSchema),
});

/**
 * Soonest a wake may be. Two chats that wake each other with no floor are the
 * same runaway loop the peer-message rate limits exist to stop.
 */
export const WAKE_MIN_DELAY_MS = 60_000;
/** Furthest ahead. Past this a typo in the year is likelier than a plan. */
export const WAKE_MAX_DELAY_MS = 366 * 24 * 60 * 60_000;
/** Most wakes one chat may have waiting. */
export const WAKE_MAX_PER_CHAT = 20;
/** Longest message a chat may leave for itself. For another chat the peer-message limit applies. */
export const WAKE_SELF_MESSAGE_LIMIT = 4_000;

/**
 * An ISO 8601 date AND time. A bare date is refused because JS reads it as
 * midnight UTC, which is the evening before in half the world.
 */
const WAKE_TIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** When a wake asked for as `at` or `inSeconds` is due, or why it cannot be. */
export function wakeTime(
  input: { at?: string; inSeconds?: number },
  now: number,
): { ok: true; at: number } | { ok: false; error: string } {
  if ((input.at === undefined) === (input.inSeconds === undefined)) {
    return { ok: false, error: "Pass exactly one of `at` or `inSeconds`." };
  }
  let at: number;
  if (input.inSeconds !== undefined) {
    at = now + Math.round(input.inSeconds * 1000);
  } else {
    const text = input.at!.trim();
    at = WAKE_TIME_RE.test(text) ? Date.parse(text.replace(" ", "T").replace(/\s+/g, "")) : NaN;
  }
  if (!Number.isFinite(at)) {
    return { ok: false, error: "`at` must be an ISO 8601 date and time, e.g. 2026-11-04T15:00 (server time) or 2026-11-04T15:00-06:00." };
  }
  if (at < now + WAKE_MIN_DELAY_MS) {
    return { ok: false, error: `A wake must be at least ${WAKE_MIN_DELAY_MS / 1000} seconds from now.` };
  }
  if (at > now + WAKE_MAX_DELAY_MS) return { ok: false, error: "A wake can be at most a year from now." };
  return { ok: true, at };
}
