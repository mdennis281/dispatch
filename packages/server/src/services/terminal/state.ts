/**
 * What the service keeps for each terminal and each run. Not exported from
 * `../terminal.ts`: callers see a `TerminalInfo`, never one of these.
 */
import type {
  TerminalAfterRunInfo, TerminalBackend, TerminalExitReason, TerminalLineRecord, TerminalLocation, TerminalOrigin,
} from "@dispatch/shared";
import type { RunOutput } from "../run-output.js";
import type { ShellFlavour, ShellProcess } from "./shell.js";
import type { RunTerminalResult, TerminalLine } from "./types.js";

/** A terminal's id: its chat and its name. Reopening a name gets the same one back. */
export function terminalKey(chatId: string, name: string): string {
  return `${chatId}::${name}`;
}

export interface Terminal {
  id: string;
  /** Filename-safe id for this shell's persisted transcript. */
  logId: string;
  chatId: string;
  projectId?: string;
  origin: TerminalOrigin;
  name: string;
  cwd: string;
  status: "live" | "exited";
  busy: boolean;
  lastCommand?: string;
  lastExitCode: number | null;
  createdAt: number;
  updatedAt: number;
  /** Last output/command touch — what `since` filters and the sweep read. */
  lastActivityAt: number;
  /** Retained transcript size, counting what's already on disk. */
  lines: number;
  bytes: number;
  /** Output lines written but not yet flushed to the transcript. */
  unflushed: TerminalLineRecord[];
  proc: ShellProcess;
  /** Markers of commands whose {@link stderrEnd} line has yet to arrive: one that timed out still prints it. */
  stderrDue: Set<string>;
  /** Partial line buffers per stream (chunks split mid-line). */
  stdoutBuf: string;
  stderrBuf: string;
  scrollback: TerminalLine[];
  /** Serializes runs on this terminal (each waits for the previous marker). */
  queue: Promise<unknown>;
  /** The in-flight run's marker resolver, if any. `exited`: the shell died under it. */
  pending?: {
    marker: string;
    resolve: (r: { exitCode: number | null; cwd: string; exited?: boolean }) => void;
    /** Everything the command wrote to stderr has arrived. */
    stderrEnded: () => void;
    output: RunOutput;
    /** Stop / restart the command's deadline while the transport is stalled. */
    pause?: () => void;
    resume?: () => void;
  };
  /** Set while the backend's transport is stalled (its handle's `stalled` event). */
  stall?: { since: number; detail?: string };
  /** Its record was deleted while it was being killed, so the kill must not archive it. */
  purged?: boolean;
  /** Why the shell ended, when its backend said. */
  exitReason?: TerminalExitReason;
  /**
   * Set on a shell opened in place of one of the same name that had ENDED —
   * the agent's cwd and env did not survive, and nothing else tells it.
   * Delivered (with `notice`) on the next result, then cleared.
   */
  respawnNotice?: string;
  /** How the shell this one replaces ended. Handed on by one that never started, until one does. */
  replaced?: string;
  /** Stops waiting on an in-flight `beforeRun` when the shell goes away under it. */
  hookStop?: () => void;
  /** Set while a `background` command holds this shell (see `run`). */
  background?: {
    command: string;
    since: number;
    notify: boolean;
    /**
     * What of it was stopped on purpose, and until when its end is put down to that.
     * `itself`: the command's own process, not something it started. See `BackgroundEnds.stopping`.
     */
    stops?: { itself: boolean; until: number }[];
  };
  /**
   * The id of the run this shell took last, while it holds it. The record
   * itself lives in `RunsInFlight`, because a run can outlive its
   * hold on the shell: a backgrounded or cancelled command's `afterRun` runs
   * detached, after the shell is free and possibly busy with the next run.
   */
  runId?: string;
  /** The probe dialect THIS shell speaks — a backend's bash under a Windows host. */
  flavour: ShellFlavour;
  /** A command was sent that has not reported back, so `cwd` may be out of date. It stays set when that command timed out. */
  adrift?: boolean;
  /** A command has been written, so a PowerShell has compiled its stdin helper (see `commandWrite`). */
  wroteCommand?: boolean;
  /** Where it runs, when a backend was involved (see {@link TerminalLocation}). */
  location?: TerminalLocation;
  /** The registered backend actually serving this shell (not set on a fallback). */
  backendId?: string;
  /** That backend, for its per-run hooks. */
  backend?: TerminalBackend;
  /**
   * The location this shell was opened FOR — the agent's `location`, else what
   * the chat → project → local rule resolved to. Unset only while a shell with
   * no explicit location is still resolving. What a later `location` is
   * compared against; a fallback keeps the id it asked for, so asking for the
   * same place again is not "a different location".
   */
  placement?: string;
  /** Delivered with the next run result, then cleared. */
  notice?: string;
  /**
   * Why this shell never started: its backend could not supply one and
   * refuses a local fallback. Every run queued on it fails with this.
   */
  failure?: string;
  /**
   * While a backend spawn is in flight: gives up on it now, with this reason
   * — its backend just reported `offline`, so waiting out the timeout could
   * only end the same way two minutes later.
   */
  cutConnect?: (why: string) => void;
}

/**
 * A run that is not over yet. Held apart from its {@link Terminal}: a run can
 * outlive its hold on the shell, while a backgrounded or cancelled command's
 * detached `afterRun` brings its changes back.
 */
export interface InFlightRun {
  runId: string;
  term: Terminal;
  startedAt: number;
  command: string;
  background: boolean;
  /** Its backend's `afterRun` has yet to settle — the run is not over until it has. */
  afterPending: boolean;
}

/**
 * Stands in for a shell whose backend is still provisioning. Nothing is ever
 * written to it — runs queue behind the connect — so all it has to do is
 * notice being killed, and tell the backend to give up via the signal.
 */
export class ConnectingShell implements ShellProcess {
  readonly abort = new AbortController();
  killed = false;
  readonly stdin = {
    write: (): void => {
      throw new Error("Terminal is still connecting.");
    },
  };
  readonly stdout = { on: (): void => {} };
  readonly stderr = { on: (): void => {} };
  kill(): void {
    this.killed = true;
    this.abort.abort();
  }
  on(): void {}
}

/**
 * How core stopped waiting on a command it meant to write. `backgrounded` is
 * the early return; `not-written` never reached the shell (a dead stdin, a
 * caller that had already cancelled).
 */
export interface RunEnd {
  result: RunTerminalResult;
  outcome: TerminalAfterRunInfo["outcome"] | "backgrounded" | "not-written";
  durationMs: number;
}
