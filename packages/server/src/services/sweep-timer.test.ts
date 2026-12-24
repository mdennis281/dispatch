import { describe, expect, it } from "vitest";
import { captureLogs } from "../log.js";
import { drainWithin } from "./sweep-timer.js";

describe("drainWithin", () => {
  it("waits for work that finishes, and swallows its failure", async () => {
    let landed = false;
    await drainWithin(new Promise<void>((r) => setTimeout(() => { landed = true; r(); }, 10)), "PR", 5_000);
    expect(landed).toBe(true);
    await expect(drainWithin(Promise.reject(new Error("x")), "PR")).resolves.toBeUndefined();
    await expect(drainWithin(undefined, "PR")).resolves.toBeUndefined();
  });

  it("gives up on work that does not, and names it", async () => {
    const logs = captureLogs({ level: "warn" });
    await drainWithin(new Promise(() => {}), "PR", 15);
    logs.restore();
    expect(logs.records[0]).toMatchObject({ msg: "sweep still in flight at shutdown; not waiting for it", sweep: "PR" });
  });
});
