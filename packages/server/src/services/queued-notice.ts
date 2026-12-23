/**
 * The app's own unprompted messages into a chat — one door they all go through.
 *
 * Two things in Dispatch write into a chat without anybody typing: the
 * "the chat you spawned finished a run" notice ({@link ChatCompletionNotices})
 * and the "your background command ended" wake ({@link TerminalExitNotices}).
 * Each one that lands in an idle chat costs a whole turn, and a quarter of the
 * exit wakes measured over a week (266 of 1013, stable, 2026-12-22) opened a
 * turn whose entire reply was "that's the server I stopped myself, nothing to
 * do".
 *
 * Deterministic rules catch the shapes that are knowable from state (see each
 * service). What is left is judgement — is a dev server dying while the chat
 * sat idle worth waking it for? — and that is meant to be a cheap model's call.
 * {@link NoticeGate} is where it plugs in, so there is ONE place to put it
 * rather than a filter grown separately inside each producer.
 */
import type { ChatStatus } from "@dispatch/shared";
import type { BackgroundEnd } from "./terminal.js";

export type QueuedNotice =
  | {
      kind: "child-run-ended";
      /** The recipient — the chat that asked to hear about the child. */
      chatId: string;
      /** The child whose run ended. */
      fromChatId: string;
      /** The at-rest status the run settled at. */
      status: ChatStatus;
      /** The message as it would be delivered. */
      text: string;
    }
  | {
      kind: "background-exit";
      /** The chat that owns the shells, and the recipient. */
      chatId: string;
      ends: readonly BackgroundEnd[];
      /**
       * The chat was mid-turn when the wake was sent, so it is steered into
       * that turn rather than starting one of its own.
       */
      midTurn: boolean;
      text: string;
    };

/** True to deliver, false to drop. May be async — a model call is. */
export type NoticeGate = (notice: QueuedNotice) => boolean | Promise<boolean>;

/**
 * Ask the gate, FAILING OPEN. A triage step that throws or times out must not
 * become a silent filter: the notice it could not judge is exactly the one the
 * agent was told it would get, and an agent that ended its turn waiting for it
 * would wait forever.
 */
export async function admitNotice(gate: NoticeGate | undefined, notice: QueuedNotice): Promise<boolean> {
  if (!gate) return true;
  try {
    return (await gate(notice)) !== false;
  } catch {
    return true;
  }
}
