/** Removing a plugin and, when asked, everything it kept outside its own folder. */
import { realpath } from "node:fs/promises";
import { errorMessage, pluginSecretAllowed, type PluginUninstallPreview, type PluginUninstallResult } from "@dispatch/shared";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import type { PluginCleanupQueue } from "../cleanup.js";
import type { PluginContextDeps } from "../context.js";
import { removePlugin } from "../manifest.js";
import type { PluginProcessHost } from "../processes.js";
import type { PluginDependencies } from "./dependencies.js";
import { PluginLifecycleError, PluginNotFound } from "./errors.js";
import { originOf, type PluginRecord } from "./record.js";
import type { PreviousVersions } from "./previous.js";
import type { PluginStopper } from "./stopping.js";

export interface PluginUninstallerDeps {
  ctxDeps: Pick<PluginContextDeps, "secrets" | "sharedState" | "ssh">;
  configDir: string;
  records: Map<string, PluginRecord>;
  store: Pick<Store, "getSettings" | "updateSettings" | "stateDb">;
  dependencies: Pick<PluginDependencies, "dependentsOf" | "resolve">;
  /** Still coming up at boot. */
  starting: (rec: PluginRecord) => boolean;
  stopper: Pick<PluginStopper, "deactivateOne">;
  previous: Pick<PreviousVersions, "forget">;
  processHost: Pick<PluginProcessHost, "unregister"> | undefined;
  cleanups: Pick<PluginCleanupQueue, "dropPlugin"> | undefined;
}

const log = logger("plugins");

export class PluginUninstaller {
  /**
   * Plugins whose folder is gone while something they left behind is not, because
   * a step after the folder failed. Kept so that the uninstall can be run again:
   * without a record it answered 404, and the data had no way to be removed.
   * Apart from `records`, which is what is installed. Not kept over a restart.
   */
  private readonly unfinished = new Map<string, PluginRecord>();

  constructor(private readonly deps: PluginUninstallerDeps) {}

  /** Those of {@link unfinished} that nothing has been installed over since. */
  leftovers(): PluginRecord[] {
    return [...this.unfinished.values()].filter((rec) => !this.deps.records.has(rec.id));
  }

  private uninstallable(id: string): PluginRecord {
    const rec = this.deps.records.get(id) ?? this.unfinished.get(id);
    if (!rec) throw new PluginNotFound(id);
    if (rec.builtin) throw new PluginLifecycleError(`"${id}" is built into Dispatch — switch it off instead`, 409);
    return rec;
  }

  /**
   * Exactly what `uninstall` would remove, so the confirm dialog can name it
   * instead of saying "and its data". kv rows and OAuth tokens are counted in
   * THIS instance's database; the other instance (stable vs dev) has its own.
   */
  async uninstallPreview(id: string): Promise<PluginUninstallPreview> {
    const rec = this.uninstallable(id);
    const entry = (await this.deps.store.getSettings()).plugins?.[id];
    const db = this.deps.store.stateDb;
    const kvKeys = (db.prepare("SELECT COUNT(*) AS n FROM plugin_kv WHERE plugin = ?").get(id) as { n: number }).n;
    const sharedKeys = this.deps.ctxDeps.sharedState?.count(id) ?? 0;
    const oauth = (
      db.prepare("SELECT name FROM plugin_oauth_token WHERE plugin = ? ORDER BY name").all(id) as Array<{ name: string }>
    ).map((r) => r.name);
    // Secrets are named by the manifest and live in the GLOBAL store, where
    // nothing records who wrote them. One that another installed plugin also
    // lists is kept: deleting it would break that plugin, and the owner asked
    // to remove this one. A prefix entry names nothing by itself, so it is
    // expanded against what is stored — the keys `ctx.secrets.set` minted.
    const stored = (await this.deps.ctxDeps.secrets.list()).filter((s) => s.scope === "global").map((s) => s.name);
    const declared = rec.manifest?.secrets ?? [];
    const exact = declared.filter((n) => !n.endsWith("*"));
    const minted = stored.filter((n) => !exact.includes(n) && pluginSecretAllowed(declared, n));
    const secrets: string[] = [];
    const sharedSecrets: PluginUninstallPreview["data"]["sharedSecrets"] = [];
    for (const name of [...exact.filter((n) => stored.includes(n)), ...minted]) {
      const alsoUsedBy = [...this.deps.records.values()]
        .filter((r) => r.id !== id && pluginSecretAllowed(r.manifest?.secrets, name))
        .map((r) => r.id);
      if (alsoUsedBy.length) sharedSecrets.push({ name, alsoUsedBy });
      else secrets.push(name);
    }
    const linkTarget = rec.linked ? await realpath(rec.dir).catch(() => undefined) : undefined;
    return {
      id,
      name: rec.manifest?.name ?? id,
      origin: originOf(rec),
      dir: rec.dir,
      removes: rec.linked ? "link" : "directory",
      ...(linkTarget ? { linkTarget } : {}),
      active: rec.phase === "active",
      hasClient: !!rec.manifest?.client,
      ...(rec.uninstallFailed?.purge ? { purge: true } : {}),
      // Named up front, so the dialog can say why Uninstall is refused before
      // the owner clicks it rather than after.
      usedBy: rec.uninstallFailed?.folderGone ? [] : this.deps.dependencies.dependentsOf(id).map((r) => r.id),
      data: {
        settings: entry?.enabled !== undefined || Object.keys(entry?.settings ?? {}).length > 0,
        kvKeys,
        // Shared with the other instance: purging removes them for both. Only
        // said when there are some, like a box nobody needs to read otherwise.
        ...(sharedKeys ? { sharedKeys } : {}),
        secrets,
        sharedSecrets,
        oauth,
      },
    };
  }

