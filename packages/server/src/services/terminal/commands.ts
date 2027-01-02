/**
 * Running one command in a shell that is there: the write, the wait for its probe,
 * the deadline and what pauses it, the interrupts, and a backend's run hooks around
 * it. Which shell, and whether it is free, is decided before it gets here
 * (`TerminalService.run`).
 */
import { nanoid } from "nanoid";
import {
  LOCAL_TERMINAL_BACKEND, TERMINAL_RUN_HOOK_MAX_TIMEOUT_MS, TERMINAL_RUN_HOOK_TIMEOUT_MS,
  type TerminalAfterRunInfo, type TerminalBackend,
} from "@dispatch/shared";
import { RunOutput } from "../run-output.js";
import type { BackgroundEnds } from "./background.js";
import type { RunsInFlight } from "./runs.js";
import { commandWrite, probeLine } from "./shell.js";
import type { InFlightRun, RunEnd, Terminal } from "./state.js";
import { labelOf, lostRunText, stallNotice } from "./text.js";
import {
  BACKGROUND_TAIL_LINES,
  type RunTerminalArgs, type RunTerminalResult, type TerminalBackendSource, type TerminalLine, type TerminalRanOn,
} from "./types.js";

/** A distinctive prefix + a per-run nonce → a marker that can't collide with
 *  real command output. The marker line the shell prints after each command is
 *  `<prefix><nonce>|<exit>|<ok>|<cwd>` (cwd last; a path may itself contain `|`). */
const SENTINEL_PREFIX = "CMTERMSENTINEL_";

/**
 * How long, in total, transport stalls may pause one command's deadline. A
 * stall is "not given up yet", and a backend whose half-open connection never
 * resolves would otherwise leave the call waiting forever (review on #476).
 */
export const DEFAULT_STALL_PAUSE_MAX_MS = 600_000;

/** Default per-command timeout (10 min) — a runaway build shouldn't wedge a run. */
const DEFAULT_TIMEOUT_MS = 600_000;

/**
 * How long a finished command waits for the end of its stderr. Both streams
 * come down the same connection, so it only runs out for a shell whose stderr
 * goes elsewhere (`exec 2>err.log`), which never says it has ended.
 */
const STDERR_GRACE_MS = 1_000;

/** How a run hook ended, as {@link CommandRunner.callHook} reports it. */
type HookOutcome<T> =
  | { kind: "done"; value: T }
  | { kind: "threw"; message: string }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "exited" };

/** A hook's notices, minus anything that is not a non-empty string. */
function cleanNotices(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  return lines.filter((l): l is string => typeof l === "string" && l.trim() !== "").map((l) => l.trimEnd());
}

/**
 * What `afterRun` leaves for the result. The command already ran, so a hook
 * that fails is a NOTICE, never a failed run — but it is said, because it
 * usually means changes the command made over there did not come back.
 */
function afterNotices(o: HookOutcome<unknown>, label: string, ms: number): string[] {
  switch (o.kind) {
    case "done":
      return cleanNotices((o.value as { notices?: unknown } | undefined)?.notices);
    case "threw":
      return [`${label} failed after the command ran: ${o.message}`];
    case "timeout":
      return [`${label} did not finish its after-run step within ${Math.round(ms / 1000)}s.`];
    default:
      return [];
  }
}

/** What running a command needs of the service. */
export interface CommandDeps {
  /** The shells still held: one that is not here has been closed. */
  terminals: ReadonlyMap<string, Terminal>;
  inFlight: RunsInFlight;
  background: BackgroundEnds;
  backends?: TerminalBackendSource;
  now(): number;
  genId(): string;
  stallPauseMaxMs: number;
  record(term: Terminal, stream: TerminalLine["stream"], chunk: string): void;
  publishUpdate(term: Terminal): void;
}

export class CommandRunner {
  constructor(private readonly deps: CommandDeps) {}

