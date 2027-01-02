/**
 * What a caller of the terminals gives and gets: the service's options, the
 * arguments and result of a run, and the news of a background command that ended.
 */
import type { TerminalBackend, TerminalBackendFallback, TerminalExitReason, TerminalOrigin } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { Store } from "../../store/index.js";
import type { KillTreeFn, ShellFlavour, SpawnShell } from "./shell.js";

/**
 * What the selection rule decided for one chat — supplied by the
 * `TerminalBackendRegistry`, narrowed here so tests can fake it.
 */
export interface TerminalBackendResolution {
  /** The id the chat → project → `local` rule produced. */
  requested: string;
  /** The registered backend `requested` names. Absent for `local` AND for a missing one. */
  backend?: TerminalBackend;
  /** `requested` names no registered backend (its plugin is uninstalled or off). */
  missing?: boolean;
  /**
   * Set with `missing` when `requested` is not even an id THIS version can
   * read — a newer one wrote it to shared config. Fails closed.
   */
  unreadable?: boolean;
  /**
   * What to do when `requested` cannot supply a shell — the backend's own
   * policy, or for a missing one what it declared when last registered.
   * Absent ⇒ `local`.
   */
  fallback?: TerminalBackendFallback;
  /**
   * The backend's label in force (an `updateBackend` may have changed it), or
   * a missing backend's last-known one; absent when it was never seen.
   */
  label?: string;
  /**
   * Set when `requested` is registered but reports `offline`: the reason. No
   * `backend` comes with it, so nothing is spawned — the shell fails now,
   * under `fallback`, instead of after the spawn timeout.
   */
  offline?: string;
  /** The project's primary checkout, handed to the backend's spawn. */
  repoPath?: string;
  /** The chat's worktree, when it has one, handed to the backend's spawn. */
  worktreePath?: string;
  /** The branch checked out at the chat's root, handed to the backend's spawn. */
  branch?: string;
  /** Core's agent-facing note for this backend (where the shell runs, what that means). */
  note?: string;
}

/** The registry, as TerminalService sees it. */
export interface TerminalBackendSource {
  /** Registered backends. */
  readonly size: number;
  /**
   * Whether this chat's shell needs resolving at all. False ⇒ the synchronous
   * local path, exactly as before backends existed. Optional so a fake can
   * leave it out, in which case `size > 0` decides.
   */
  wantsResolve?(ident: { chatId: string; projectId?: string }): boolean;
  /** Whether the chat or its project names another machine, so far as is known without waiting. */
  belongsElsewhere?(ident: { chatId: string; projectId?: string }): boolean;
  /** `location` is the agent's per-terminal pick; absent ⇒ the chat → project → local rule. */
  resolve(ident: { chatId: string; projectId?: string }, location?: string): Promise<TerminalBackendResolution>;
}

/** How long a backend's spawn may take before the shell falls back to local. */
export const DEFAULT_BACKEND_SPAWN_TIMEOUT_MS = 120_000;
export const MAX_BACKEND_SPAWN_TIMEOUT_MS = 600_000;

export interface TerminalServiceDeps {
  spawn?: SpawnShell;
  /** Which probe dialect the injected `spawn` speaks; defaults to this platform's. */
  flavour?: ShellFlavour;
  genId?: () => string;
  now?: () => number;
  killTree?: KillTreeFn;
}

export interface TerminalServiceOptions {
  bus: EventBus;
  /** Max concurrent shells per chat (default 8). */
  maxPerChat?: number;
  /** Retained output lines per terminal for reconnect scrollback (default 500). */
  scrollbackCap?: number;
  /**
   * Durable roster + transcripts. Without it the service behaves exactly as it
   * did before — in-memory only — which is what every unit test wants.
   */
  store?: Store;
  /** How long a transcript is kept before the sweep drops it (default 7 days). */
  retentionMs?: number;
  /** Write-behind flush cadence for output lines (default 1s). */
  flushIntervalMs?: number;
  /**
   * The most one command's deadline may be paused by transport stalls, in
   * total (default `DEFAULT_STALL_PAUSE_MAX_MS`). Past it the clock runs
   * again even while stalled, so a backend that says `stalled` and then never
   * `resumed` nor `exit` cannot hang a call forever.
   */
  stallPauseMaxMs?: number;
  /** Plugin terminal backends. Absent (or empty) ⇒ every shell is local. */
  backends?: TerminalBackendSource;
  /**
   * Env overlay for a LOCAL shell (its owner tag, and SSH_AUTH_SOCK for the
   * chat's ssh-agent). Sync because opening a shell is: it reads what the chat's
   * session already set up, and a chat with nothing set up yet gets none.
   */
  envFor?: (chatId: string, projectId: string | undefined, name: string) => Record<string, string> | undefined;
  deps?: TerminalServiceDeps;
}

