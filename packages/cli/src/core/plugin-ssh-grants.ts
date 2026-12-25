/**
 * Taking a plugin's SSH key grants back from the terminal.
 *
 * The app's key store owns the file (`services/ssh-keys/store.ts` in the server) and is the only
 * one to add to it. It reads the file again whenever it has changed, so this works beside a
 * running app as well as without one.
 *
 * A grant is filed under the plugin's id and outlives its folder. `dispatch plugin remove` used
 * to leave it there, and whatever was added under that id next could use the key, though the
 * owner had never given it to that code.
 */
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SSH_KEY_PLUGIN_GRANTS_FILE, SshKeyPluginGrantsFileSchema } from "@dispatch/shared";
import { CmError } from "./manifest.js";

/**
 * Revoke every key granted to `id`, and answer how many there were. Throws when that cannot be
 * done, and the caller then changes nothing: a file that is damaged or cannot be read grants
 * nothing today, and all that is in it once somebody mends it.
 */
export async function revokePluginSshGrants(configDir: string, id: string): Promise<number> {
  const file = join(configDir, SSH_KEY_PLUGIN_GRANTS_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new CmError(`could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const doc = parse(text);
  const grants = SshKeyPluginGrantsFileSchema.safeParse(doc).data?.grants;
  if (!grants) throw new CmError(`${file} is not a valid list of plugin key grants. Fix or delete it.`);
  const kept = grants.filter((g) => g.pluginId !== id);
  if (kept.length === grants.length) return 0;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ version: 1, grants: kept }, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw new CmError(`could not write ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return grants.length - kept.length;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
