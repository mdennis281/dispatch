import { describe, expect, it } from "vitest";
import { pidAlive } from "./pid.js";

describe("pidAlive", () => {
  it("says this process is alive", () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  it("says a pid that cannot exist is not", () => {
    // 2^31-ish: above every platform's pid_max, so it is never assigned.
    expect(pidAlive(2_147_483_600)).toBe(false);
  });

  it("treats EPERM as ALIVE — the process exists, we just may not signal it", () => {
    // pid 1 is init/System: present on every platform, and not ours to signal.
    // Whatever the OS says, the answer must not be "dead" (that would turn a
    // failed kill into a reported success). On Windows pid 1 doesn't resolve, so
    // only assert the EPERM branch where it actually applies.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      expect(pidAlive(1)).toBe(true);
    }
  });
});
