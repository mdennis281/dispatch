/**
 * Graceful shutdown for the server process.
 *
 * Nothing in the app tore down on a kill signal before this: `services.dispose()`
 * (and with it `runner.stopAll()`, the broker teardown, and the persistent
 * shells) only runs from Fastify's `onClose`, which only fires if someone calls
 * `app.close()`. A bare `taskkill`/Ctrl-C therefore left every subApp dev server
 * running as an orphan — exactly the state the Ports & processes panel exists to
 * clean up after.
 *
 * ── Why stdin and not just SIGTERM ──────────────────────────────────────────
 * Windows has no POSIX signal delivery: `process.kill(pid, 'SIGTERM')` maps to
 * `TerminateProcess`, which kills abruptly and never runs a handler. So the
 * desktop shell — which owns this process — asks over stdin instead, and only
 * escalates to a tree-kill if the grace window expires. SIGINT/SIGTERM are still
 * wired for the terminal (`pnpm start`) and POSIX cases.
 *
 * ── Why the shells are reaped FIRST, and then again on `exit` ───────────────
 * `services.dispose()` did kill the persistent shells — as its LAST step, behind
 * `runner.stopAll()`, `broker.dispose()` and `harnesses.dispose()`, inside the
 * grace window below. Miss that window and `exit(1)` fires with every shell
 * still running; `launch.py` then waits its own 25s and calls `proc.kill()`,
 * which on Windows is a `TerminateProcess` on the SERVER ALONE. Every
 * `powershell.exe` it spawned, and every dev server under those, survives —
 * holding its port, invisible, with nothing left that knows it exists.
 *
 * That makes the shells the one teardown step whose omission is externally
 * visible, so they go first (`reapTerminals`, awaited with its own budget) and
 * again from a synchronous `exit` handler that no async teardown can outrun.
 * Both are idempotent; running the reap twice costs nothing and skipping it
 * costs a port.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { envNames, envVar } from "./config.js";
import { flushLogs, logger } from "./log.js";

const log = logger("shutdown");

/**
 * How long the final log flush may hold the exit. Short: the `exit` handler in
 * log.ts writes whatever is still buffered synchronously anyway, so this only
 * decides whether an append already in flight gets to land first.
 */
const LOG_FLUSH_BUDGET_MS = 2_000;

/** How long teardown gets before we stop being polite. */
export const SHUTDOWN_GRACE_MS = 20_000;

/**
 * How long the shell reap gets before the rest of teardown starts anyway.
 *
 * Deliberately a fraction of the grace window: this is a `taskkill` per shell
 * plus a flush of buffered output, all local, and the point of moving it to the
 * front is that it finishes long before anything slow. A reap that somehow
 * wedges must not become the new reason teardown is cut off — the `exit`
 * backstop covers whatever it didn't reach.
 */
export const REAP_BUDGET_MS = 5_000;

/**
 * Exit status that means "start me again", as agreed with `tools/app/launch.py`.
 *
 * 75 is EX_TEMPFAIL from sysexits.h, "try again later", so it cannot be
 * confused with a clean stop (0), a STOP whose grace timer gave up (1), or a
 * crash. A restart exits with it however its teardown went. The supervisor also
 * relaunches if the process dies before it can say so, going by the restart
 * marker; a server that dies with no restart asked for stays down.
 */
export const RESTART_EXIT_CODE = 75;

export interface ShutdownOptions {
  graceMs?: number;
  /** Injected for tests so nothing actually exits the process. */
  exit?: (code: number) => void;
  /**
   * Injected for tests. Real implementation tree-kills SYNCHRONOUSLY — see
   * {@link syncKillTree} for why an `exit` handler leaves no other option.
   */
  killTreeSync?: (pid: number) => void;
  /** Injected for tests. Real value: does the launcher relaunch on {@link RESTART_EXIT_CODE}? */
  restartable?: boolean;
}

/**
 * Tree-kill a pid with a BLOCKING call.
 *
 * `tree-kill` (what everything else in the app uses) spawns `taskkill` and
 * reports back through a callback — so from inside a `process.on("exit")`
 * handler it never runs at all: the event loop is finished, and the process is
 * gone before the spawn is serviced. `execFileSync` is the only shape that
 * completes there, which is exactly why this duplicates a primitive that
 * already exists rather than reusing it.
 */
function syncKillTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      // `/T` is the whole point: without it this kills the shell and leaves the
      // dev server it started holding the port.
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 2_000,
      });
    } else {
      // Negative pid = the process GROUP, the POSIX equivalent of `/T`.
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    /* already dead, never existed, or not ours — nothing better to try */
  }
}

/**
 * Wire signal + stdin shutdown onto `app`. Idempotent per call: the first
 * trigger wins and later ones are ignored, so a SIGINT during teardown can't
 * re-enter `app.close()`.
 */
export function installShutdown(
  app: FastifyInstance,
  opts: ShutdownOptions = {},
): () => Promise<void> {
  const graceMs = opts.graceMs ?? SHUTDOWN_GRACE_MS;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const killTreeSync = opts.killTreeSync ?? syncKillTree;
  let closing: Promise<void> | undefined;

  // Read once, then removed: they are the launcher talking to THIS process.
  // Left in place, every shell and sub-app we spawn inherits them, and a dev
  // instance started from one offered a Restart nobody would complete and
  // wrote its marker over the installed app's.
  const restartable = opts.restartable ?? envVar(process.env, "RESTART") === "1";
  const restartMarker = envVar(process.env, "RESTART_MARKER");
  for (const name of [...envNames("RESTART"), ...envNames("RESTART_MARKER")]) delete process.env[name];

  /**
   * Flush every shell's buffered output and kill it — the first thing teardown
   * does, and bounded so it can never be the step that eats the grace window.
   * A server built without services (the unit tests) simply has nothing to reap.
   */
  const reapTerminals = async (): Promise<void> => {
    const terminals = app.services?.terminals;
    if (!terminals) return;
    // The catch goes on the reap ITSELF, not around the race. If the budget
    // wins, the race stops looking at this promise but the promise keeps
    // running — and a rejection arriving after that is an unhandled rejection,
    // which `installCrashNet` records as a crash. A shutdown that reports
    // itself as a crash is worse than the slow reap it was reporting.
    const reaped = terminals.reap().catch(log.swallow("error reaping shells", undefined, { level: "error" }));
    await Promise.race([
      reaped,
      new Promise((r) => setTimeout(r, REAP_BUDGET_MS).unref?.()),
    ]);
  };

  /**
   * Every plugin's `onShutdown`, told whether this is a restart or a stop —
   * the one thing `services.dispose()` cannot know, which is why it is asked
   * here and not there. Bounded by the plugins' own shared budget
   * (`PLUGIN_SHUTDOWN_BUDGET_MS`); `plugins.dispose()` later joins this same
   * pass instead of running the hooks a second time.
   */
  const shutDownPlugins = async (reason: "restart" | "stop"): Promise<void> => {
    const plugins = app.services?.plugins;
    if (!plugins) return;
    await plugins.shutdown(reason).catch(
      log.swallow("error running plugin shutdown hooks", undefined, { level: "error" }),
    );
  };

  /**
   * The last line of defence: whatever pids the service still reports LIVE when
   * this process is on its way out, killed synchronously.
   *
   * Registered unconditionally because the paths that reach here are the ones
   * that skipped everything else — the grace timer's `exit(1)`, a `process.exit`
   * from elsewhere, a normal end after teardown already ran (where this finds an
   * empty list and does nothing).
   */
  process.on("exit", () => {
    const live = app.services?.terminals?.livePids?.() ?? [];
    for (const { pid } of live) killTreeSync(pid);
  });

  const close = (
    reason: string,
    restart?: { resumeAgents: boolean },
  ): Promise<void> => {
    if (closing) return closing;
    const began = Date.now();
    log.info("shutting down", { reason, ...(restart ? { restart: true } : {}) });
    if (restart) {
      // Only here, past the `closing` check: this call owns the teardown. If
      // it were set by the route instead, a Restart(resume off) arriving while a
      // Stop was already tearing down would cancel THAT stop's resume tickets.
      if (!restart.resumeAgents) app.services?.restartResume?.skipNextCapture();
      // Synchronously, before the listener closes: from that moment until the
      // next server answers, this marker is the only thing telling the launcher
      // the port is dark on purpose (see `read_runtime` in launch.py).
      // It holds our pid because the launcher acts on it: it may kill and
      // relaunch the server the marker names, and only that one.
      if (restartMarker) {
        try {
          writeFileSync(restartMarker, String(process.pid));
        } catch {
          /* worst case is the old race, not a failed restart */
        }
      }
    }
    // Tell every connected client FIRST, while the sockets are still up. A tab
    // that only sees its socket die can't tell a deliberate stop from a crash,
    // and would reconnect-loop forever — which in host mode means someone's
    // phone across the house spinning at a server that isn't coming back.
    // Guarded because `installShutdown` is also called on apps built for tests.
    try {
      app.services?.bus?.publish({
        type: "server-shutdown",
        reason,
        ...(restart ? { restarting: true } : {}),
      });
    } catch {
      /* no bus (or a listener threw) — teardown matters more than the notice */
    }
    closing = (async () => {
      // A wedged dispose (a hung `git`, a docker compose that won't stop) must
      // not strand the process forever — the shell would tree-kill us anyway,
      // and exiting on our own terms at least lets the rest of teardown land.
      const timer = setTimeout(() => {
        // The `exit` handler in log.ts flushes this synchronously on the way out.
        log.error("teardown exceeded the grace window; exiting anyway", { graceMs });
        // Still a restart if that is what was asked for. This was a flat
        // `exit(1)`, which the launcher reads as "stay down": a restart whose
        // teardown ran a second long left the app off until somebody noticed.
        exit(restart ? RESTART_EXIT_CODE : 1);
      }, graceMs);
      timer.unref();
      // BEFORE `app.close()`, deliberately. Inside it, this is the last step of
      // `services.dispose()` and the first casualty of the timer above.
      // The plugin hooks run alongside: both are bounded, and a Restart waits
      // on the slower of the two rather than on their sum.
      await Promise.all([reapTerminals(), shutDownPlugins(restart ? "restart" : "stop")]);
      try {
        await app.close();
      } catch (err) {
        log.error("error during teardown", { err });
      }
      clearTimeout(timer);
      log.info(restart ? "shutdown complete; restarting" : "shutdown complete", { ms: Date.now() - began });
      // Let the last batch land before the exit. Bounded, and never a reason
      // to hang: what doesn't make it is written by the `exit` handler.
      await Promise.race([
        flushLogs().catch(() => undefined),
        new Promise((r) => setTimeout(r, LOG_FLUSH_BUDGET_MS).unref?.()),
      ]);
      exit(restart ? RESTART_EXIT_CODE : 0);
    })();
    return closing;
  };

  process.once("SIGINT", () => void close("SIGINT"));
  process.once("SIGTERM", () => void close("SIGTERM"));

  // The in-app Stop button's only route to teardown (see routes/shutdown.ts).
  // Decorated here rather than in `buildApp` so that a server which was never
  // wired for shutdown can't be asked to perform one.
  //
  // Guarded because this function's real contract is "anything with close()" —
  // the unit tests hand it a two-line stand-in, and requiring a whole Fastify
  // instance just to test signal handling would be a worse trade than this `if`.
  if (typeof app.decorate === "function") {
    app.decorate("requestShutdown", (reason: string) => close(reason));
    // Restart is the same teardown with a different exit status, which only
    // means anything if whatever started us is waiting to read it. The launcher
    // says so with DISPATCH_RESTART=1. Without it (`pnpm dev`, `pnpm start`, a
    // launcher older than this) exiting 75 is just a stop, and a Restart button
    // that leaves the server down is the dead end it was meant to replace. So
    // there's no decoration, and the route refuses.
    if (restartable) {
      app.decorate("requestRestart", (reason: string, resumeAgents: boolean) =>
        close(reason, { resumeAgents }),
      );
    }
    // Lets the routes refuse a second stop or restart instead of answering
    // `ok` to a request that `close` is about to ignore.
    app.decorate("shuttingDown", () => closing !== undefined);
  }

  // Only when a parent process owns us (the desktop shell sets this). Reading
  // stdin unconditionally would hold the event loop open for a plain terminal run.
  if (envVar(process.env, "IPC") === "1") {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (String(chunk).includes("shutdown")) void close("desktop request");
    });
    // Parent vanished (crash / force-quit) — tear down rather than linger and
    // keep holding the port and every subApp it spawned.
    process.stdin.on("end", () => void close("stdin closed"));
    process.stdin.on("error", () => void close("stdin error"));
    process.stdin.resume();
  }

  return () => close("programmatic");
}
