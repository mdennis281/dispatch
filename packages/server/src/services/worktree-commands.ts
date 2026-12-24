/**
 * Reading worktree intent out of what an agent RAN: the shell commands that cut a
 * tree, and the text the harness's `EnterWorktree` tool answers with. Pure string
 * work, shared by the detector, its transcript scan and the shell guard.
 *
 * A change to what these accept also needs a bump of `CLAIMS_VERSION`
 * (worktree-claims.ts), or transcripts already read keep their old answer.
 */

/**
 * Pull the worktree path out of an `EnterWorktree` tool result, whose text reads
 * "Created worktree at <path> on branch <branch>. …". The path may contain
 * spaces, so it's matched non-greedily up to the " on branch " separator; the
 * second form covers a result that names a path but no branch.
 */
export function parseEnterWorktreeResult(
  content: unknown,
): { path: string; branch?: string } | undefined {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((c) =>
              typeof c === "string"
                ? c
                : typeof (c as { text?: unknown })?.text === "string"
                  ? (c as { text: string }).text
                  : "",
            )
            .join("\n")
        : "";
  if (!text) return undefined;
  // The branch runs to the sentence terminator, NOT to the first dot — a dot is
  // legal in a branch name (`release/v1.2.3`), so only a `.` that ends the
  // sentence (followed by space or end) closes it.
  const withBranch = /worktree at (.+?) on branch (\S+?)(?=\.(?:\s|$)|\s|$)/.exec(
    text,
  );
  if (withBranch) return { path: withBranch[1]!, branch: withBranch[2]! };
  const bare = /worktree at (.+?)(?:[.]\s|[.]?$|\n)/.exec(text);
  return bare ? { path: bare[1]!.trim() } : undefined;
}

const PKG_MANAGERS = new Set(["pnpm", "npm", "yarn", "npx", "bun"]);

/** Cheap gate: does the command create a worktree at all (git add / pnpm worktree)? */
export function looksLikeWorktreeCreate(command: string): boolean {
  // `add` has to be the very next word, and `worktree` a word of its own. Both
  // used to match anywhere on the line, so `git restore --worktree . ; git add -A`
  // was refused as if it cut a tree.
  if (/\bgit\b[^\n]*(?<![-\w./\\])worktree["']?[^\S\n]+["']?add\b/.test(command)) return true;
  return command.split(/[\n&|;]+/).some(runsWorktreeScript);
}

/** Option flags that consume the NEXT token as their value. */
const FLAGS_WITH_VALUE = /^(?:-C|--dir|--filter|-F|-w|--workspace|--prefix)$/;

/**
 * Does this command segment run a package-manager script literally NAMED
 * `worktree` (`pnpm worktree feat/x`, `npm run worktree x`, `pnpm -C repo
 * worktree x`)?
 *
 * This used to be `/\b(pnpm|npm|…)\b[^\n&|;]*\bworktree\b/` — a package manager
 * followed by the word "worktree" ANYWHERE in the rest of the segment. That
 * matched far more than it meant to: `npx vitest run …/worktree-reaper.test.ts`
 * is a read-only test run, and the guard refused it because the word appears in
 * a FILENAME. Anyone working on worktree code was blocked from running the tests
 * for the code they were working on.
 *
 * So the match is now positional: `worktree` has to be the first non-flag token
 * after the package manager (past `run` / `exec`), which is the only position
 * that makes it a script name rather than an argument.
 */
function runsWorktreeScript(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  // `FOO=bar pnpm worktree x` — step over leading env assignments.
  while (tokens[i] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  const pm = tokens[i];
  if (!pm) return false;
  // Tolerate an absolute path to the binary, and a `.cmd`/`.exe` shim.
  const name = pm.split(/[/\\]/).pop()!.replace(/\.(cmd|exe|ps1)$/i, "");
  if (!PKG_MANAGERS.has(name)) return false;
  i++;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "run" || tok === "run-script" || tok === "exec") {
      i++;
      continue;
    }
    if (tok.startsWith("-")) {
      i++;
      // `-C <dir>` style: the value is a separate token, not an argument yet.
      if (FLAGS_WITH_VALUE.test(tok)) i++;
      continue;
    }
    // The first real argument. It is the script name — or it isn't.
    return tok === "worktree";
  }
  return false;
}

/** Strip one layer of surrounding matching quotes from a shell token. */
function stripQuotes(tok: string): string {
  const t = tok.trim();
  if (t.length >= 2) {
    const a = t[0];
    const b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) {
      return t.slice(1, -1);
    }
  }
  return t;
}

/**
 * Extract the branch name(s) a command creates. Handles chained commands
 * (`… && …`) and both house shapes:
 *   - `git worktree add … -b <branch> …`  (also `-B`)
 *   - `pnpm worktree <branch>`            (also `pnpm run worktree`, `npm`/`yarn`,
 *                                          and a leading `-C <dir>` etc.)
 * The branch here matches what `git worktree list --porcelain` reports (e.g.
 * `feat/x`), so detection can attribute by exact branch.
 */
export function parseWorktreeBranches(command: string): string[] {
  const out: string[] = [];
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(stripQuotes);
    if (tokens.length === 0) continue;
    const first = tokens[0]!;

    if (first === "git") {
      if (!tokens.includes("worktree") || !tokens.includes("add")) continue;
      for (let i = 0; i < tokens.length; i++) {
        if ((tokens[i] === "-b" || tokens[i] === "-B") && i + 1 < tokens.length) {
          const b = tokens[i + 1];
          if (b && !b.startsWith("-")) out.push(b);
        }
      }
    } else if (PKG_MANAGERS.has(first)) {
      const wtIdx = tokens.indexOf("worktree");
      if (wtIdx < 0) continue;
      // First non-flag token after `worktree` (skipping `run`/`add`) is the branch.
      for (let i = wtIdx + 1; i < tokens.length; i++) {
        const b = tokens[i]!;
        if (b === "run" || b === "add") continue;
        if (b.startsWith("-")) continue;
        out.push(b);
        break;
      }
    }
  }
  return [...new Set(out)];
}
