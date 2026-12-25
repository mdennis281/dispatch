/**
 * Test-only: delete a temp folder, waiting for Windows to let go of it.
 *
 * Windows will not delete a file somebody has open, or a folder some process is
 * working in. A virus scanner, or a child the test has only just stopped, holds
 * on for a moment longer than the test does, and a clean-up that throws fails
 * the test before it.
 *
 * Not `rm`'s own `maxRetries`: it starts over at every level of the tree, so what
 * is a minute for a hold at the top is hours for one two folders down. Here a hold
 * that never ends fails after `patience`, with the error that names the path. The
 * default leaves room for two of them in the 60 seconds a hook has.
 */
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const HELD = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

export async function removeTemp(path: string, patience = 20_000): Promise<void> {
  const giveUp = Date.now() + patience;
  for (;;) {
    try {
      return await rm(path, { recursive: true, force: true });
    } catch (err) {
      if (!HELD.has((err as NodeJS.ErrnoException).code ?? "") || Date.now() > giveUp) throw err;
    }
    await sleep(200);
  }
}
