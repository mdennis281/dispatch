/**
 * How a `background` command's end reaches whoever cares: a caller parked on it,
 * then the listeners. Nothing else tells an agent that its build is done.
 */
import type { RunOutput } from "../run-output.js";
import { terminalKey, type RunEnd, type Terminal } from "./state.js";
import { BACKGROUND_TAIL_LINES, type BackgroundEnd } from "./types.js";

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
    const waiters = this.backgroundWaiters.get(term);
    this.backgroundWaiters.delete(term);
    const event: BackgroundEnd = {
      chatId: term.chatId,
      terminalId: term.id,
      name: term.name,
      command: bg.command,
      exitCode: end.result.exitCode,
      outcome: closed ? "closed" : end.outcome === "shell-exited" ? "shell-exited" : "finished",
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