/** One buffered output line (for reconnect scrollback). */
export interface TerminalLine {
  stream: "command" | "stdout" | "stderr";
  chunk: string;
  ts: number;
}

/**
 * A `background` command that has ended — what `TerminalService.onBackgroundEnd`
 * listeners and `TerminalService.waitForBackground` callers hear.
 */
export interface BackgroundEnd {
  chatId: string;
  terminalId: string;
  name: string;
  command: string;
  /** Null when the shell died under it (or was closed) and no exit code came back. */
  exitCode: number | null;
  /**
   * `finished`: the command returned. `shell-exited`: the shell itself died
   * under it — a crash, a lost backend. `closed`: the terminal was closed on
   * purpose (a human, the chat's teardown) — nobody needs telling about that.
   * `stopped`: a process it was running was, which is no more news than that.
   */
  outcome: "finished" | "shell-exited" | "closed" | "stopped";
  durationMs: number;
  /** Its last few output lines, at most {@link BACKGROUND_TAIL_LINES}. */
  tail: string;
  /** The agent asked to hear about it (`notifyOnExit`, default on). */
  notify: boolean;
  /**
   * A `TerminalService.waitForBackground` caller was parked on this
   * command and has already been handed it — an announcement as well would
   * tell the agent the same thing twice, the second time after it moved on.
   */
  claimed: boolean;
}

/** A process in a chat's terminal that is being stopped on purpose. */
export interface StoppedProcess {
  chatId: string;
  terminal: string;
  pid: number;
  ppid?: number;
  startedAt?: number;
}

/** How many trailing output lines a {@link BackgroundEnd} carries. */
export const BACKGROUND_TAIL_LINES = 12;

/** Arguments for a single `run`. */
export interface RunTerminalArgs {
  chatId: string;
  /** Project the chat belongs to — recorded so the catalog can scope by it. */
  projectId?: string;
  /** Who is opening this shell. Default `"agent"` (the MCP tool's caller). */
  origin?: TerminalOrigin;
  name: string;
  command: string;
  /** Default cwd for a first-time spawn of this terminal (worktree / repo). */
  cwd?: string;
  timeoutMs?: number;
  /** Cancels the wait (session abort) — the shell stays alive. */
  signal?: AbortSignal;
  /**
   * Start the command and return immediately, without waiting for it to finish.
   * For things that never finish on purpose — a dev server, a watcher, a tail.
   * Output keeps streaming into this terminal's scrollback (readable with
   * `tail()`), and the shell stays busy until the command actually exits.
   */
  background?: boolean;
  /**
   * For a `background` command: whether its END is announced
   * (`TerminalService.onBackgroundEnd` listeners are told `notify`).
   * Default true. A finite job started in the background — a bake, a build, a
   * test grid — otherwise left the agent nothing to do but guess how long it
   * would take and sleep on the guess; see `terminal-exit-notice.ts`.
   */
  notifyOnExit?: boolean;
  /**
   * Where a NEW shell for this name runs — `local` or a backend id — chosen by
   * the agent per terminal. Validated against the allowed list by the caller.
   * Fixed for the shell's life: a different one for a live shell is refused
   * (see `TerminalService.run`). Absent ⇒ the chat → project → local rule.
   */
  location?: string;
}

/** Where a run actually happened, as a result reports it. */
export interface TerminalRanOn {
  /** `local`, or the backend id serving the shell. A fallback reports `local`. */
  id: string;
  label: string;
  /** Set when the shell is local only because `label`'s backend could not serve it. */
  fallbackFrom?: string;
}

/** Result surfaced to the agent (and logged). */
export interface RunTerminalResult {
  output: string;
  exitCode: number | null;
  cwd: string;
  /** Set when the run could not complete (cap hit / timeout / cancelled). */
  error?: string;
  timedOut?: boolean;
  /** True when this returned early because `background` was requested. */
  backgrounded?: boolean;
  /**
   * Said ONCE per shell, on the first result after it opened: where it runs
   * (a backend's note) or why it is not running where the chat asked (a
   * fallback) — and, when it replaced a shell of the same name that ended,
   * that its cwd and environment started over.
   */
  notice?: string;
  /**
   * The shell ended under this command, with the reason its backend gave. A
   * `transport-lost` or `killed` reason also sets `error`: the command's
   * outcome is unknown, or it did not finish.
   */
  shellExit?: TerminalExitReason;
  /**
   * Where this run happened. Set whenever a backend is in play for the chat
   * (one is registered, or the shell asked for one), so on an install with no
   * backend plugin a result is exactly what it always was.
   */
  ranOn?: TerminalRanOn;
  /**
   * The serving backend's `beforeRun` refused the command, so it was never
   * written to the shell; `error` says why.
   */
  refused?: boolean;
  /**
   * Lines about this run for the agent: the serving backend's `beforeRun` /
   * `afterRun` notices in that order, and core's own (a stall it waited out).
   */
  notices?: string[];
}
