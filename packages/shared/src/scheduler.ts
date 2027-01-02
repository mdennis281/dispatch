/**
 * The app-wide scheduler as the client sees it: what is running, what is
 * waiting for a slot, and whether a global pause is holding everything.
 *
 * A pause is NOT a freeze. Neither runtime can suspend a turn mid-thought —
 * Claude's SDK offers `interrupt()`, Codex `turn/interrupt`, both of which end
 * the turn. So a pause interrupts every live turn and then holds the queue
 * closed, and resume re-opens it with a note to each chat it cut off.
 */
import * as z from "zod";
import { ChatStatusSchema } from "./common.js";

export const PauseStateSchema = z.object({
  /** When the pause began (epoch ms). */
  since: z.number(),
  /**
   * Chats whose turn the pause cut off. These, and only these, get the
   * "you were paused" note on resume — a chat that was already queued never
   * started, so it has nothing to be told.
   */
  interrupted: z.array(z.string()),
  /** Set once "kill processes" ran during this pause. */
  killedAt: z.number().optional(),
  /** Chats whose processes were killed — their shells are gone for certain. */
  killed: z.array(z.string()).optional(),
  /**
   * Dispatch's own, not the human's: this chat is halted while a plugin it uses is
   * updated, and goes on by itself. `failed` is set when the new version did not start.
   */
  update: z.object({ plugin: z.string(), failed: z.boolean().optional() }).optional(),
});
export type PauseState = z.infer<typeof PauseStateSchema>;

export const QueueEntryKindSchema = z.enum(["start", "resume"]);
export type QueueEntryKind = z.infer<typeof QueueEntryKindSchema>;

export const QueueTierSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type QueueTier = z.infer<typeof QueueTierSchema>;

/**
 * What `<dataDir>/pause.json` holds: the global pause and every per-project
 * one. They are independent — a project paused before a global pause stays
 * paused after it lifts, because the human paused it for its own reason.
 */
export const PauseFileSchema = z.object({
  global: PauseStateSchema.nullable(),
  projects: z.record(z.string(), PauseStateSchema).default({}),
  chats: z.record(z.string(), PauseStateSchema).default({}),
});
export type PauseFile = z.infer<typeof PauseFileSchema>;

/** Which pause a resume note is about. */
export type PauseScope = "all" | "project" | "chat";

export const SchedulerSnapshotSchema = z.object({
  paused: PauseStateSchema.nullable(),
  /**
   * Per-project pauses, keyed by project id. Same mechanics as the global one
   * (interrupt, hold, brief on resume), scoped to that project's chats. Default
   * empty so a snapshot from an older server still parses.
   */
  projectPauses: z.record(z.string(), PauseStateSchema).default({}),
  /** Per-chat pauses, keyed by chat id — the ⋯ menu's "Pause chat". */
  chatPauses: z.record(z.string(), PauseStateSchema).default({}),
  /** The `maxActiveSessions` cap in force. */
  cap: z.number(),
  /**
   * Slots LENT: working chats that do not count against the cap because a
   * blocked chat is waiting on them and has nothing else to spend its own slot
   * on — a reviewer running on its shipper's slot while the shipper sits in
   * `watch_pr`. Counted per lent CHAT, stamped at admission: only a chat that
   * needed the loan to get in is credited, and two waiters on one chat lend it
   * one slot between them. `running` can exceed `cap` by at most this.
   */
  lent: z.number(),
  /**
   * Chats with an open turn. `occupied` is whether it currently holds one of
   * the cap's slots — a chat blocked in `watch_pr` or on a question has a turn
   * open but frees its slot, and the panel shows that difference.
   */
  running: z.array(
    z.object({
      chatId: z.string(),
      status: ChatStatusSchema,
      occupied: z.boolean(),
      /**
       * Working outside the cap: a PR reviewer while `reviewersSkipCap` is on,
       * or any chat of a project in `uncappedProjects`.
       * `occupied` still says whether it is busy; this says it isn't counted.
       * Default false so a snapshot from an older server still parses.
       */
      uncapped: z.boolean().default(false),
    }),
  ),
  /**
   * Chats waiting for a slot (or for the pause to lift), in the order the
   * scheduler will admit them.
   *
   * `kind` tells a cold START (a message that cannot open its turn yet) from a
   * RESUME (a turn that is already open, blocked on a tool whose answer has
   * arrived, and must re-acquire a slot before the answer is handed to the
   * model). `tier` is the admission class — see `QUEUE_TIER_LABELS` — lowest
   * first; within a tier, oldest first.
   */
  queued: z.array(
    z.object({
      chatId: z.string(),
      kind: QueueEntryKindSchema,
      tier: QueueTierSchema,
    }),
  ),
});

/**
 * Why a queued chat sits where it does. Tier 0 is a resume a HUMAN answered —
 * they already waited for the agent once. Tier 1 is a chat another live, blocked
 * chat is waiting ON — admitting it frees two chats. Tier 2 is any other
 * resume — its context is loaded and it is closer to finishing. Tier 3 is a
 * cold start. The panel shows the label; the server owns the ordering.
 */
export const QUEUE_TIER_LABELS: Record<QueueTier, string> = {
  0: "you answered — resumes first",
  1: "another chat is waiting on it",
  2: "mid-turn, back in the queue to resume",
  3: "waiting for a slot",
};
export type SchedulerSnapshot = z.infer<typeof SchedulerSnapshotSchema>;

/** Pushed whenever running/queued membership or the pause state changes. */
export const SchedulerEventSchema = z.object({
  type: z.literal("scheduler"),
  snapshot: SchedulerSnapshotSchema,
});

/**
 * The note an interrupted chat receives on resume. Shared so the server sends
 * and the tests assert the same sentence.
 */
export function pauseResumeNote(
  state: PauseState,
  chatId: string,
  now: number,
  scope: PauseScope = "all",
): string {
  if (state.update) return pluginUpdateNote(state.update);
  const minutes = Math.max(1, Math.round((now - state.since) / 60_000));
  const killed = state.killed?.includes(chatId) ?? false;
  const what =
    scope === "project" ? "agent work in this project" : scope === "chat" ? "this chat" : "all agent work";
  return [
    `Dispatch paused ${what} for about ${minutes} minute${minutes === 1 ? "" : "s"}, ` +
      "and your previous turn was interrupted mid-flight by that pause — not by an error, and not by anything you did.",
    "Pick up where you left off. A tool call that was running when the pause hit may or may not have completed, " +
      "so check its effect (files, git state, PRs) before repeating it.",
    killed
      ? "Your processes were killed during the pause: every shell, background command and dev server you had " +
        "running is gone and must be restarted before you rely on it."
      : "Any shell, background command or subagent that was running in your turn was stopped with it — restart " +
        "existing shells and long-running processes before you rely on them.",
  ].join("\n\n");
}

/** What a chat that was halted for a plugin update is told when it goes on. */
function pluginUpdateNote({ plugin, failed }: NonNullable<PauseState["update"]>): string {
  return [
    `Dispatch halted this chat to update the plugin "${plugin}", which it was using. What you were doing was cut short by that, ` +
      "not by an error, and not by anything you did.",
    failed
      ? "The update did not go through. Check that the plugin works before you rely on it."
      : "The plugin is running again in its new version. Its tools may have changed.",
    "Pick up where you left off. A tool call that was running may or may not have completed, so check its effect " +
      "(files, git state, PRs) before repeating it. Shells on the plugin's machines, background commands and subagents " +
      "you had running have ended and will not report back: start again what you still need.",
  ].join("\n\n");
}
