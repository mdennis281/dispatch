/** What the explorer's search walks past, and how it judges what it finds. */
import { scorePath } from "./file-index.js";

/**
 * Directories a search never descends into unless explicitly asked.
 *
 * These are build output and package caches: they hold the overwhelming majority
 * of files in a checkout and essentially none of the ones anybody is looking
 * for, so walking them turns a 40ms search into a 20s one that finds a thousand
 * copies of `index.js`.
 */
export const SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  ".idea",
  "vendor",
  // Windows' per-user app storage: most of the directories under a home folder
  // and none of the projects, so a search from Home spent its whole budget here.
  "AppData",
  "$Recycle.Bin",
  "$RECYCLE.BIN",
]);

/**
 * How well an entry answers a search, or null when it does not.
 *
 * Judged on the entry's own NAME. Matching the whole path made every folder
 * inside `claude-manager/` a hit for "claude-manager", which buried the answer
 * under its own contents. A query with a slash in it (`projects/api`) is asking
 * about the path, so there the path must contain it too.
 */
export function scoreEntry(rel: string, name: string, query: string): number | null {
  const slash = query.lastIndexOf("/");
  if (slash >= 0 && !rel.toLowerCase().includes(query.toLowerCase())) return null;
  const leaf = query.slice(slash + 1);
  return leaf && name.toLowerCase() === leaf.toLowerCase() ? 1200 : scorePath(name, leaf);
}

/** `work`, or `fallback` if it has not settled within `ms`. */
export async function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((done) => {
    timer = setTimeout(() => done(fallback), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
