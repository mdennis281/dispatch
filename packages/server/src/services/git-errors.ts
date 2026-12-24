/**
 * How git work fails, as types. `routes/git.ts` used to tell a refused argument
 * from a failed command by running a regex over the error MESSAGE, so rewording
 * a guard in the service silently turned its 400 into a 502.
 */
import { HttpError } from "@dispatch/shared";

/** Git was never run: a rev, path or index that our own guards refused. */
export class GitInputError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

/**
 * Git ran and said no. A 502 with git's own words, which are what the person
 * needs ("your branch has no upstream", "please commit your changes").
 */
export class GitCommandError extends HttpError {
  constructor(
    args: readonly string[],
    result: { stdout: string; stderr: string; exitCode: number },
    /** Appended to the message: what the caller had to put back, or could not. */
    note = "",
  ) {
    const detail = result.stderr.trim() || result.stdout.trim() || "no output";
    super(502, `git ${args.join(" ")} failed (exit ${result.exitCode}): ${detail}${note}`, {
      // Never the arguments: those of `git commit -m` are the commit message.
      logMessage: `git ${args[0] ?? ""} failed: exit ${result.exitCode}: ${detail.split("\n")[0]}`,
    });
  }
}

/** The tree's own state is in the way: it exists already, or holds work a removal would lose. */
export class WorktreeConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

/** Past a size cap. */
export class FileTooLargeError extends HttpError {
  constructor(message: string) {
    super(413, message);
  }
}

/** An errno in words, to end a sentence with. */
export const FILE_REASON: Record<string, string> = {
  EEXIST: "a file with that name is in the way",
  ENOTDIR: "part of that path is a file, not a folder",
  ENOENT: "that folder or drive does not exist",
  EACCES: "permission denied",
  EPERM: "permission denied",
  EBUSY: "another program has it open",
  ENOSPC: "the disk is full",
  EROFS: "the disk is read-only",
};

type FileVerb = "read" | "save" | "create" | "delete";

/**
 * Something the OS refused to do with a file, said in words. Declared rather than left to
 * the generic 500, because the person saving the file can do something about
 * "another program has it open". Anything without an errno is a bug and is
 * handed back as it came.
 */
export function fileFault(verb: FileVerb, rel: string, err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== "string") return err;
  if (code === "EISDIR" || code === "ERR_FS_EISDIR") return new GitInputError(`${rel} is a folder`);
  return new HttpError(500, `Could not ${verb} ${rel}: ${FILE_REASON[code] ?? code}`, { cause: err });
}

/** {@link fileFault} for a `catch`. Put it on the one call that touches `rel`, or it blames the wrong file. */
export const faultOn = (verb: FileVerb, rel: string) => (err: unknown): never => {
  throw fileFault(verb, rel, err);
};
