/**
 * Importing a plugin's server code, more than once if need be.
 *
 * Node keeps every module it has imported under its URL, for good. Importing the
 * same one again answers with the old code, and `?v=2` on the entry renews the
 * entry alone: what it imports (`./alerts.js`) still comes from the cache, so an
 * update ran half old and half new. So every start after the first has a number,
 * and a resolve hook passes it on from each module to those it imports.
 *
 * Not a copy of the folder, which was the first try: a linked plugin that was moved
 * no longer found the packages hoisted to its workspace, or `../../shared`.
 *
 * Packages keep their cached copy. The old code stays in memory until the process ends.
 */
import { createRequire, registerHooks } from "node:module";
import { realpath } from "node:fs/promises";
import { sep } from "node:path";

/** Where the code being imported lives. */
export interface PluginCodeSource {
  dir: string;
  builtin: boolean;
}

export type ImportPluginModule = (url: string, from: PluginCodeSource) => Promise<unknown>;

const START = "dispatch-start";
const startOf = (url: string | undefined) => (url?.includes(START) ? new URL(url).searchParams.get(START) : null);

function marked(url: string, start: string): string {
  const out = new URL(url);
  out.searchParams.set(START, start);
  return out.href;
}

/** For the process, and not for each host: a hook cannot tell whose module it is asked about. */
let starts = 0;

function passStartsOn(): void {
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      const start = startOf(context.parentURL);
      if (!start || !found.url.startsWith("file:") || found.url.includes("/node_modules/")) return found;
      return { ...found, url: marked(found.url, start) };
    },
  });
}

/** CommonJS is kept by file name, whatever the URL says. */
async function forgetCommonJs(dir: string): Promise<void> {
  const { cache } = createRequire(import.meta.url);
  const root = (await realpath(dir)) + sep;
  for (const file of Object.keys(cache)) {
    // A native module cannot be loaded anew, and its wrapper asks for it by the same name.
    if (file.startsWith(root) && !file.endsWith(".node") && !file.includes(`${sep}node_modules${sep}`)) delete cache[file];
  }
}

export class PluginCode {
  /** Folders, not entry files: an update may name another entry, which imports the same `./part.js`. */
  private readonly imported = new Set<string>();

  readonly import: ImportPluginModule = async (url, { dir, builtin }) => {
    // A built-in's files change only with Dispatch itself.
    if (builtin || !this.imported.has(dir)) {
      this.imported.add(dir);
      return import(url);
    }
    if (!starts) passStartsOn();
    const start = String(++starts);
    await forgetCommonJs(dir);
    return import(marked(url, start));
  };
}