  /** Write one command + its sentinel probe, and resolve when the marker lands. */
  exec(term: Terminal, args: RunTerminalArgs): Promise<RunTerminalResult> {
    // Taken here, at the run that will actually report back — not when the
    // shell opened, which for a UI-opened terminal may be long before any
    // agent ran anything in it.
    const notice = [term.notice, term.respawnNotice].filter(Boolean).join("\n\n") || undefined;
    term.notice = undefined;
    term.respawnNotice = undefined;
    // No `ranOn`: it ran nowhere, and naming the backend would say it had.
    if (term.failure) {
      return Promise.resolve({ output: "", exitCode: null, cwd: term.cwd, error: term.failure });
    }
    const run = this.execInner(term, args);
    const ranOn = this.ranOn(term);
    return notice || ranOn
      ? run.then((r) => ({ ...r, ...(notice ? { notice } : {}), ...(ranOn ? { ranOn } : {}) }))
      : run;
  }

  /**
   * Where this shell's commands run, for the result — or undefined on an
   * install where no backend is in play, so those results stay byte-identical.
   */
  private ranOn(term: Terminal): TerminalRanOn | undefined {
    const loc = term.location;
    if (!loc) {
      if (!this.deps.backends?.size) return undefined;
      return { id: LOCAL_TERMINAL_BACKEND, label: "this machine" };
    }
    if (loc.state === "fallback") {
      return { id: LOCAL_TERMINAL_BACKEND, label: "this machine", fallbackFrom: loc.label };
    }
    return { id: loc.backend, label: loc.label };
  }

  private execInner(term: Terminal, args: RunTerminalArgs): Promise<RunTerminalResult> {
    if (term.status === "exited") {
      return Promise.resolve({
        output: "",
        exitCode: null,
        cwd: term.cwd,
        error: "Terminal has exited.",
      });
    }
    // Only a shell a backend is SERVING has hooks — never a fallback, never a
    // local shell — and a backend that declares neither takes the very path
    // every shell took before hooks existed.
    const backend = term.backend;
    if (backend?.beforeRun || backend?.afterRun) return this.execHooked(term, args, backend);
    this.beginRun(term, args.command, { background: Boolean(args.background) });
    return this.writeAndWait(term, args).then((end) => end.result);
  }

  /** Mark the shell busy with `command` and echo it into the read-only stream. */
  private beginRun(term: Terminal, command: string, opts: { runId?: string; background?: boolean } = {}): void {
    term.busy = true;
    term.lastCommand = command;
    term.updatedAt = this.deps.now();
    const rec: InFlightRun = {
      runId: opts.runId ?? nanoid(),
      term,
      startedAt: term.updatedAt,
      command,
      background: opts.background === true,
      afterPending: false,
    };
    term.runId = rec.runId;
    this.deps.inFlight.add(rec);
    // The run this shell held before is no longer its current one — over now,
    // unless its own `afterRun` is still bringing changes back.
    this.deps.inFlight.settleRuns(term);
    this.deps.inFlight.emitRun("started", rec);
    this.deps.publishUpdate(term);
    // Echo the command into the read-only stream (piped shells don't echo input).
    this.deps.record(term, "command", command);
  }

