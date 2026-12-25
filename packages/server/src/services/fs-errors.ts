/** How the file explorer fails, as types. Its writes report per path instead (`FsMutationResult`). */
import { HttpError } from "@dispatch/shared";
import { FILE_REASON } from "./git-errors.js";

/**
 * A path the caller got wrong — relative, or empty.
 *
 * A distinct type so the routes can answer 400 (you sent something malformed)
 * rather than 404 (it isn't there). Those are different problems with different
 * fixes, and collapsing them makes a client bug look like a missing file.
 */
export class FsPathError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

/**
 * A folder the OS would not list, in words. A 404 whether it is missing or not
 * ours to read: both are normal for a browser to hit (a stale bookmark, someone
 * else's home directory). Anything without an errno is a bug and is handed back
 * as it came, where every failure here used to be called a missing file.
 */
export function unreadableFolder(path: string, err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== "string") return err;
  const reason = code === "ENOTDIR" ? "it is a file, not a folder"
    : code === "ENOENT" ? "it does not exist"
    : FILE_REASON[code] ?? code;
  return new HttpError(404, `Could not open ${path}: ${reason}`, { cause: err });
}
