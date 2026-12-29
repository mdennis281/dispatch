/**
 * Is `pid` a running process? Signal 0 is not delivered, on Windows either: it
 * only asks whether the pid can be addressed.
 *
 * EPERM means the process EXISTS and this user may not signal it. Reading that as
 * dead would report a kill that failed as one that worked, and hand a live
 * owner's directory to somebody else. Anything else counts as gone.
 *
 * `file-lock.ts` asks a stricter question on purpose (anything but ESRCH is
 * alive), because there a wrong "gone" steals a lock.
 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}