  /**
   * A run on a shell whose backend has `beforeRun` / `afterRun`.
   *
   * `beforeRun` is awaited BEFORE the command is written and its time is not
   * charged to the command's timeout — the timer in `writeAndWait` only starts
   * at the write. That is the whole point of the hook over the stdin sniffing a
   * backend had to do before it existed: a sync that takes a minute used to eat
   * the command's own deadline, and a sync that FAILED could only print a
   * warning and let the command run against a stale checkout. Here a refusal
   * means the command never reaches the shell.
   */
  private async execHooked(term: Terminal, args: RunTerminalArgs, backend: TerminalBackend): Promise<RunTerminalResult> {
    const command = args.command;
    const label = labelOf(term);
    const hookMs = Math.min(
      TERMINAL_RUN_HOOK_MAX_TIMEOUT_MS,
      Math.max(1_000, backend.runHookTimeoutMs ?? TERMINAL_RUN_HOOK_TIMEOUT_MS),
    );
    const base = {
      runId: nanoid(),
      chatId: term.chatId,
      ...(term.projectId ? { projectId: term.projectId } : {}),
      terminal: term.name,
      command,
      cwd: term.cwd,
      background: Boolean(args.background),
    };
    // Before-hook lines, then whatever core said about the run itself (a
    // stall), then after-hook lines — the order things happened in.
    const notices: string[] = [];
    const afterLines: string[] = [];
    const withNotices = (r: RunTerminalResult): RunTerminalResult => {
      const all = [...notices, ...(r.notices ?? []), ...afterLines];
      return all.length ? { ...r, notices: all } : r;
    };
    // The SAME id the hooks get, so a backend can pair what `runs()` / `onRun`
    // report with its own `beforeRun` / `afterRun`.
    this.beginRun(term, command, { runId: base.runId, background: base.background });

    if (backend.beforeRun) {
      const before = await this.callHook(term, args.signal, hookMs, true, (signal) =>
        backend.beforeRun!({ ...base, signal }),
      );
      let refusal: string | undefined;
      if (before.kind === "done") {
        notices.push(...cleanNotices(before.value?.notices));
        if (typeof before.value?.refuse === "string") {
          refusal = before.value.refuse.trim() || `${label} refused to run this command.`;
        }
      } else if (before.kind === "threw") {
        refusal = `${label} could not prepare this command, so it was not run: ${before.message}`;
      } else if (before.kind === "timeout") {
        refusal = `${label} did not finish preparing this command within ${Math.round(hookMs / 1000)}s, so it was not run.`;
      } else {
        // Nobody is waiting (a session interrupt) or there is no shell left to
        // write to — the same answers a run gives for those without a hook.
        this.endRun(term, null);
        return withNotices({
          output: "",
          exitCode: null,
          cwd: term.cwd,
          error: before.kind === "cancelled" ? "Cancelled (session interrupted)." : "Terminal has exited.",
        });
      }
      this.recordNotices(term, label, notices);
      if (refusal !== undefined) {
        this.deps.record(term, "stderr", `[dispatch] Not run: ${refusal}`);
        this.endRun(term, null);
        return withNotices({ output: "", exitCode: null, cwd: term.cwd, error: refusal, refused: true });
      }
    }

    // From here the run is not over until its `afterRun` has settled — inline
    // or detached. Without the hold, a backgrounded or cancelled command freed
    // the shell at its marker, the run read as ended, and a lock built on it
    // let a local `pnpm install` start while `afterRun` was still syncing the
    // command's changes into the same checkout.
    if (backend.afterRun) this.deps.inFlight.holdRun(base.runId);
    const release = (): void => this.deps.inFlight.releaseRun(base.runId);
    const after = backend.afterRun
      ? (end: RunEnd, callerSignal: AbortSignal | undefined): Promise<string[]> =>
          this.callHook(term, callerSignal, hookMs, false, (signal) =>
            backend.afterRun!({
              ...base,
              exitCode: end.result.exitCode,
              durationMs: end.durationMs,
              outcome: end.outcome as TerminalAfterRunInfo["outcome"],
              ...(end.outcome === "shell-exited" && end.result.shellExit
                ? { exitReason: end.result.shellExit }
                : {}),
              signal,
            }),
          ).then((o) => afterNotices(o, label, hookMs))
      : undefined;
    // The tail of a run nobody is waiting on any more — a backgrounded command
    // ending long after its result went back, or a cancelled one. Its notices
    // can only go to the transcript.
    const detached = (end: RunEnd): void => {
      if (!after) return;
      void after(end, undefined).then((lines) => {
        this.recordNotices(term, label, lines);
        release();
      });
    };

    const end = await this.writeAndWait(term, args, { holdBusy: Boolean(after), onLateEnd: detached });
    if (!after) return withNotices(end.result);
    // Never written: no `afterRun` will come. Backgrounded: `detached` releases
    // it when the command really ends.
    if (end.outcome === "not-written") release();
    if (end.outcome === "backgrounded" || end.outcome === "not-written") return withNotices(end.result);
    if (end.outcome === "cancelled") {
      detached(end);
      return withNotices(end.result);
    }
    const lines = await after(end, args.signal);
    this.recordNotices(term, label, lines);
    afterLines.push(...lines);
    release();
    if (term.status === "live") this.endRun(term, end.result.exitCode);
    return withNotices(end.result);
  }

