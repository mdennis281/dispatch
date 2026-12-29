/**
 * Every plugin's settings as config.json has them: the one way to write them, and
 * taking over what the other instance wrote there.
 */
import { unwatchFile, watchFile } from "node:fs";
import { errorMessage, checkPluginSettings, sameSettingsValue } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { KeyedMutex } from "../../store/fsq.js";
import type { Store } from "../../store/index.js";
import { PluginNotFound, PluginSettingsInvalid } from "./errors.js";
import type { PluginRecord } from "./record.js";

/** How often the shared config.json is polled for the other instance's writes — the secrets watcher's interval. */
const SETTINGS_WATCH_MS = 2_000;

export interface PluginSettingsFileDeps {
  records: ReadonlyMap<string, PluginRecord>;
  store: Pick<Store, "getSettings" | "updateSettings" | "settingsFilePath">;
  ctxDeps: { bus: Pick<EventBus, "publish"> };
  log: (line: string) => void;
  fault: (kind: string, err: unknown) => void;
}

export class PluginSettingsFile {
  /**
   * Serialises every plugin-settings write AND the on-disk reconcile, so the
   * watcher can never adopt a file read from before a write that is landing.
   */
  private readonly settingsLock = new KeyedMutex();
  stopSettingsWatch: (() => void) | undefined;

  constructor(private readonly deps: PluginSettingsFileDeps) {}

  /**
   * The one settings write path. `compute` runs against what is ON DISK under
   * the store's lock — not this instance's cached copy, which may predate a
   * write the other instance made — and the schema is enforced against that.
   */
  async writeSettings(
    rec: PluginRecord,
    compute: (stored: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.settingsLock.run("settings", async () => {
      // `ctx.settings.set` is bound to the record it was activated with and
      // outlives an uninstall: a fetch in flight when the owner removes the
      // plugin with "also delete its data" resolves, calls `set`, and would
      // write the purged entry back — for a reinstall to pick up. Disabled or
      // deactivated is harmless (same record); gone is not.
      if (this.deps.records.get(rec.id) !== rec) throw new PluginNotFound(rec.id);
      let next: Record<string, unknown> = {};
      await this.deps.store.updateSettings((current) => {
        const stored = current.plugins?.[rec.id]?.settings ?? {};
        next = compute(stored);
        const { refused } = checkPluginSettings(rec.settingsCheck, stored, next);
        if (refused.length) throw new PluginSettingsInvalid(rec.id, refused);
        if (sameSettingsValue(stored, next)) return null;
        return { ...current, plugins: { ...current.plugins, [rec.id]: { ...current.plugins?.[rec.id], settings: next } } };
      });
      this.adoptSettings(rec, next);
      return next;
    });
  }

  /**
   * Take `next` as the plugin's settings and tell everyone — its `onChange`
   * listeners and every client (`plugin-settings`). A no-op when nothing
   * changed, which is also what stops a listener that writes back the same
   * value from looping.
   */
  private adoptSettings(rec: PluginRecord, next: Record<string, unknown>): void {
    if (sameSettingsValue(rec.settings, next)) return;
    rec.settings = next;
    for (const fn of rec.owned?.settingsListeners ?? []) {
      try {
        fn(next);
      } catch (err) {
        this.deps.fault(`plugin "${rec.id}" settings listener threw`, err);
      }
    }
    this.deps.ctxDeps.bus.publish({ type: "plugin-settings", plugin: rec.id, settings: next });
  }

  /**
   * Re-read every plugin's settings from config.json and adopt what changed.
   * Both instances share config/, and each caches settings for the
   * synchronous `ctx.settings.get()`; without this, a host list the dev
   * instance's plugin stored stayed invisible to the stable one until it
   * restarted.
   */
  async reconcileSettings(): Promise<void> {
    await this.settingsLock.run("settings", async () => {
      const entries = (await this.deps.store.getSettings()).plugins ?? {};
      for (const rec of this.deps.records.values()) this.adoptSettings(rec, entries[rec.id]?.settings ?? {});
    });
  }

  /**
   * Poll config.json for the other instance's writes (`watchFile`, as the
   * secret store does: the file is replaced by rename on every save, which
   * `fs.watch` loses track of on Windows). Stopped by `dispose()`.
   */
  watchSettings(): void {
    if (this.stopSettingsWatch) return;
    const file = this.deps.store.settingsFilePath();
    const onChange = () => {
      void this.reconcileSettings().catch((err: unknown) => this.deps.log(`[dispatch] plugin settings reload failed: ${errorMessage(err)}`));
    };
    watchFile(file, { interval: SETTINGS_WATCH_MS, persistent: false }, onChange);
    this.stopSettingsWatch = () => {
      unwatchFile(file, onChange);
      this.stopSettingsWatch = undefined;
    };
  }
}
