/**
 * The pauses in force — global, per project, per chat — and what arming one
 * does to the chats it covers. They are one mechanism at three scopes, and each
 * is independent of the others. The queue's half (what lifting one admits)
 * stays in the broker, which owns the queue.
 */
import type { PauseState } from "@dispatch/shared";
import { logger } from "../../log.js";
import type { LiveSession } from "./live-session.js";
import type { SlotRules } from "./slot-rules.js";

const log = logger("pause");

export type PauseTarget = { kind: "all" } | { kind: "project"; id: string } | { kind: "chat"; id: string };
/** Enough of a chat to tell which pauses cover it; it need not have a live session. */
export type PausableChat = Pick<LiveSession, "chatId" | "projectId">;
/** Runs once a pause is armed and before any interrupt is awaited. */
export type SavePause = (state: PauseState) => Promise<void>;

export interface PauseGateDeps {
  sessions: ReadonlyMap<string, LiveSession>;
  slots: SlotRules;
  now: () => number;
  stopTimeoutMs: number;
  /** Interrupt a chat's turn, keeping the messages it holds. */
  interrupt: (chatId: string) => Promise<boolean>;
  publish: () => void;
  /** Hand the chats a lifted pause held back to the queue. */
  lift: (interrupted: string[], first: string[]) => void;
}

function covers(target: PauseTarget, chat: PausableChat): boolean {
  if (target.kind === "all") return true;
  return target.kind === "project" ? chat.projectId === target.id : chat.chatId === target.id;
}

export class PauseGate {
  global: PauseState | undefined;
  projects = new Map<string, PauseState>();
  chats = new Map<string, PauseState>();
  /** Saves the pauses when one changes without being armed or lifted. */
  onChanged: () => Promise<void> = async () => {};

  constructor(private readonly deps: PauseGateDeps) {}

  /**
   * Re-arm pauses that were in force when the process last stopped, WITHOUT
   * interrupting anything — at boot there is nothing running to interrupt, and
   * this must land before `RestartResumeService` sends its continuations or
   * they would start turns the human deliberately held.
   */
  restore(saved: { global?: PauseState; projects?: Record<string, PauseState>; chats?: Record<string, PauseState> }): void {
    if (saved.global) this.global = saved.global;
    if (saved.projects) this.projects = new Map(Object.entries(saved.projects));
    if (saved.chats) this.chats = new Map(Object.entries(saved.chats));
    this.deps.publish();
  }

  /**
   * Stop every open turn in scope and hold its chats.
   *
   * WHY INTERRUPT AND NOT FREEZE. Neither runtime can suspend a turn: Claude's
   * SDK has `interrupt()`, Codex has `turn/interrupt`, and both END the turn.
   * Suspending the process tree instead would leave a provider stream open
   * with nobody reading it, which times out into an error on resume — strictly
   * worse than a clean interrupt the chat can be told about.
   *
   * The state is set BEFORE the interrupts are awaited: each one settles
   * through a turn-end handler, and that handler must already see the pause or
   * it would chain the next queued message straight into a fresh turn.
   *
   * Every turn-live chat is interrupted, including ones blocked on a human or
   * on `watch_pr` — those wake on their own when CI answers, and a pause that
   * let them is not a pause.
   *
   * `onArmed` runs once the gate is shut and BEFORE any interrupt is awaited,
   * so the caller can persist the pause first. An interrupt has no deadline of
   * its own; if persisting waited on them, a provider that never answered
   * would leave the pause unrecorded, and a restart in that window would come
   * back unpaused and have `RestartResumeService` restart everything. Each
   * interrupt is also bounded so the request itself cannot hang.
   */
  async pause(target: PauseTarget, onArmed?: SavePause, update?: PauseState["update"]): Promise<PauseState> {
    const existing = this.get(target);
    if (existing) {
      // A human pauses a chat that is halted for a plugin update: theirs now, or it
      // would go on by itself when the update is done.
      if (existing.update && !update) {
        delete existing.update;
        this.deps.publish();
        await onArmed?.(existing).catch(log.swallow("pause not saved; a restart will not know of it", { ...target }));
      }
      return existing;
    }
    const live = [...this.deps.sessions.values()].filter((s) => covers(target, s) && this.deps.slots.isTurnLive(s));
    const state: PauseState = { since: this.deps.now(), interrupted: live.map((s) => s.chatId), ...(update ? { update } : {}) };
    this.set(target, state);
    this.deps.publish();
    await onArmed?.(state).catch(log.swallow("pause not saved; a restart will not know of it", { ...target }));
    // Settled, not all: one provider refusing must not leave the rest running.
    await Promise.allSettled(
      live.map((s) =>
        Promise.race([
          this.deps.interrupt(s.chatId),
          new Promise<void>((resolve) => setTimeout(resolve, this.deps.stopTimeoutMs).unref?.()),
        ]),
      ),
    );
    return this.get(target) ?? state;
  }

  /** Lift one pause. `first` go to the head of the queue. */
  resume(target: PauseTarget, first: string[]): void {
    const state = this.get(target);
    if (!state) return;
    this.set(target, undefined);
    this.deps.lift(state.interrupted, first);
  }

  /**
   * A chat that began work while already paused: stop it, and owe it the same
   * resume note as the chats the pause cut off when it was armed. Claude opens
   * a turn itself when a background subagent reports, which no gate on the
   * queue can see coming.
   */
  cutOff(session: LiveSession, opts: { interrupt?: boolean } = {}): void {
    if (!this.deps.slots.interruptedByPause(session)) {
      const target = this.targetsFor(session)[0];
      const state = target && this.get(target);
      if (state) {
        // Into the SAME array: a Resume in progress is walking it to send the
        // notes, and a chat added to a copy would be let go without one.
        state.interrupted.push(session.chatId);
        this.deps.publish();
        void this.onChanged().catch(log.swallow("pause not saved; a restart will not know of it", { chatId: session.chatId }));
      }
    }
    // Not awaited: this is called from the loop that reads the runtime's events.
    if (opts.interrupt) void this.deps.interrupt(session.chatId);
  }

  /**
   * Record that "kill processes" ran, in EVERY pause covering each chat: the
   * resume note is written from the scope being lifted, and a chat both its
   * project and a global pause cut off is briefed by each. Returns whether any
   * pause took it.
   */
  markKilled(chats: PausableChat[]): boolean {
    let marked = false;
    for (const chat of chats) {
      for (const target of this.targetsFor(chat)) {
        const state = this.get(target)!;
        const killed = [...new Set([...(state.killed ?? []), chat.chatId])];
        this.set(target, { ...state, killedAt: this.deps.now(), killed });
        marked = true;
      }
    }
    if (marked) this.deps.publish();
    return marked;
  }

  /** The pauses in force over a chat, widest first — the order `SlotRules.pauseFor` answers in. */
  private targetsFor(chat: PausableChat): PauseTarget[] {
    const all: PauseTarget[] = [{ kind: "all" }, { kind: "project", id: chat.projectId }, { kind: "chat", id: chat.chatId }];
    return all.filter((t) => this.get(t));
  }

  private get(target: PauseTarget): PauseState | undefined {
    if (target.kind === "all") return this.global;
    return (target.kind === "project" ? this.projects : this.chats).get(target.id);
  }

  private set(target: PauseTarget, state: PauseState | undefined): void {
    if (target.kind === "all") {
      this.global = state;
      return;
    }
    const map = target.kind === "project" ? this.projects : this.chats;
    if (state) map.set(target.id, state);
    else map.delete(target.id);
  }
}
