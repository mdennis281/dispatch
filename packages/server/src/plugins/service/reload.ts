/**
 * Restarting a plugin that runs, from what is on disk now: how an update is applied.
 * Whatever uses it goes down before it and comes back after it, so that nothing holds
 * on to the version that is gone. When the new version does not start, the one that
 * ran before is put back.
 */
import { errorMessage, type PluginSource } from "@dispatch/shared";
import type { PluginDependencies } from "./dependencies.js";
import type { PreviousVersions } from "./previous.js";
import type { PluginRecord } from "./record.js";
import type { PluginStopper } from "./stopping.js";

export interface PluginReloaderDeps {
  records: ReadonlyMap<string, PluginRecord>;
  dependencies: Pick<PluginDependencies, "allDependentsOf" | "requiredDependentsOf">;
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

  /** The running plugins that go down and come back with it, those on top first. */
  runningWith(rec: PluginRecord): PluginRecord[] {
    return this.deps.dependencies.allDependentsOf(rec.id).filter((r) => r.phase === "active");
  }

  async reload(rec: PluginRecord): Promise<PluginRecord> {
    const { dependencies, stopper } = this.deps;
    const { id } = rec;
    const users = this.runningWith(rec);
    for (const r of [...users, rec]) r.goingForUpdate = true;
    for (const user of users) {
      await stopper.deactivateOne(user, "restart");
      user.goingForUpdate = false;
      user.phase = "blocked";
      user.blockedReason = `waits for ${id}, which is being updated`;
    }
    await stopper.deactivateOne(rec, "restart");
    rec.goingForUpdate = false;
    if (this.deps.disposed()) return rec;

    let now = await this.deps.start(rec);
    // Cut short by the server going down, it did not fail: the next start has it.
    if (now.phase !== "active" && !this.deps.disposed()) now = await this.putBack(now);

    // And those that the old version did not suit, which had been waiting for this one.
    const waiting = dependencies.requiredDependentsOf(id).filter((r) => !users.some((u) => u.id === r.id));
    for (const user of waiting.reverse()) await this.deps.startWaiting(user.id);
    // One that ran can have an update of its own waiting, which starts now, and may fail.
    for (const user of users.reverse()) await this.deps.startWaiting(user.id, (failed) => this.putBack(failed));
    return this.deps.records.get(id) ?? now;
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
