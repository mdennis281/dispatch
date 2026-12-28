/**
 * Where on disk a command runs: the folder its text moves to, and the repository
 * and branch found there. The reading of the text is `readShellCalls` (shared);
 * this is the half that needs a disk.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ShellMoves } from "@dispatch/shared";
import { samePath } from "./path-key.js";
import { findGitDir } from "./workflow.js";

/** What is checked out in one folder. */
export interface Checkout {
  folder: string;
  /** Null when detached. */
  branch: string | null;
  /** True in a linked worktree. */
  linked: boolean;
  /** Its own git dir: one per checkout. */
  gitDir: string;
  /** The git dir every worktree of this repository shares: one per repository. */
  commonDir: string;
}

/** The checkout `folder` is in, or null when it does not exist or is in no repository. Never throws. */
export async function checkoutAt(folder: string): Promise<Checkout | null> {
  try {
    // `findGitDir` walks up, so a mistyped worktree path under the primary
    // checkout would otherwise be judged as the primary checkout.
    if (!(await stat(folder)).isDirectory()) return null;
    const info = await findGitDir(folder);
    if (!info) return null;
    const head = await readFile(join(info.gitDir, "HEAD"), "utf8").catch(() => "");
    // Only a linked worktree has this file. A submodule's `.git` is a file as well, but it is its own repository.
    const common = await readFile(join(info.gitDir, "commondir"), "utf8").catch(() => "");
    return {
      folder,
      branch: /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null,
      linked: info.linked,
      gitDir: info.gitDir,
      commonDir: common.trim() ? resolve(info.gitDir, common.trim()) : info.gitDir,
    };
  } catch {
    return null;
  }
}

/** Whether two checkouts are of one repository. */
export function sameRepository(a: Checkout, b: Checkout): boolean {
  return samePath(a.commonDir, b.commonDir);
}

/** Follow `moves` from `base`, or null when they or the start are not known. */
export function folderAfter(moves: ShellMoves, base: string | undefined): string | null {
  if (!moves) return null;
  let folder = base;
  for (const move of moves) {
    const to = hostPath(move);
    if (to === null) return null;
    if (isAbsolute(to)) folder = to;
    else if (folder === undefined) return null;
    else folder = resolve(folder, to);
  }
  return folder ?? null;
}

/**
 * A path as a shell writes it, as this machine's file system takes it. Git Bash
 * says `/c/Users/x` for `C:\Users\x`; its other rooted paths are mounts only it
 * can resolve, so they come back null.
 */
export function hostPath(path: string, platform: NodeJS.Platform = process.platform): string | null {
  if (/^~(?:[\\/]|$)/.test(path)) return join(homedir(), path.slice(1));
  if (platform !== "win32" || !/^[\\/]/.test(path)) return path;
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path);
  return drive ? `${drive[1]?.toUpperCase()}:/${drive[2] ?? ""}` : null;
}
