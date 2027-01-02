/**
 * The version of a plugin that runs, kept while a newer one is on disk: what goes
 * back in its place when the newer one does not start.
 */
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSource } from "@dispatch/shared";
import { addPlugin } from "../manifest.js";

export class PreviousVersions {
  private readonly kept = new Map<string, PluginSource | undefined>();
  private emptied = false;

  /** `root` is this process's alone: what an earlier one left there is deleted before the first copy. */
  constructor(private readonly root: string, private readonly configDir: string) {}

  /** Keep the files of a plugin that is about to be replaced. A second update keeps what runs, not the first. */
  async keep(plugin: { id: string; dir: string; source?: PluginSource }): Promise<void> {
    if (this.kept.has(plugin.id)) return;
    if (!this.emptied) await rm(this.root, { recursive: true, force: true });
    this.emptied = true;
    // What a copy that failed half way left there would be put back along with it.
    await rm(join(this.root, plugin.id), { recursive: true, force: true });
    await cp(plugin.dir, join(this.root, plugin.id), { recursive: true });
    this.kept.set(plugin.id, plugin.source);
  }

  has(id: string): boolean {
    return this.kept.has(id);
  }

  /** Put it back where plugins are installed, and answer where it came from. Undefined when none was kept. */
  async restore(id: string): Promise<{ source?: PluginSource } | undefined> {
    if (!this.kept.has(id)) return undefined;
    await addPlugin(this.configDir, join(this.root, id), { force: true });
    const source = this.kept.get(id);
    return source ? { source } : {};
  }

  /** Once it runs from what is on disk, or is uninstalled: what was kept is not what ran last any more. */
  async forget(id: string): Promise<void> {
    if (this.kept.delete(id)) await rm(join(this.root, id), { recursive: true, force: true }).catch(() => {});
  }
}
