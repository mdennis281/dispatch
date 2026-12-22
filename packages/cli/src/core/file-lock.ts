/**
 * Cross-process mutual exclusion on one file, for files two processes write.
 *
 * `mkdir` is atomic on every filesystem Node runs on, and the owner record
 * (`<file>.lock/owner.json`: pid + nonce) lets a lock left behind by a crashed
 * process be recovered rather than waited on forever.
 *
 * Lives in the CLI core because it is the one package both the server and the
 * CLI import: `auth.json` (server only today) and `integration-tokens.json`
 * (server AND `dispatch token create`) both lock through it. They used to carry
 * two hand-synced copies of this loop, and a lock is exactly the code where a
 * fix landing in one copy and not the other goes unnoticed until two writers
 * collide.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Is `pid` running? Signal 0 tests without signalling, on Windows too.
 *
 * Anything but ESRCH counts as alive. EPERM means it exists and we may not
 * signal it, and an unexpected error must not let us steal a live owner's lock.
 */
async function processIsAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface FileLockOptions {
  /** How long to wait for a live owner before giving up. */
  waitMs: number;
  /** The error to throw when `waitMs` runs out. Each caller speaks its own error type. */
  busy: () => Error;
}

/** Run `task` holding the lock on `path`. */
export async function withFileLock<T>(path: string, task: () => Promise<T>, opts: FileLockOptions): Promise<T> {
  const lockDir = `${path}.lock`;
  const ownerFile = join(lockDir, "owner.json");
  const nonce = randomUUID();
  const deadline = Date.now() + opts.waitMs;
  for (;;) {
    try {
      await mkdir(lockDir, { recursive: false });
      try {
        await writeFile(ownerFile, JSON.stringify({ pid: process.pid, nonce, acquiredAt: Date.now() }), {
          mode: 0o600,
        });
      } catch (error) {
        await rmdir(lockDir).catch(() => {});
        throw error;
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const owner = JSON.parse(await readFile(ownerFile, "utf8")) as { pid?: unknown };
        stale = typeof owner.pid === "number" && !(await processIsAlive(owner.pid));
      } catch {
        // No readable owner record: either the holder is between its mkdir and
        // its write (wait for it), or it died in that gap (the dir goes stale).
        try {
          stale = Date.now() - (await stat(lockDir)).mtimeMs > 1_000;
        } catch {
          continue;
        }
      }
      if (stale) {
        // Rename before deleting, so two waiters that both judged it stale
        // cannot each remove the lock the other has just taken.
        const quarantine = `${lockDir}.stale-${randomUUID()}`;
        try {
          await rename(lockDir, quarantine);
          await unlink(join(quarantine, "owner.json")).catch(() => {});
          await rmdir(quarantine).catch(() => {});
        } catch (renameError) {
          const code = (renameError as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "EEXIST") throw renameError;
        }
        continue;
      }
      if (Date.now() >= deadline) throw opts.busy();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await task();
  } finally {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        // Only release a lock this call still owns. After a stale-owner
        // recovery the dir may belong to someone else.
        const owner = JSON.parse(await readFile(ownerFile, "utf8")) as { nonce?: unknown };
        if (owner.nonce !== nonce) break;
        await unlink(ownerFile).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        await rmdir(lockDir);
        break;
      } catch {
        if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 25));
        // A final failure leaves only this exact lock dir and owner metadata;
        // the bounded stale-owner path above recovers it after process death.
      }
    }
  }
}
