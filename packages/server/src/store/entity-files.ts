/**
 * One JSON file per record, named by its id: how the projects, agents, modes and
 * chat records are read, listed and replaced.
 */
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import type * as z from "zod";
import { assertEntityId, isEntityId } from "./entity-id.js";
import { readJson, writeJsonAtomic, type KeyedMutex } from "./fsq.js";

export class EntityFiles {
  constructor(private readonly mutex: KeyedMutex) {}

  async listDir(dir: string): Promise<string[]> {
    if (!existsSync(dir)) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -".json".length))
      // A file on disk whose name isn't a legal id can't be one of our entities,
      // and must not be handed back: `getX` would throw on it and take the whole
      // listing down with it.
      .filter(isEntityId);
  }

  /**
   * `<dir>/<id>.json` for one of the flat entity namespaces, id checked.
   * The kind in the error comes off the directory, de-pluralised so it reads the
   * same as the chat one: `projects` → "invalid project id".
   */
  entityFile(dir: string, id: string): string {
    return join(dir, `${assertEntityId(basename(dir).replace(/s$/, ""), id)}.json`);
  }

  async readEntity<T>(
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T | null> {
    const raw = await readJson(path);
    if (raw === undefined) return null;
    return schema.parse(raw);
  }

  async writeEntity<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    value: T,
  ): Promise<T> {
    const validated = schema.parse(value);
    await this.mutex.run(key, () => writeJsonAtomic(path, validated));
    return validated;
  }
}
