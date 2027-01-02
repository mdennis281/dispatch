/**
 * Restarting a plugin that runs, from what is on disk now: how an update is applied.
 * Whatever uses it goes down before it and comes back after it, so that nothing holds
 * on to the version that is gone. An update it needs of another plugin is applied with it. When the new version does not start, the one that
 * ran before is put back.
 */
import { errorMessage, type PluginSource } from "@dispatch/shared";
import type { PluginDependencies } from "./dependencies.js";
import type { PreviousVersions } from "./previous.js";
import type { PluginRecord } from "./record.js";
import type { PluginStopper } from "./stopping.js";

export interface PluginReloaderDeps {
  records: ReadonlyMap<string, PluginRecord>;
  dependencies: Pick<PluginDependencies, "allDependentsOf" | "requiredDependentsOf" | "waitingUpdatesFor" | "installedOrder" | "ordered">;
  stopper: Pick<PluginStopper, "deactivateOne">;
  previous: Pick<PreviousVersions, "restore">;
  /** Read it from disk and start it, if it can be. Answers its new record. */
  start: (rec: PluginRecord) => Promise<PluginRecord>;
  /** The same for one that waits for another, in turn with its own switch. `failed` runs in that turn. */
  startWaiting: (id: string, failed?: (rec: PluginRecord) => Promise<unknown>) => Promise<void>;
  recordSource: (id: string, source: PluginSource | undefined) => Promise<void>;
  disposed: () => boolean;
  log: (line: string) => void;
}

export class PluginReloader {
  constructor(private readonly deps: PluginReloaderDeps) {}

  /**
   * The running plugins that go down and come back together for `rec`, those on top first:
   * itself, what uses it, and any provider whose own waiting update one of their updates
   * cannot do without. Started against the old provider, a good update would be blocked
   * and taken back as one that failed.
   */
  group(rec: PluginRecord): PluginRecord[] {
    const { dependencies } = this.deps;
    const group = new Set([rec]);
    // A Set walks what is added to it on the way too.
    for (const r of group) {
      for (const provider of dependencies.waitingUpdatesFor(r)) group.add(provider);
      for (const user of dependencies.allDependentsOf(r.id)) if (user.phase === "active") group.add(user);
    }
    return dependencies.ordered().filter((r) => group.has(r)).reverse();
  }

  /**
   * The one that starts first, whose switch is held for the whole reload. Each of the others
   * is waited for in turn, and never one that could be waiting for this one in the same way.
   */
  leadOf(rec: PluginRecord): PluginRecord {
    return this.startOrder(this.group(rec))[0] ?? rec;
  }

  /** By what is on disk, which is what they are about to run. */
  private startOrder(recs: PluginRecord[]): PluginRecord[] {
    const order = this.deps.dependencies.installedOrder();
    return [...recs].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }

  async reload(rec: PluginRecord): Promise<void> {
    const { dependencies, stopper } = this.deps;
    const group = this.group(rec);
    const ids = new Set(group.map((r) => r.id));
    const lead = this.leadOf(rec);
    for (const r of group) r.goingForUpdate = true;
    for (const r of group) {
      await stopper.deactivateOne(r, "restart");
      r.goingForUpdate = false;
      if (r === lead) continue;
      r.phase = "blocked";
      r.blockedReason = `waits for ${lead.id}, which is being updated`;
    }
    if (this.deps.disposed()) return;

    // Those that the old version did not suit have been waiting for this, and start along with them.
    const waiting = new Set(group.flatMap((r) => dependencies.requiredDependentsOf(r.id)).filter((r) => !ids.has(r.id)));
    const rest = this.startOrder([...group.filter((r) => r !== lead), ...waiting]);

    const now = await this.deps.start(lead);
    // Cut short by the server going down, it did not fail: the next start has it.
    if (now.phase !== "active" && !this.deps.disposed()) await this.putBack(now);
    for (const { id } of rest) {
      // One that ran can have an update of its own waiting, which starts now, and may fail.
      await this.deps.startWaiting(id, ids.has(id) ? (failed) => this.putBack(failed) : undefined);
    }
  }

  /** Put back the version that ran before, if there was another. */
  private async putBack(failed: PluginRecord): Promise<PluginRecord> {
    const { id } = failed;
    const { log } = this.deps;
    const why = failed.activationError ?? failed.blockedReason ?? failed.error ?? "it was not started";
    const sha = failed.source?.type === "git" ? failed.source.sha : undefined;
    log(`[dispatch] plugin "${id}" failed to start after an update: ${why}`);
    try {
      const old = await this.deps.previous.restore(id);
      if (!old) return failed;
      // Without it the row names the wrong commit, which is no reason to leave the plugin down.
      await this.deps.recordSource(id, old.source).catch((err: unknown) =>
        log(`[dispatch] where plugin "${id}" came from was not put back: ${errorMessage(err)}`));
      const now = await this.deps.start(failed);
      now.updateError = why;
      now.updateErrorSha = sha;
      return now;
    } catch (err) {
      failed.updateError = `${why}. The version before it could not be put back: ${errorMessage(err)}`;
      failed.updateErrorSha = sha;
      return failed;
    }
  }
}
