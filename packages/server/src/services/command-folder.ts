/**
 * Where on disk a command runs: the folder its text moves to, and the repository
 * and branch found there. The reading of the text is `readShellCalls` (shared);
 * this is the half that needs a disk. Like `checkout-files.ts`, which finds the
 * git directories, it reads git's files and starts no process: it runs before
 * every `git` command of every chat.
 */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { repoSlug, type ShellMoves } from "@dispatch/shared";
import { checkoutAt, type Checkout } from "./checkout-files.js";
import { samePath } from "./path-key.js";

/** What is checked out where a command runs. */
export interface CommandFolder extends Checkout {
  folder: string;
  /** Null when detached. */
  branch: string | null;
  /** True in a linked worktree. */
  linked: boolean;
}

/** What `folder`, or the checkout it is inside, has checked out. Null when it does not exist or is in no repository. */
export async function commandFolder(folder: string): Promise<CommandFolder | null> {
  // Asked first because the search goes up: a mistyped worktree path under the
  // primary checkout would otherwise be judged as the primary checkout.
  if (!(await stat(folder).catch(() => null))?.isDirectory()) return null;
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const at = await checkoutAt(dir);
    if (at) return { ...at, folder, branch: await branchIn(at.gitDir), linked: at.gitDir !== at.commonDir };
    if (dirname(dir) === dir) return null;
  }
}

/** The branch a checkout's git directory has checked out, or null when detached. */
async function branchIn(gitDir: string): Promise<string | null> {
  const head = await readFile(join(gitDir, "HEAD"), "utf8").catch(() => "");
  return /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
}

/** Whether two checkouts are of one repository. By real path: git writes that one into a worktree, whatever link led there. */
export async function sameRepository(a: Checkout, b: Checkout): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(({ commonDir }) => realpath(commonDir).catch(() => commonDir)));
  return samePath(x ?? "", y ?? "");
}

/**
 * The `owner/repo` of a repository's `origin`, lowercased, or null when its config names none.
 * Not through `remotesOf`, which will not answer for a config that MAY hold remotes elsewhere:
 * right for a cache, but here it left every sparse checkout without a name.
 */
export async function originRepo({ commonDir }: Checkout): Promise<string | null> {
  const config = await readFile(join(commonDir, "config"), "utf8").catch(() => "");
  const origin = config.split(/^(?=\s*\[)/m).find((section) => /^\s*\[remote "origin"\]/i.test(section));
  const url = /^\s*url\s*=\s*(\S+)/im.exec(origin ?? "")?.[1];
  return url ? repoSlug(url) : null;
}

/**
 * What `git checkout name` would find: a branch (here or on origin) or tag to switch
 * to, or a file to restore. Null is neither, as things are before the command runs.
 */
export async function checkoutTarget({ commonDir, folder }: CommandFolder, name: string): Promise<"ref" | "file" | null> {
  if (await hasRef(commonDir, ["heads", "remotes/origin", "tags"].map((kind) => `refs/${kind}/${name}`))) return "ref";
  return (await stat(resolve(folder, name)).catch(() => null)) ? "file" : null;
}

/** Whether the repository has any of `refs`, each in a file of its own or packed with the others. */
async function hasRef(commonDir: string, refs: string[]): Promise<boolean> {
  for (const ref of refs) {
    if ((await stat(join(commonDir, ref)).catch(() => null))?.isFile()) return true;
  }
  const packed = await readFile(join(commonDir, "packed-refs"), "utf8").catch(() => "");
  return packed.split("\n").some((line) => refs.includes(line.trim().split(" ")[1] ?? ""));
}

/**
 * Whether git would turn down a switch to `branch`: one to be made that is there
 * already, or one another worktree has checked out. As things are before the command runs.
 */
export async function switchRefused({ gitDir, commonDir }: Checkout, branch: string, makes = false): Promise<boolean> {
  if (makes && (await hasRef(commonDir, [`refs/heads/${branch}`]))) return true;
  const linked = await readdir(join(commonDir, "worktrees")).catch(() => [] as string[]);
  const others = [commonDir, ...linked.map((name) => join(commonDir, "worktrees", name))].filter((dir) => !samePath(dir, gitDir));
  return (await Promise.all(others.map(branchIn))).includes(branch);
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
