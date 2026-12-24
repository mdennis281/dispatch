/**
 * A deadline that actually lets go of the caller.
 *
 * execa's own `timeout` does not, on Windows. The `git` on PATH there is a shim
 * that runs the real git as a child: execa kills the shim, the child keeps the
 * output pipes open, and execa goes on waiting for them. Measured 2026-12-24
 * with a git told to hang for 12 s: `timeout: 1000` came back after 12.9 s
 * (saying `timedOut: true`), a tree-kill at 1 s came back after 2.7 s. `gh` is
 * one binary, but it runs `git` itself for anything that reads the checkout.
 *
 * So the whole TREE is killed, and it is the only kill: ending the parent first
 * orphans the children before `taskkill /T` can enumerate them. If the tree
 * still has not let go after a grace period, the caller is released anyway.
 */
import treeKill from "tree-kill";

/** Between asking the tree to stop and giving up on it. */
export const KILL_GRACE_MS = 5_000;

export type KillTree = (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
const realKillTree: KillTree = (pid, signal) => treeKill(pid, signal, () => {});

/**
 * Settles as `child` does, or as a timed-out execa failure once `timeoutMs` has
 * passed: `timedOut` and `failed` set, and NO `exitCode`. That last part matters
 * because a killed process reports 1, which is also how `git merge-base
 * --is-ancestor` and `gh pr view` answer "no".
 */
export function withDeadline<T>(
  child: PromiseLike<T> & { pid?: number },
  o: { timeoutMs: number; reject: boolean; label: string; graceMs?: number; killTree?: KillTree },
): Promise<T> {
  const killTree = o.killTree ?? realKillTree;
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: unknown, threw: boolean): void => {
      clearTimeout(deadline);
      clearTimeout(giveUp);
      const r = (outcome && typeof outcome === "object" ? outcome : {}) as Record<string, unknown>;
      // Finished by itself in the instant the deadline fired: that is an answer.
      if (!expired || (!threw && r.exitCode === 0)) {
        if (threw) reject(outcome as Error);
        else resolve(outcome as T);
        return;
      }
      const message = `${o.label} timed out after ${o.timeoutMs}ms`;
      const failure = Object.assign(new Error(message), {
        shortMessage: message,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
        exitCode: undefined,
        failed: true,
        timedOut: true,
      });
      if (o.reject) reject(failure);
      else resolve(failure as unknown as T);
    };
    const deadline = setTimeout(() => {
      expired = true;
      // SIGTERM first, so a POSIX git still removes its lock files. Windows has
      // no such thing: both signals are `taskkill /T /F`.
      if (child.pid !== undefined) killTree(child.pid, "SIGTERM");
      giveUp = setTimeout(() => {
        if (child.pid !== undefined) killTree(child.pid, "SIGKILL");
        settle(undefined, true);
      }, o.graceMs ?? KILL_GRACE_MS);
    }, o.timeoutMs);
    child.then(
      (r) => settle(r, false),
      (err: unknown) => settle(err, true),
    );
  });
}
