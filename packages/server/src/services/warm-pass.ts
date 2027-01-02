/**
 * The warm pass: the half of boot whose cost scales with the install, run after
 * the port answers. See `warm()` in wiring/lifecycle.ts for why it is split
 * from `start()`; this file decides only what waits for what.
 *
 * WHY EVERY STEP IS TIMED. On 2026-12-24 a 2,983-chat install logged
 * `warm pass complete ms=228423` and nothing in the log could say which step
 * that was. It was the worktree heal re-reading every transcript, and because
 * the steps ran strictly one after another, the PR and issue watchers, the
 * schedule runner and every third-party plugin sat behind it: a plugin route
 * answered 503 two minutes after boot. So each step now logs its own `ms`, and
 * nothing waits for the heal.
 */
import { logger } from "../log.js";

const log = logger("services");

export interface WarmPassDeps {
  worktreeDetector: { start(): Promise<unknown>; heal(): Promise<unknown> };
  resume: { restore(): Promise<unknown> };
  terminals: { reconcile(): Promise<unknown>; sweep(): Promise<unknown> };
  prRegistry: { backfill(): Promise<unknown> };
  runner: { reconcile(): Promise<unknown> };
  plugins: { activateAll(): Promise<unknown> };
  /** Chats that a plugin update halted and the last process never let go. */
  pause: { resumeLeftHalted(): Promise<unknown> };
  /** Arm the hourly terminal sweep. The caller owns the timer. */
  armTerminalSweep(): void;
  /** Start the PR, preview, issue and schedule services. Must not throw. */
  startWatchers(): void;
  /** True once shutdown began: nothing may be armed after that. */
  isDisposed(): boolean;
}

export async function runWarmPass(d: WarmPassDeps): Promise<void> {
  const started = Date.now();
  const steps: Record<string, number> = {};
  /** Run one step, best-effort: a failure is named in the log and the pass carries on. */
  const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    const t0 = Date.now();
    try {
      const counts = await run();
      steps[name] = Date.now() - t0;
      log.info("warm step finished", {
        step: name,
        ms: steps[name],
        ...(counts && typeof counts === "object" ? { counts } : {}),
      });
    } catch (err) {
      steps[name] = Date.now() - t0;
      log.warn("warm step failed (continuing)", { step: name, ms: steps[name], err });
    }
  };

  // THE ONE ORDERING THAT IS LOAD-BEARING: the detector's per-project baseline
  // goes in before any turn's end can ask it what that turn created. Two things
  // hold it. `worktreeDetector.start()` is the first call made here, and it
  // subscribes and queues the baseline SYNCHRONOUSLY on the detector's one
  // chain, so a detection raised by anything started below lands behind it. And
  // the auto-resumes, the turns this pass itself sets off, still wait for the
  // baseline to finish outright.
  const detection = (async () => {
    await step("worktree baseline", () => d.worktreeDetector.start());
    if (d.isDisposed()) return;
    // Re-arm auto-resumes persisted before the last shutdown, so a restart
    // never strands a chat waiting on a limit that has since lifted.
    await step("auto-resume restore", () => d.resume.restore());
  })();

  const rest = (async () => {
    // Adopt the persisted terminal roster (as archived — this process owns no
    // shells yet) and start the retention sweep.
    await step("terminal roster", () => d.terminals.reconcile());
    if (d.isDisposed()) return;
    await step("terminal sweep", () => d.terminals.sweep());
    if (d.isDisposed()) return;
    d.armTerminalSweep();

    // Seed the PR catalog from every chat's `Chat.prs` BEFORE the PR sweep runs,
    // so PRs opened before this catalog existed appear with nobody doing
    // anything. No GitHub calls — the rows come from the pointers a chat
    // already holds, and the first sweep fills in live state.
    await step("PR catalog backfill", () => d.prRegistry.backfill());
    if (d.isDisposed()) return;
    d.startWatchers();
    log.info("watchers started", { ms: Date.now() - started });

    // The runner reconcile BEFORE plugin activation. A plugin's `autostart`
    // asks the runner whether its process is already running, and after an
    // unclean exit (a hard kill — Windows delivers no SIGTERM) the persisted
    // row still says `running` with a dead pid until this pass rewrites it.
    // Activation racing ahead of it would find that row, start nothing, and
    // the reconcile would then mark the row stopped — a plugin process that
    // never comes back after a crash. The host also checks liveness itself
    // (`PluginProcessHost.running`), so this ordering is belt and braces for
    // the case that matters most, not the only guard.
    await step("runner reconcile", () => d.runner.reconcile());
    if (d.isDisposed()) return;

    // Plugins activate HERE, after listen, and not in `start()`: each
    // `activate` is third-party code on a 30 s budget, and awaiting it before
    // the port opened would hold the health check shut long enough for
    // `install.mjs` to roll a good update back — the failure that split
    // `start()` from `warm()`. Their route prefixes answer 503 until then.
    //
    // NOT awaited: the plugins run serially, so one hung `activate` is a
    // minute, and nothing in boot should wait a minute for it.
    // `plugins.dispose()` joins whatever is still in flight.
    void step("plugin activation", () => d.plugins.activateAll()).then(async () => {
      if (!d.isDisposed()) await step("chats halted for a plugin update", () => d.pause.resumeLeftHalted());
    });
  })();

  // Settled, not `all`: if one half threw past its guards, returning while the
  // other still runs would let `dispose()` close the store underneath it.
  for (const half of await Promise.allSettled([detection, rest])) {
    if (half.status === "rejected") throw half.reason;
  }
  if (d.isDisposed()) return;

  // Last, with nothing behind it: corrects persisted worktree attribution, and
  // reads the transcripts that changed since they were last read (all of them on
  // the first boot that saves what they say).
  await step("worktree heal", () => d.worktreeDetector.heal());
  if (d.isDisposed()) return;
  log.info("warm pass complete", { ms: Date.now() - started, steps: { ...steps } });
}
