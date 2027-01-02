/**
 * How a `background` command's end reaches whoever cares: a caller parked on it,
 * then the listeners. Nothing else tells an agent that its build is done.
 */
import type { RunOutput } from "../run-output.js";
import { terminalKey, type RunEnd, type Terminal } from "./state.js";
import { BACKGROUND_TAIL_LINES, type BackgroundEnd, type StoppedProcess } from "./types.js";

/** How long a command has to end after a stop for the stop to be why. Its wrappers go one after another. */
export const STOP_SETTLE_MS = 5_000;
/** POSIX start times are whole seconds, and the command is written just before `since`. */
const START_SLACK_MS = 2_000;

export class BackgroundEnds {
  constructor(
    private readonly terminals: ReadonlyMap<string, Terminal>,
    private readonly now: () => number,
  ) {}

  private readonly backgroundListeners = new Set<(e: BackgroundEnd) => void>();
  /**
   * Parked {@link waitForBackground} callers, by the Terminal OBJECT — not its
   * id. The id is `chatId::name`, so a shell closed and reopened under the same
   * name gets it back at once, while the old shell's exit is still on its way
   * through the tree-kill. Keyed by id, that late exit handed the NEW command's
   * waiters the old command's end, and `wait` reported a still-running job
   * as finished (review on #577).
   */
  private readonly backgroundWaiters = new WeakMap<Terminal, Set<(e: BackgroundEnd) => void>>();

  /**
   * Hear every `background` command end. Returns the unsubscribe. A throwing
   * listener is isolated. Waiters ({@link waitForBackground}) are resolved
   * FIRST, so a listener can see `claimed` and stay quiet.
   */
  onBackgroundEnd(fn: (e: BackgroundEnd) => void): () => void {
    this.backgroundListeners.add(fn);
    return () => this.backgroundListeners.delete(fn);
  }

  /**
   * Resolve when the `background` command holding `chatId`'s terminal `name`
   * ends — or at once with `null` when that terminal holds none (never
   * started, already over, or no such terminal), or when `signal` aborts.
   * The caller tells those apart with {@link backgroundOf}.
   */
  waitForBackground(chatId: string, name: string, signal?: AbortSignal): Promise<BackgroundEnd | null> {
    const term = this.terminals.get(terminalKey(chatId, name.trim()));
    if (!term?.background || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let set = this.backgroundWaiters.get(term);
      if (!set) this.backgroundWaiters.set(term, (set = new Set()));
      const waiters = set;
      const done = (e: BackgroundEnd | null): void => {
        waiters.delete(waiter);
        if (!waiters.size && this.backgroundWaiters.get(term) === waiters) {
          this.backgroundWaiters.delete(term);
        }
        signal?.removeEventListener("abort", onAbort);
        resolve(e);
      };
      const waiter = (e: BackgroundEnd): void => done(e);
      const onAbort = (): void => done(null);
      waiters.add(waiter);
      signal?.addEventListener("abort", onAbort);
    });
  }

  /** The `background` command a chat's terminal holds right now, if any. */
  backgroundOf(chatId: string, name: string): { command: string; since: number } | undefined {
    const bg = this.terminals.get(terminalKey(chatId, name.trim()))?.background;
    return bg ? { command: bg.command, since: bg.since } : undefined;
  }

  /**
   * These are about to be stopped on purpose, so a `background` command that ends
   * of it is `stopped`. Without this, whoever stopped a dev server woke its idle
   * chat to hear "exited 1", which cost a turn and could bring the server back.
   *
   * Call the result with the pids that are gone once the kill is over. A command
   * that outlives the stop by more than {@link STOP_SETTLE_MS} ends for reasons
   * of its own, and so does one whose process would not stop. So does one that
   * exits 0 after losing a mere helper: stopping a hung worker let it finish, and
   * its chat is waiting to hear that.
   */
  stopping(processes: readonly StoppedProcess[]): (gone: ReadonlySet<number>) => void {
    const marked = processes.flatMap(({ chatId, terminal, pid, ppid, startedAt }) => {
      const term = this.terminals.get(terminalKey(chatId, terminal));
      const bg = term?.background;
      // Older than the command is a leftover of an earlier one in the same shell.
      const older = startedAt !== undefined && bg !== undefined && startedAt < bg.since - START_SLACK_MS;
      const shell = term?.proc.pid;
      if (!bg || (older && pid !== shell)) return [];
      const stop = { itself: shell !== undefined && (pid === shell || ppid === shell), until: Infinity };
      (bg.stops ??= []).push(stop);
      return [{ pid, stop }];
    });
    return (gone) => {
      for (const { pid, stop } of marked) stop.until = gone.has(pid) ? this.now() + STOP_SETTLE_MS : -Infinity;
    };
  }

  backgroundEnded(
    term: Terminal,
    bg: NonNullable<Terminal["background"]>,
    end: RunEnd,
    output: RunOutput,
  ): void {
    // Off the map means closed ON PURPOSE (`killAndWait` removes it before the
    // kill lands) — the human's Close, or the chat's own teardown. A wake about
    // that would announce something the person did themselves, to a chat that
    // may be being deleted.
    const closed = this.terminals.get(term.id) !== term;
    const stopped = bg.stops?.some((s) => this.now() <= s.until && (s.itself || end.result.exitCode !== 0));
    const waiters = this.backgroundWaiters.get(term);
    this.backgroundWaiters.delete(term);
    const event: BackgroundEnd = {
      chatId: term.chatId,
      terminalId: term.id,
      name: term.name,
      command: bg.command,
      exitCode: end.result.exitCode,
      outcome: closed ? "closed" : stopped ? "stopped" : end.outcome === "shell-exited" ? "shell-exited" : "finished",
      durationMs: this.now() - bg.since,
      tail: output.last(BACKGROUND_TAIL_LINES).join("\n"),
      notify: bg.notify,
      claimed: Boolean(waiters?.size),
    };
    for (const fn of [...(waiters ?? []), ...this.backgroundListeners]) {
      try {
        fn(event);
      } catch {
        // Same isolation as `RunsInFlight.emitRun`: a listener cannot break the shell.
      }
    }
  }
}
