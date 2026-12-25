/**
 * Test-only: delete a temp folder, waiting for Windows to let go of it.
 *
 * Windows will not delete a file somebody has open, or a folder some process is
 * working in. A virus scanner, or a child the test has only just stopped, holds
 * on for a moment longer than the test does, and a clean-up that throws fails
 * the test before it. A hold that never ends still fails, after about 50 seconds
 * and inside the 60 a hook has, with the error that names the path.
 */
import { rm } from "node:fs/promises";

export async function removeTemp(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