  /**
   * Remove a plugin: deactivate it in place (the teardown a toggle-off runs —
   * routes, listeners and processes go, and its contributions vanish with the
   * record), then delete its directory, or only the link for a linked one.
   * The recorded source always goes. With `purge`, so does everything keyed
   * by its id outside the directory: the config entry, this instance's kv
   * rows and OAuth tokens, and the secrets it alone listed.
   *
   * Without `purge` the toggle and settings stay, so reinstalling the same id
   * picks up where it left off.
   *
   * One that failed can be run again, and does what is left to do. It deletes the
   * data if the one that failed was to: some of it is gone by then.
   */
  async uninstall(id: string, opts: { purge?: boolean } = {}): Promise<PluginUninstallResult> {
    const rec = this.uninstallable(id);
    // Then a folder of that name is not this plugin's: someone has put it there since.
    const folderGone = !!rec.uninstallFailed?.folderGone;
    if (!folderGone) this.refuseIfNeeded(rec);
    const preview = await this.uninstallPreview(id);
    const wasRunning = rec.phase === "active" || rec.phase === "error" || !!rec.uninstallFailed?.wasRunning;
    const purge = !!opts.purge || !!preview.purge;
    if (!folderGone) await this.removeFolder(rec, wasRunning);
    const failed = await this.removeLeftovers(id, purge ? preview.data : undefined);
    if (failed.length) {
      const error = `Uninstalled, but not everything it left behind was removed: ${failed.join("; ")}. Uninstall it again to finish.`;
      rec.uninstallFailed = { error, wasRunning, folderGone: true, purge };
      this.unfinished.set(id, rec);
      throw new PluginLifecycleError(error, 500);
    }
    this.unfinished.delete(id);
    // The server half is gone. The browser half is not: a bundle an open tab
    // already imported has no unload hook (the same limit a toggle-off has),
    // so it lingers there until the tab reloads.
    const clientLoaded = preview.hasClient && rec.enabled && wasRunning;
    const { sharedSecrets: _kept, ...purged } = preview.data;
    return {
      id,
      removed: preview.removes,
      deactivated: wasRunning,
      needsRestart: clientLoaded,
      ...(clientLoaded ? { note: "Its browser code stays loaded in tabs that are already open until they reload." } : {}),
      ...(purge ? { purged } : {}),
    };
  }

  /** Throws while it is coming up, or while another plugin declares that it uses it. */
  private refuseIfNeeded(rec: PluginRecord): void {
    const { id } = rec;
    if (rec.phase === "activating") {
      throw new PluginLifecycleError(`"${id}" is still activating — try again in a moment`, 409);
    }
    if (this.deps.starting(rec)) {
      // `pending` at boot: removing it now runs none of its hooks, so an
      // uninstall that should have destroyed what it made would leave it.
      throw new PluginLifecycleError(`"${id}" is still starting — try again in a moment`, 409);
    }
    const users = this.deps.dependencies.dependentsOf(id);
    if (users.length) {
      // Never a cascade: uninstalling what depends on it would run THEIR
      // uninstall hooks (proxmox-terminal's destroys every container it made)
      // as a side effect of removing something else.
      const names = users.map((r) => `"${r.id}"`).join(", ");
      throw new PluginLifecycleError(
        `"${id}" is used by ${names} — uninstall ${users.length === 1 ? "it" : "them"} first, or switch "${id}" off instead`,
        409,
      );
    }
  }

