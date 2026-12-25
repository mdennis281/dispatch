/**
 * Reading and writing `config.json`. Its shape is in app-settings.ts.
 *
 * The lock is `"settings"` on the store's one mutex. The boot backfill takes the
 * same lock (`backfillLegacyHarness`), so a boot and a save never write at once.
 */
import { AppSettingsSchema, DEFAULT_SETTINGS, type AppSettings } from "./app-settings.js";
import { readJson, writeJsonAtomic, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

export class SettingsFile {
  constructor(
    private readonly paths: StorePaths,
    private readonly mutex: KeyedMutex,
  ) {}

  async getSettings(): Promise<AppSettings> {
    const raw = await readJson(this.paths.settingsFile());
    if (raw === undefined) return { ...DEFAULT_SETTINGS };
    return AppSettingsSchema.parse(raw);
  }
  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const validated = AppSettingsSchema.parse(settings);
    await this.mutex.run("settings", () =>
      writeJsonAtomic(this.paths.settingsFile(), validated),
    );
    return validated;
  }

  /**
   * Read-modify-write under the settings lock.
   *
   * `getSettings` + `saveSettings` holds the lock only for the write, so two
   * writers that each read first both write what they read plus their own
   * change — and the second erases the first. Harmless for a human saving a
   * form; not for "Always allow", where clicking down a column of cards fires
   * several in the same second and every one but the last was lost.
   * `fn` returning `null` means "nothing to change" and skips the write.
   */
  async updateSettings(fn: (current: AppSettings) => AppSettings | null): Promise<AppSettings> {
    return this.mutex.run("settings", async () => {
      const raw = await readJson(this.paths.settingsFile());
      const current = raw === undefined ? { ...DEFAULT_SETTINGS } : AppSettingsSchema.parse(raw);
      const next = fn(current);
      if (!next) return current;
      const validated = AppSettingsSchema.parse(next);
      await writeJsonAtomic(this.paths.settingsFile(), validated);
      return validated;
    });
  }
}
