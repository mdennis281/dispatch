/**
 * Taking a plugin down: its hooks, what the host tears down behind them, its
 * links and its processes, in that order. The order is what lets a plugin still
 * use another one while it puts its things away; the plugin SDK's test host keeps
 * the same one.
 */
import type { PluginShutdownReason } from "@dispatch/shared";
import type { PluginProcessHost } from "../processes.js";
import { BudgetExceeded, withBudget } from "./budget.js";
import type { PluginLinks } from "./links.js";
import type { PluginRecord } from "./record.js";

export interface PluginStopperDeps {
  links: Pick<PluginLinks, "notifyLost" | "closeLinks">;
  /** Plugins grouped so that each goes down before the ones it uses. */
  shutdownWaves: (recs: PluginRecord[]) => PluginRecord[][];
  processHost: PluginProcessHost | undefined;
  /** For one plugin's `deactivate`, and for each thing waited for around it. */
  deactivateBudgetMs: number;
  /** For everyone's `onShutdown` together. */
  shutdownBudgetMs: number;
  log: (line: string) => void;
  fault: (kind: string, err: unknown) => void;
}

export class PluginStopper {
  constructor(private readonly deps: PluginStopperDeps) {}

  async deactivateOne(rec: PluginRecord, reason?: PluginShutdownReason): Promise<void> {
    rec.reconcileAbort?.abort(new Error("the plugin is going down"));
    // Its optional dependents hear first, while everything still works: they
    // stop calling it and switch to whatever they do without it.
    if (rec.phase === "active") await this.deps.links.notifyLost(rec);
    if (reason) await this.runShutdownHooks([rec], reason);
    if (rec.phase === "active" && rec.module?.deactivate) {
      try {
        await withBudget(Promise.resolve(rec.module.deactivate()), this.deps.deactivateBudgetMs, "deactivate()");
      } catch (err) {
        // Reported, never fatal: the host tears down everything it owns next,
        // which is the half of deactivation the plugin cannot opt out of.
        this.deps.fault(`plugin "${rec.id}" failed to deactivate`, err);
      }
    }
    this.teardown(rec);
    await this.settled(rec);
    // Only now: a backend's `dispose()`, or the shells its teardown ended
    // reporting their `exit`, may still have been talking over a link.
    this.deps.links.closeLinks(rec);
    await this.stopProcesses(rec);
    rec.phase = "inactive";
  }

  /**
   * Wait (bounded) for what teardown started and could not finish at once —
   * a terminal backend's unregister, which ends its shells and runs its
   * `dispose()`. Without this the next step of a cascade (the plugin it
   * depends on going down) ran while that `dispose()` was still talking to it.
   */
  private async settled(rec: PluginRecord): Promise<void> {
    const pending = rec.owned?.settling.splice(0) ?? [];
    if (!pending.length) return;
    await withBudget(Promise.allSettled(pending), this.deps.deactivateBudgetMs, "teardown").catch((err: unknown) => {
      this.deps.fault(`plugin "${rec.id}" teardown did not finish`, err);
    });
  }

  /**
   * Run `onShutdown` for each record that is active, has one, and has not had
   * it this activation — on one shared budget, IN PARALLEL except where one
   * uses another: a plugin's hook waits for the hooks of every plugin that
   * depends on it (`shutdownWaves`). An overrun aborts the signal, is logged
   * by plugin, and is otherwise ignored: the caller (a Restart, a toggle)
   * carries on regardless. Never rejects.
   */
  async runShutdownHooks(recs: PluginRecord[], reason: PluginShutdownReason): Promise<void> {
    const targets = recs.filter((r) => r.phase === "active" && !r.shutDown && r.module?.onShutdown);
    for (const r of recs) {
      if (r.phase !== "active") continue;
      r.shutDown = true;
      // A reconcile racing its own plugin's shutdown would rebuild what the
      // shutdown is tearing down.
      r.reconcileAbort?.abort(new Error("the plugin is going down"));
    }
    if (!targets.length) return;
    const budget = this.deps.shutdownBudgetMs;
    const ac = new AbortController();
    const deadline = Date.now() + budget;
    const timer = setTimeout(() => ac.abort(new Error(`onShutdown budget of ${budget}ms exceeded`)), budget);
    timer.unref?.();
    try {
      for (const wave of this.deps.shutdownWaves(targets)) {
        // This wave's plugins are going down; every plugin that uses them has
        // had its hook. From here they hand out no new links.
        for (const rec of wave) rec.withdrawing = true;
        await Promise.all(
          wave.map(async (rec) => {
            const mod = rec.module!;
            try {
              await withBudget(
                Promise.resolve().then(() => mod.onShutdown!({ reason, deadline, signal: ac.signal })),
                // What is LEFT of the shared budget: a later wave is not given
                // more time because an earlier one used some.
                Math.max(0, deadline - Date.now()),
                `onShutdown(${reason})`,
              );
            } catch (err) {
              if (err instanceof BudgetExceeded) {
                // Not a crash — a plugin that did not return in time. Named in
                // the log so the owner can tell whose hook made a restart slow.
                this.deps.log(`[dispatch] plugin "${rec.id}" onShutdown(${reason}) overran its ${budget / 1000}s budget — moving on without it`);
              } else {
                this.deps.fault(`plugin "${rec.id}" onShutdown(${reason}) failed`, err);
              }
            }
          }),
        );
      }
    } finally {
      clearTimeout(timer);
      // Anything still running past this point is told to stop.
      if (!ac.signal.aborted) ac.abort(new Error("shutdown pass finished"));
    }
  }

  /** Stop every process the plugin has running. Best-effort, like the rest of teardown. */
  async stopProcesses(rec: PluginRecord): Promise<void> {
    if (!this.deps.processHost || !rec.contributions.processes.length) return;
    await this.deps.processHost.stopAll(rec.id).catch((err: unknown) => {
      this.deps.fault(`plugin "${rec.id}" processes failed to stop`, err);
    });
  }

  /** Drop everything the plugin registered. Idempotent. */
  teardown(rec: PluginRecord): void {
    const owned = rec.owned;
    if (!owned) return;
    for (const off of owned.offs.splice(0)) {
      try {
        off();
      } catch {
        /* an unsubscribe that throws has nothing left to undo */
      }
    }
    owned.routes.reset();
    owned.settingsListeners.clear();
    rec.module = undefined;
  }
}
