/**
 * "YOUR BACKGROUND COMMAND FINISHED" — a wake for the chat that started it.
 *
 * `terminal({ background: true })` returns the instant the command starts, and
 * until this existed nothing ever told the chat when it ended. For a dev server
 * that is fine — it is not meant to end. For a finite job started in the
 * background (a 10–40 minute bake, a test grid) it left the agent one move:
 * guess how long it would take and sleep on the guess. Observed for days on
 * one chat: `for i in $(seq 1 28); do <check>; sleep 20; done` in a foreground
 * Bash, chained back to back, then — once Dispatch's `wait` tool was the
 * sanctioned sleep — `wait({ seconds: 840 })` on a run that might take six. Each
 * blocked the turn, so the human could not get a word in, and each guess was
 * either too short (another loop) or too long (idle minutes).
 *
 * So the chat is told: a message into the chat, STEERED into a turn in flight
 * and starting one on an idle chat. Authored as a `brief` (the app's words, not
 * the human's) with the command's tail as a collapsed `context` part, so the
 * transcript shows one line and the model gets the output.
 *
 * Steered, not queued, since 2026-12-22. Queued, an exit that happened
 * mid-turn waited for the turn to END and then opened a fresh one — after the
 * agent had written its summary — to report a server it had stopped itself or
 * an install it had long moved past. That was 266 of 1013 wakes in a week. The
 * delivery mode lives in the container's `send`; {@link NoticeGate} gets the
 * `midTurn` fact so a triage step can tell the two shapes apart.
 *
 * Not announced:
 *   - `notifyOnExit: false` — the agent said it does not need to hear.
 *   - `claimed` — a `wait({ terminal })` was parked on it and already returned
 *     the result; a wake as well would say it twice, the second time late.
 *   - `closed` — the terminal was closed on purpose (the human, the chat's
 *     teardown). The person did that; a chat being deleted needs no wake.
 *   - `stopped` — a process it ran was stopped on purpose, from the Resources page
 *     or by the chat's own agent. Whoever did it knows, and a wake would pay for a
 *     turn that may well start it again.
 *
 * Exits close together (a grid of bakes started at once) are COALESCED per
 * chat into one message, so five parallel jobs cost one turn, not five.
 *
 * DURABILITY: process-local, as the completion notice is. A restart kills the
 * shells too, so there is no command left to announce.
 */
import { composeMessageText, type MessagePart } from "@dispatch/shared";
import { admitNotice, type NoticeGate } from "./queued-notice.js";
import type { BackgroundEnd } from "./terminal.js";
import { logger } from "../log.js";

/** How long to hold a chat's first exit for others to join it. */
export const EXIT_NOTICE_COALESCE_MS = 2_000;

export interface TerminalExitNoticeOpts {
  /** Subscribe to background endings — `TerminalService.onBackgroundEnd`. */
  onBackgroundEnd(fn: (e: BackgroundEnd) => void): () => void;
  /**
   * Deliver the wake. Wired to the broker's send with `sendMode: "queue"`,
   * after making sure the chat has a session.
   */
  send(chatId: string, text: string, parts: MessagePart[]): Promise<void>;
  /** Whether the chat has a turn in flight right now — for the gate. */
  isMidTurn?(chatId: string): boolean;
  /** The triage seam every app-authored notice passes through. */
  gate?: NoticeGate;
  deps?: {
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (h: unknown) => void;
  };
}

export class TerminalExitNotices {
  private readonly pending = new Map<string, { ends: BackgroundEnd[]; timer: unknown }>();
  private readonly unsubscribe: () => void;
  private readonly sendFn: TerminalExitNoticeOpts["send"];
  private readonly isMidTurn?: TerminalExitNoticeOpts["isMidTurn"];
  private readonly gate?: NoticeGate;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(opts: TerminalExitNoticeOpts) {
    this.sendFn = opts.send;
    this.isMidTurn = opts.isMidTurn;
    this.gate = opts.gate;
    this.setTimer =
      opts.deps?.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        // A pending wake must never be the reason the process stays up.
        t.unref?.();
        return t;
      });
    this.clearTimer = opts.deps?.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    const off: unknown = opts.onBackgroundEnd((e) => this.onEnd(e));
    // A stand-in terminal service (the container's test doubles) may hand back
    // anything; teardown must not be what breaks because of it.
    this.unsubscribe = typeof off === "function" ? (off as () => void) : () => {};
  }

  private onEnd(e: BackgroundEnd): void {
    if (!e.notify || e.claimed || e.outcome === "closed" || e.outcome === "stopped") return;
    const held = this.pending.get(e.chatId);
    if (held) {
      held.ends.push(e);
      return;
    }
    const timer = this.setTimer(() => this.fire(e.chatId), EXIT_NOTICE_COALESCE_MS);
    this.pending.set(e.chatId, { ends: [e], timer });
  }

  private fire(chatId: string): void {
    const held = this.pending.get(chatId);
    if (!held) return;
    this.pending.delete(chatId);
    const { text, parts } = exitNoticeMessage(held.ends);
    const midTurn = this.isMidTurn?.(chatId) ?? false;
    // Best-effort: a chat deleted in the window, or a provider that cannot run,
    // loses a wake — the command's output is still in its terminal.
    void admitNotice(this.gate, { kind: "background-exit", chatId, ends: held.ends, midTurn, text })
      .then((ok) => (ok ? this.sendFn(chatId, text, parts) : undefined))
      .catch(logger("terminals").swallow("terminal exit notice failed", { chatId }));
  }

  dispose(): void {
    this.unsubscribe();
    for (const held of this.pending.values()) this.clearTimer(held.timer);
    this.pending.clear();
  }
}

/** One line per ended command — what the transcript shows and the model reads first. */
export function exitNoticeLine(e: BackgroundEnd): string {
  const after = `after ${formatDuration(e.durationMs)}`;
  if (e.outcome === "stopped") return `\`${e.name}\` was stopped on purpose ${after}.`;
  if (e.outcome === "shell-exited") {
    return `\`${e.name}\` ended ${after} — its shell died under it, so there is no exit code.`;
  }
  return e.exitCode === null
    ? `\`${e.name}\` ended ${after}.`
    : `\`${e.name}\` exited ${e.exitCode} ${after}.`;
}

/**
 * The message for one or more ended commands: a `brief` saying which ended and
 * how, then each tail as a collapsed `context` part. `text` is what the model
 * receives, composed from the same parts.
 */
export function exitNoticeMessage(ends: readonly BackgroundEnd[]): { text: string; parts: MessagePart[] } {
  const lines = ends.map(exitNoticeLine);
  const brief =
    (ends.length === 1 ? lines[0] : lines.map((l) => `- ${l}`).join("\n")) +
    `\n\nRead more with terminal_output({ name }).`;
  const parts: MessagePart[] = [
    { kind: "brief", label: ends.length === 1 ? "Background command finished" : "Background commands finished", text: brief },
  ];
  for (const e of ends) {
    if (!e.tail.trim()) continue;
    parts.push({ kind: "context", label: `${e.name} — last lines`, text: `\`${e.name}\` last lines:\n\`\`\`\n${e.tail}\n\`\`\`` });
  }
  return { text: composeMessageText(parts), parts };
}

/** "45s", "6m 12s", "1h 4m". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}
