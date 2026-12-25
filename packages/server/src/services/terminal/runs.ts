/**
 * The runs that are not over yet, for a lock that spans shells: a backend that
 * syncs a checkout must know when nothing is using it. A run can outlive its hold
 * on the shell, so this is kept apart from the terminals.
 */
import { LOCAL_TERMINAL_BACKEND, type TerminalRunEvent, type TerminalRunFilter, type TerminalRunInFlight } from "@dispatch/shared";
import type { InFlightRun, Terminal } from "./state.js";

export class RunsInFlight {
  private readonly runListeners = new Set<(e: TerminalRunEvent) => void>();
  /** Every run not yet over, by id — see {@link InFlightRun}. */
  private readonly inFlight = new Map<string, InFlightRun>();

  constructor(private readonly now: () => number) {}

  /**
   * Every run a managed shell has taken that is not over yet, on any location
   * — what a backend's cross-shell lock reads (`ctx.terminals.runs`). The
   * command is always here; the plugin context decides who may see it.
   */
  runs(filter: TerminalRunFilter = {}): TerminalRunInFlight[] {
    const out: TerminalRunInFlight[] = [];
    for (const rec of this.inFlight.values()) {
      const run = this.runView(rec);
      if (filter.chatId !== undefined && run.chatId !== filter.chatId) continue;
      if (filter.projectId !== undefined && run.projectId !== filter.projectId) continue;
      if (filter.backend !== undefined && run.backend !== filter.backend) continue;
      out.push(run);
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Hear every run start and end. Returns the unsubscribe. A throwing listener is isolated. */
  onRun(fn: (e: TerminalRunEvent) => void): () => void {
    this.runListeners.add(fn);
    return () => this.runListeners.delete(fn);
  }

  add(rec: InFlightRun): void {
    this.inFlight.set(rec.runId, rec);
  }

  /** The run's `afterRun` is still to come: it is not over, whatever its shell does. */
  holdRun(runId: string): void {
    const rec = this.inFlight.get(runId);
    if (rec) rec.afterPending = true;
  }

  /** Its `afterRun` settled (or never will): end it if its shell let go of it too. */
  releaseRun(runId: string): void {
    const rec = this.inFlight.get(runId);
    if (!rec) return;
    rec.afterPending = false;
    this.settleRuns(rec.term);
  }

  /**
   * End this shell's runs that are over: no `afterRun` pending, AND the shell
   * has let go — it is free, dead, `gone` (being closed), or onto a newer run.
   * Idempotent; called wherever any of those can change.
   */
  settleRuns(term: Terminal, gone = false): void {
    for (const rec of [...this.inFlight.values()]) {
      if (rec.term !== term || rec.afterPending) continue;
      const held = !gone && term.runId === rec.runId && term.busy && term.status === "live";
      if (held) continue;
      this.inFlight.delete(rec.runId);
      if (term.runId === rec.runId) term.runId = undefined;
      this.emitRun("ended", rec);
    }
  }

  emitRun(kind: TerminalRunEvent["kind"], rec: InFlightRun): void {
    if (!this.runListeners.size) return;
    const event: TerminalRunEvent = { kind, run: this.runView(rec), at: this.now() };
    for (const fn of [...this.runListeners]) {
      try {
        fn(event);
      } catch {
        // A listener's failure is its own — a plugin's lock bookkeeping must
        // never be able to break the run it is watching.
      }
    }
  }

  private runView(rec: InFlightRun): TerminalRunInFlight {
    const term = rec.term;
    return {
      runId: rec.runId,
      chatId: term.chatId,
      ...(term.projectId ? { projectId: term.projectId } : {}),
      terminal: term.name,
      // `backendId` is only set while a backend SERVES the shell; a fallback
      // runs here, and says so.
      backend: term.backendId ?? LOCAL_TERMINAL_BACKEND,
      cwd: term.cwd,
      command: rec.command,
      // Sent to the background after it started, or asked for up front.
      background: rec.background || (term.runId === rec.runId && Boolean(term.background)),
      startedAt: rec.startedAt,
    };
  }
}
