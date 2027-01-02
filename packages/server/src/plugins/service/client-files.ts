/**
 * The version in a browser bundle's URL: `/plugins/<id>/@v-<hash>/<file>`.
 *
 * A tab never imports a URL twice, so an open one gets an update only under another URL.
 * In the path and not as `?v=`, because the files a bundle imports (`./chunk.js`) are
 * resolved against it, and would otherwise be the old ones. A hash of the files and not a
 * counter, so that a restart, or an update of the server half alone, leaves open tabs be.
 */
import { resolve } from "node:path";
import { hashPluginTree } from "@dispatch/cli/core";
import { manifestPathDir, type PluginManifest } from "@dispatch/shared";

const VERSION = /^@v-[0-9a-f]+\//;

/** Undefined without a browser half, or when it cannot be read: the URL then has no version. */
export async function clientVersion(dir: string, manifest: PluginManifest | undefined): Promise<string | undefined> {
  if (!manifest?.client) return undefined;
  const hash = await hashPluginTree(resolve(dir, manifestPathDir(manifest.client))).catch(() => undefined);
  return hash?.slice(0, 12);
}

export function clientUrl(id: string, file: string, version: string | undefined): string {
  return `/plugins/${id}/${version ? `@v-${version}/` : ""}${file}`;
}

/** The path inside the client folder. Whatever version is asked for, what is there is served. */
export function withoutVersion(path: string): string {
  return path.replace(VERSION, "");
}
