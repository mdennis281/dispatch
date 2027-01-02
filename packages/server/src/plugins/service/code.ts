/**
 * Importing a plugin's server code, more than once if need be.
 *
 * Node keeps every module it has imported under its path, for good. Importing the
 * same path again answers with the old code, and `?v=2` on the entry renews the
 * entry alone: what it imports (`./alerts.js`) still comes from the cache, so an
 * update ran half old and half new. Only a path nobody has imported is read anew,
 * which is why a second start runs from a copy of the plugin's folder.
 *
 * The first import from a folder needs no copy, so a boot makes none.
 */
import { existsSync } from "node:fs";
import { cp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Where the code being imported lives. */
export interface PluginCodeSource {
  id: string;
  dir: string;
  builtin: boolean;
}

export type ImportPluginModule = (url: string, from: PluginCodeSource) => Promise<unknown>;

export class PluginCode {
  /** Folders, not entry files: an update may name another entry, which imports the same `./part.js`. */
  private readonly imported = new Set<string>();
  private copies = 0;

  /** `root` is emptied before the first copy: what is in it is from an earlier process. */
  constructor(private readonly root: string) {}

  readonly import: ImportPluginModule = async (url, from) => {
    // A built-in's files change only with Dispatch itself. And it must not be moved: in
    // `pnpm dev` it is TypeScript, which only compiles at the path tsconfig maps.
    if (from.builtin || !this.imported.has(from.dir)) {
      this.imported.add(from.dir);
      return import(url);
    }
    const copy = await this.copyOf(from);
    return import(pathToFileURL(join(copy, relative(from.dir, fileURLToPath(url)))).href);
  };

  private async copyOf({ id, dir }: PluginCodeSource): Promise<string> {
    const n = ++this.copies;
    if (n === 1) await rm(this.root, { recursive: true, force: true });
    const to = join(this.root, String(n), id);
    await mkdir(join(this.root, String(n)), { recursive: true });
    const source = await realpath(dir); // a linked plugin is a junction
    await cp(source, to, {
      recursive: true,
      dereference: true,
      filter: (path) => path === source || (basename(path) !== ".git" && basename(path) !== "node_modules"),
    });
    // Only a linked working tree has one (an install leaves it out). Pointed at and not
    // copied: following a pnpm link copies whatever is on the other side of it.
    const modules = join(source, "node_modules");
    if (existsSync(modules)) await symlink(modules, join(to, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    return to;
  }

  /** Best-effort: a native module still loaded from a copy cannot be deleted on Windows. */
  async dispose(): Promise<void> {
    if (this.copies) await rm(this.root, { recursive: true, force: true }).catch(() => {});
  }
}
