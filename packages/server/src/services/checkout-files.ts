/**
 * Has anything changed that `git` or `gh` would answer differently for? Read from
 * the files they read, without starting either.
 *
 * WHY. Pollers asked the same questions all day: 16,809 `git worktree list` and
 * 3,662 `gh repo view` in the 23-hour boot of 2026-12-24, and the answers change a
 * few times an hour at most. Each asking is a process, on a machine that is short
 * of exactly that. What those answers come from is a handful of small files under
 * `.git`, and a `stat` costs no process.
 *
 * These never ANSWER the question. They say whether the last answer still stands,
 * and `null` means "cannot tell, ask": a layout not recognised here (a bare
 * repository, a folder inside a checkout, the reftable format, a config that
 * includes other files) costs a process, as it always did, and not a wrong answer.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface Checkout {
  /** This checkout's own git directory: `.git`, or `.git/worktrees/<name>`. */
  gitDir: string;
  /** The one every worktree of the repository shares. */
  commonDir: string;
}

const isMissing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** The checkout whose ROOT is `dir`, or null for anything else, a folder inside one included. */
export async function checkoutAt(dir: string): Promise<Checkout | null> {
  try {
    const dotGit = join(dir, ".git");
    let gitDir = dotGit;
    if (!(await stat(dotGit)).isDirectory()) {
      const to = /^gitdir: (.+?)\s*$/.exec(await readFile(dotGit, "utf8"))?.[1];
      if (!to) return null;
      gitDir = resolve(dir, to);
    }
    // A pruned worktree keeps its `.git` file, and git will not answer there.
    await stat(join(gitDir, "HEAD"));
    const shared = await readFile(join(gitDir, "commondir"), "utf8").catch(() => null);
    return { gitDir, commonDir: shared === null ? gitDir : resolve(gitDir, shared.trim()) };
  } catch {
    return null;
  }
}

/** Changes whenever `file` is written, replaced, created or removed. */
async function mark(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch (err) {
    if (isMissing(err)) return "-";
    throw err;
  }
}

/**
 * Changes whenever a worktree is added, removed, moved, locked, or put on another
 * branch, the main one included. NOT on a commit, so an answer kept by this has a
 * stale `HEAD` sha in it.
 */
export async function worktreesMark(commonDir: string): Promise<string | null> {
  try {
    // Branches live in a table there, and `HEAD` is a stub that never changes.
    if ((await mark(join(commonDir, "reftable"))) !== "-") return null;
    const root = join(commonDir, "worktrees");
    const names = await readdir(root).catch((err: unknown) => {
      if (isMissing(err)) return [] as string[];
      throw err;
    });
    const trees = await Promise.all(
      names.sort().map(async (n) => [n, ...(await Promise.all(["HEAD", "gitdir", "locked"].map((f) => mark(join(root, n, f)))))].join(" ")),
    );
    return [await mark(join(commonDir, "HEAD")), ...trees].join("\n");
  } catch {
    return null;
  }
}

export interface Remotes {
  /** Everything in the config that is not about a branch. */
  text: string;
  /** Whether it names any remote at all. */
  any: boolean;
}

/**
 * What decides which GitHub repository a checkout belongs to. Branch sections are
 * left out: every `git push -u` writes one, and none of them names a remote's URL.
 */
export async function remotesOf(commonDir: string): Promise<Remotes | null> {
  try {
    const text = (await readFile(join(commonDir, "config"), "utf8"))
      .split(/^(?=\s*\[)/m)
      .filter((section) => !/^\s*\[branch[\s\]]/i.test(section))
      .join("");
    // Either can add remotes from a file this did not read.
    if (/^\s*\[include/im.test(text) || /worktreeconfig/i.test(text)) return null;
    return { text, any: /^\s*\[remote\s/im.test(text) };
  } catch {
    return null;
  }
}
