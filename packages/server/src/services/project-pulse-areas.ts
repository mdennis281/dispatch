/**
 * Where in the tree the work landed, as the few parts of it worth telling apart.
 *
 * A fixed depth does not do: the top level of a monorepo is one `packages/` with
 * everything in it, and two levels down in a small repo is single files. So it starts
 * at the top and keeps splitting whichever part is largest, until the parts are of a
 * size or there are enough of them.
 */
import type { PulseArea } from "@dispatch/shared";

/** One file in one commit. */
export interface TouchedFile {
  path: string;
  additions: number;
  deletions: number;
  sha: string;
  ts: number;
}

/** More than this and the small ones are slivers nobody can read a name in. */
const MAX_AREAS = 14;
/** A part this small is left whole. */
const SPLIT_ABOVE = 0.12;
/** And no more than this out of one, or the first to be split leaves no room for the next largest. */
const MAX_CHILDREN = 5;
/** A subdirectory smaller than this stays in its parent's remainder. */
const KEEP_ABOVE = 0.025;

interface Part {
  path: string;
  files: TouchedFile[];
  lines: number;
  rest: boolean;
}

const linesOf = (files: readonly TouchedFile[]): number => files.reduce((n, f) => n + f.additions + f.deletions, 0);

/** The subdirectory of `dir` a file is in, or null for a file directly in it. */
function childOf(dir: string, path: string): string | null {
  const from = dir ? dir.length + 1 : 0;
  const slash = path.indexOf("/", from);
  return slash < 0 ? null : path.slice(0, slash);
}

/** A part as its largest subdirectories, at most `room` of them, and what is left; null when there are none. */
function split(part: Part, total: number, room = MAX_CHILDREN): Part[] | null {
  const byChild = new Map<string, TouchedFile[]>();
  const rest: TouchedFile[] = [];
  for (const file of part.files) {
    const child = childOf(part.path, file.path);
    const files = child === null ? rest : byChild.get(child);
    if (files) files.push(file);
    else byChild.set(child!, [file]);
  }
  const named: Part[] = [];
  const children = [...byChild].map(([path, files]) => ({ path, files, lines: linesOf(files), rest: false }));
  for (const child of children.sort((a, b) => b.lines - a.lines)) {
    if (child.lines >= total * KEEP_ABOVE && named.length < Math.min(MAX_CHILDREN, room)) named.push(child);
    else rest.push(...child.files);
  }
  if (named.length === 0) return null;
  return rest.length ? [...named, { path: part.path, files: rest, lines: linesOf(rest), rest: true }] : named;
}

export function pulseAreas(files: readonly TouchedFile[]): PulseArea[] {
  const moved = files.filter((f) => f.additions + f.deletions > 0);
  const total = linesOf(moved);
  if (total === 0) return [];
  // Nothing but files at the top: there is no directory to split.
  let parts = split({ path: "", files: moved, lines: total, rest: false }, total) ?? [
    { path: "", files: moved, lines: total, rest: true },
  ];
  const whole = new Set<Part>();
  for (;;) {
    const next = parts
      .filter((p) => !p.rest && !whole.has(p) && p.lines > total * SPLIT_ABOVE)
      .sort((a, b) => b.lines - a.lines)[0];
    if (!next) break;
    // It gives up its own place, and the remainder may take one.
    const into = split(next, total, MAX_AREAS - parts.length);
    if (!into) whole.add(next);
    else parts = parts.flatMap((p) => (p === next ? into : [p]));
  }
  return parts
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .map(({ path, files: own, rest, lines }) => ({
      path,
      // At the top, the files there and the directories too small to name are different things to be told.
      rest: path ? rest : own.some((f) => f.path.includes("/")),
      additions: own.reduce((n, f) => n + f.additions, 0),
      deletions: own.reduce((n, f) => n + f.deletions, 0),
      commits: new Set(own.map((f) => f.sha)).size,
      lastTs: own.reduce((n, f) => Math.max(n, f.ts), 0),
      meanTs: Math.round(own.reduce((n, f) => n + f.ts * ((f.additions + f.deletions) / lines), 0)),
    }));
}
