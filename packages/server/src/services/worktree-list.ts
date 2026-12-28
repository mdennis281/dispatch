/** `git worktree list`: reading what it prints, and not running it for nothing. */
import { checkoutAt, worktreesMark } from "./checkout-files.js";

/**
 * Longest a worktree list is reused while the files git reads it from stand still.
 * They should be all of it. This is for whatever is not known here to be missing.
 */
const LIST_REUSE_MS = 5 * 60_000;

/** The last list git gave for each repository, for as long as it still stands. */
export class WorktreeLists {
  /** Repo path → the list, and the state of its files just before git was asked. */
  private readonly listed = new Map<string, { at: number; mark: string; out: string }>();

  constructor(private readonly ask: (repoPath: string) => Promise<string>) {}

  async last(repoPath: string): Promise<string> {
    const checkout = await checkoutAt(repoPath);
    // Before git runs, so a tree added while it does is a change the next call sees.
    const mark = checkout && (await worktreesMark(checkout.commonDir));
    const last = this.listed.get(repoPath);
    if (mark !== null && last?.mark === mark && Date.now() - last.at < LIST_REUSE_MS) return last.out;
    const out = await this.ask(repoPath);
    if (mark !== null) this.listed.set(repoPath, { at: Date.now(), mark, out });
    return out;
  }
}

/** Parse `git worktree list --porcelain` into per-worktree records. */
export function parseWorktreePorcelain(out: string): Array<{
  path: string;
  head?: string;
  branch: string;
  locked?: boolean;
}> {
  const records: Array<{
    path: string;
    head?: string;
    branch: string;
    locked?: boolean;
  }> = [];
  type Cur = {
    path: string;
    head?: string;
    branch?: string;
    detached: boolean;
    bare: boolean;
    locked: boolean;
  };
  let cur: Cur | null = null;
  const finalize = (c: Cur) => {
    records.push({
      path: c.path,
      head: c.head,
      branch:
        c.branch ??
        (c.detached ? "(detached)" : c.bare ? "(bare)" : "(unknown)"),
      locked: c.locked,
    });
  };
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) finalize(cur);
      cur = {
        path: line.slice("worktree ".length).trim(),
        detached: false,
        bare: false,
        locked: false,
      };
    } else if (!cur) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      cur.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      cur.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//, "");
    } else if (line.trim() === "detached") {
      cur.detached = true;
    } else if (line.startsWith("bare")) {
      cur.bare = true;
    } else if (line.startsWith("locked")) {
      cur.locked = true;
    }
  }
  if (cur) finalize(cur);
  return records;
}