  /** Free the shell after a hooked run that `writeAndWait` did not free itself. */
  private endRun(term: Terminal, exitCode: number | null): void {
    term.busy = false;
    term.lastExitCode = exitCode;
    term.updatedAt = this.deps.now();
    // A shell closed while its hook ran has already told the panel it is gone;
    // an update now would bring the row back.
    if (this.deps.terminals.get(term.id) === term) this.deps.publishUpdate(term);
    else this.deps.inFlight.settleRuns(term);
  }

  /** A backend's notices, into the transcript a human reads in the Terminals panel. */
  private recordNotices(term: Terminal, label: string, lines: readonly string[]): void {
    for (const line of lines) this.deps.record(term, "stderr", `[${label}] ${line}`);
  }

  /**
   * Call a run hook and wait for it — but never past `ms`, a cancelled caller,
   * or (with `stopOnExit`) the shell dying under it. Never rejects. The hook's
   * signal is aborted whenever core stops waiting for any reason but the hook
   * settling, so a well-behaved hook stops too.
   */
  private callHook<T>(
    term: Terminal,
    callerSignal: AbortSignal | undefined,
    ms: number,
    stopOnExit: boolean,
    fn: (signal: AbortSignal) => T | Promise<T>,
  ): Promise<HookOutcome<T>> {
    const ctl = new AbortController();
    return new Promise<HookOutcome<T>>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onCancel = (): void => settle({ kind: "cancelled" });
      const stop = (): void => settle({ kind: "exited" });
      const settle = (o: HookOutcome<T>): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCancel);
        if (term.hookStop === stop) term.hookStop = undefined;
        if (o.kind !== "done" && o.kind !== "threw") ctl.abort();
        resolve(o);
      };
      if (callerSignal?.aborted) return settle({ kind: "cancelled" });
      if (stopOnExit && term.status === "exited") return settle({ kind: "exited" });
      timer = setTimeout(() => settle({ kind: "timeout" }), ms);
      timer.unref?.();
      callerSignal?.addEventListener("abort", onCancel);
      if (stopOnExit) term.hookStop = stop;
      Promise.resolve()
        .then(() => fn(ctl.signal))
        .then(
          (value) => settle({ kind: "done", value }),
          (err: unknown) => settle({ kind: "threw", message: err instanceof Error ? err.message : String(err) }),
        );
    });
  }

  /** Report a command that is over, or whose shell ended under it. */
  private settleRun(
    term: Terminal,
    { exitCode, cwd, exited }: { exitCode: number | null; cwd: string; exited?: boolean },
    output: RunOutput,
    finish: (res: RunTerminalResult, outcome: RunEnd["outcome"]) => void,
  ): void {
    term.cwd = cwd || term.cwd;
    term.adrift = false;
    // A shell that ended under the command, with the reason its backend
    // gave. Without one this is what it always was — no exit code, no
    // error — because a local shell that ran `exit` is not a failure.
    const reason = exited ? term.exitReason : undefined;
    finish(
      {
        output: output.text(),
        exitCode,
        cwd: term.cwd,
        ...(reason ? { shellExit: reason } : {}),
        ...(reason && reason.kind !== "exited" ? { error: lostRunText(term, reason) } : {}),
      },
      exited ? "shell-exited" : "finished",
    );
  }

  /**
   * Write one command + its sentinel probe, and settle when the marker lands
   * (or the deadline, a cancel, or the shell's exit says to stop waiting).
   *
   * The deadline starts HERE, at the write — anything that ran before it (a
   * backend's `beforeRun`) is not the command's time. `hooked` is only passed
   * for a shell whose backend has run hooks: `holdBusy` keeps the shell busy
   * past the marker while `afterRun` is still to come, and `onLateEnd` hears
   * when a BACKGROUNDED command finally ends.
   */
  private writeAndWait(
    term: Terminal,
    args: RunTerminalArgs,
    hooked?: { holdBusy: boolean; onLateEnd: (end: RunEnd) => void },
  ): Promise<RunEnd> {
    const command = args.command;
    const marker = `${SENTINEL_PREFIX}${this.deps.genId()}`;
    let writtenAt = this.deps.now();

    return new Promise<RunEnd>((resolve) => {
      let settled = false;
      let returnedEarly = false;
      const cleanups: (() => void)[] = [];
      // Time this command spent with its transport stalled — paused out of
      // its deadline, and said in the result so a slow run is explained.
      let stalledMs = 0;
      let stalledFrom: number | undefined;
      // Fires when the pause budget runs out mid-stall: the clock restarts.
      let stallCap: ReturnType<typeof setTimeout> | undefined;
      let capped = false;
      const finish = (res: RunTerminalResult, outcome: RunEnd["outcome"]): void => {
        if (settled) return;
        settled = true;
        for (const c of cleanups) c();
        if (stalledFrom !== undefined) stalledMs += Date.now() - stalledFrom;
        stalledFrom = undefined;
        const r =
          stalledMs > 0 && outcome !== "not-written"
            ? { ...res, notices: [...(res.notices ?? []), stallNotice(term, stalledMs, capped)] }
            : res;
        term.pending = undefined;
        const bg = term.background;
        term.background = undefined;
        // Still busy while `afterRun` has yet to report on a command that is
        // over (or overran) — the caller frees it once that hook settles.
        term.busy = Boolean(
          hooked?.holdBusy && !returnedEarly && (outcome === "finished" || outcome === "timed-out"),
        );
        if (typeof r.exitCode === "number" || r.exitCode === null) {
          term.lastExitCode = r.exitCode;
        }
        term.updatedAt = this.deps.now();
        this.deps.publishUpdate(term);
        const end: RunEnd = { result: r, outcome, durationMs: this.deps.now() - writtenAt };
        if (returnedEarly) {
          if (outcome !== "not-written") {
            hooked?.onLateEnd(end);
            if (bg) this.deps.background.backgroundEnded(term, bg, end, output);
          }
          return;
        }
        resolve(end);
      };

      const output = args.background ? RunOutput.background(BACKGROUND_TAIL_LINES) : RunOutput.foreground();
      // Set once the command is over and only the end of its stderr is missing.
      let settleEnded: (() => void) | undefined;
      term.pending = {
        marker,
        output,
        stderrEnded: () => settleEnded?.(),
        resolve: (end) => {
          // The shell died while this waited: the command had finished by then.
          if (settleEnded) return settleEnded();
          const settle = (): void => this.settleRun(term, end, output, finish);
          if (end.exited || !term.stderrDue.has(marker)) return settle();
          settleEnded = settle;
          disarm();
          const grace = setTimeout(settle, STDERR_GRACE_MS);
          cleanups.push(() => clearTimeout(grace));
        },
        pause: () => {
          if (stalledFrom !== undefined || settled || capped) return;
          stalledFrom = Date.now();
          disarm();
          stallCap = setTimeout(spendBudget, Math.max(0, this.deps.stallPauseMaxMs - stalledMs));
          stallCap.unref?.();
        },
        resume: () => {
          if (stalledFrom === undefined || settled) return;
          if (stallCap) clearTimeout(stallCap);
          stallCap = undefined;
          stalledMs += Date.now() - stalledFrom;
          stalledFrom = undefined;
          arm();
        },
      };
      // The pause budget is spent while still stalled: count the stall up to
      // here and let the deadline run again. Any later stall no longer pauses.
      const spendBudget = (): void => {
        stallCap = undefined;
        if (stalledFrom === undefined || settled) return;
        stalledMs += Date.now() - stalledFrom;
        stalledFrom = undefined;
        capped = true;
        arm();
      };

      // Timeout: report partial output but keep the shell alive. A background
      // command has no deadline — never finishing is the point — and both the
      // timeout and the abort path below would clear `pending`/`background`,
      // marking the shell free while a dev server is still holding it.
      //
      // The deadline PAUSES while the backend's transport is stalled: a remote
      // blip is not the command being slow, and spending its deadline on one
      // turned a Wi-Fi hiccup into a "timed out" build that was still fine.
      const timeoutMs = args.timeoutMs && args.timeoutMs > 0 ? args.timeoutMs : DEFAULT_TIMEOUT_MS;
      let remaining = timeoutMs;
      let armedAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        if (args.background || timer || settled || settleEnded) return;
        armedAt = Date.now();
        timer = setTimeout(() => {
          timer = undefined;
          finish(
            {
              output: output.text(),
              exitCode: null,
              cwd: term.cwd,
              timedOut: true,
              error: `Command timed out after ${timeoutMs}ms (still running in the background).`,
            },
            "timed-out",
          );
        }, remaining);
      };
      const disarm = (): void => {
        if (!timer) return;
        clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
      };
      cleanups.push(disarm, () => {
        if (stallCap) clearTimeout(stallCap);
      });
      // Already stalled when it starts: the clock waits for `resumed` (or the
      // pause budget).
      if (term.stall) term.pending?.pause?.();
      else arm();

      // Session abort → stop waiting (shell survives for the next turn).
      const sig = args.background ? undefined : args.signal;
      if (sig) {
        const cancelled = (): RunTerminalResult => ({
          output: output.text(),
          exitCode: null,
          cwd: term.cwd,
          error: "Cancelled (session interrupted).",
        });
        if (sig.aborted) {
          finish(cancelled(), "not-written");
          return;
        }
        const onAbort = (): void => (settleEnded ? settleEnded() : finish(cancelled(), "cancelled"));
        sig.addEventListener("abort", onAbort);
        cleanups.push(() => sig.removeEventListener("abort", onAbort));
      }

      // The probe: the marker line `<marker>|<exit>|<ok>|<cwd>`, in whichever
      // dialect the shell under this terminal speaks.
      const probe = probeLine(marker, term.flavour);
      writtenAt = this.deps.now();
      try {
        term.proc.stdin.write(commandWrite(command, term.flavour, !term.wroteCommand, Boolean(args.background)));
        term.wroteCommand = true;
        // Not before: a run cancelled or lost by here has moved the shell nowhere.
        term.adrift = true;
        term.stderrDue.add(marker);
        term.proc.stdin.write(probe + "\n");
      } catch (err) {
        finish(
          {
            output: output.text(),
            exitCode: null,
            cwd: term.cwd,
            error: err instanceof Error ? err.message : String(err),
          },
          "not-written",
        );
        return;
      }

      // Backgrounded: hand the caller back the shell NOW. `pending` deliberately
      // stays armed — when the command does eventually exit, its marker lands,
      // `finish` runs, and the terminal reports itself free again.
      if (args.background) {
        term.background = { command, since: this.deps.now(), notify: args.notifyOnExit !== false };
        this.deps.publishUpdate(term);
        returnedEarly = true;
        resolve({
          result: { output: "", exitCode: null, cwd: term.cwd, backgrounded: true },
          outcome: "backgrounded",
          durationMs: 0,
        });
      }
    });
  }
}