  /** Take it down, then delete its folder and its record. */
  private async removeFolder(rec: PluginRecord, wasRunning: boolean): Promise<void> {
    const { id } = rec;
    // Down BEFORE the files go: a process it started may hold its directory
    // open (Windows refuses to delete a process's cwd), and a `pending` record
    // must not be picked up by an `activateAll` still walking its snapshot.
    const goesDown = rec.phase === "active" || rec.phase === "error" || rec.phase === "pending";
    if (goesDown) await this.deps.stopper.deactivateOne(rec, "uninstall");
    // A blocked one was never up, and stays blocked if its files cannot be deleted.
    if (rec.phase !== "blocked") rec.phase = "inactive";
    this.deps.processHost?.unregister(id);
    try {
      await removePlugin(this.deps.configDir, id);
    } catch (err) {
      const why = `could not remove ${rec.dir}: ${errorMessage(err)}`;
      // Still installed and no longer running, which is what a plugin switched on
      // since boot is too. Without this its row went on saying "active".
      if (goesDown) rec.needsRestart = rec.enabled;
      rec.uninstallFailed = { error: `Uninstall did not finish: ${why}. Uninstall it again to finish.`, wasRunning };
      throw new PluginLifecycleError(why, 500);
    }
    this.deps.records.delete(id);
    await this.deps.previous.forget(id);
    this.deps.dependencies.resolve();
  }

  /**
   * What it kept outside its folder. With `purge`, its data too. Answers what could
   * not be removed, and why. One that fails does not keep the next from being tried:
   * a locked database is no reason to leave a secret or an SSH key grant behind.
   */
  private async removeLeftovers(id: string, purge: PluginUninstallPreview["data"] | undefined): Promise<string[]> {
    const { ctxDeps, cleanups, store } = this.deps;
    const failed: string[] = [];
    const remove = async (what: string, run: () => unknown, reason = errorMessage) => {
      try {
        await run();
      } catch (err) {
        // Not a `fault`: that sends the error's own text to every open tab, and
        // the uninstall is about to fail and say this itself.
        log.warn("an uninstall left something behind", { plugin: id, what, err });
        failed.push(`${what} (${reason(err)})`);
      }
    };
    // SSH key grants go on EVERY uninstall, purge or not. Settings and secrets
    // stay so a reinstall picks up where it left off; a credential stays with
    // the code it was handed to, and whatever is installed under this id next
    // must be granted it again by the owner. Re-granting is one click.
    await remove("its SSH key grants", () => ctxDeps.ssh?.pluginRemoved(id));
    // Whatever it never managed to clean up is past saving: the code that
    // could run those hooks is gone, and a row nobody can retry would sit on
    // nothing forever. Its `onShutdown("uninstall")` above was the last word.
    await remove("its failed cleanups", () => cleanups?.dropPlugin(id));
    await remove("its entry in config.json", () =>
      store.updateSettings((current) => {
        const plugins = { ...current.plugins };
        if (purge) {
          delete plugins[id];
        } else if (plugins[id]) {
          const { source: _dropped, ...rest } = plugins[id]!;
          if (Object.keys(rest).length) plugins[id] = rest;
          else delete plugins[id];
        }
        return { ...current, plugins };
      }),
    );
    if (!purge) return failed;
    const db = store.stateDb;
    await remove("its stored values", () => db.prepare("DELETE FROM plugin_kv WHERE plugin = ?").run(id));
    await remove("its sign-ins", () => db.prepare("DELETE FROM plugin_oauth_token WHERE plugin = ?").run(id));
    await remove("its shared state", () => ctxDeps.sharedState?.purge(id));
    for (const name of purge.secrets) {
      await remove(`the secret ${name}`, () => ctxDeps.secrets.delete({ scope: "global", name }), codeOf);
    }
    return failed;
  }
}

/** The code of a failure and never its text, for what must not be able to quote a secret's value. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "the server log says why";
}
