/**
 * What waits for what in the warm pass. The regression these guard against is
 * silent: put the heal back in front and everything still works, 3m48s later
 * (a 2,983-chat install, 2026-12-24).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLogs } from "../log.js";
import { runWarmPass, type WarmPassDeps } from "./warm-pass.js";

let order: string[];
let disposed: boolean;
let logs: ReturnType<typeof captureLogs>;

beforeEach(() => {
  order = [];
  disposed = false;
  logs = captureLogs({ level: "info" });
});
afterEach(() => logs.restore());

const mark = (name: string) => async (): Promise<void> => void order.push(name);

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

function deps(over: Partial<WarmPassDeps> = {}): WarmPassDeps {
  return {
    worktreeDetector: { start: mark("baseline"), heal: mark("heal") },
    resume: { restore: mark("resumes") },
    terminals: { reconcile: mark("roster"), sweep: mark("sweep") },
    prRegistry: { backfill: mark("backfill") },
    runner: { reconcile: mark("runners") },
    plugins: { activateAll: mark("plugins") },
    pause: { resumeLeftHalted: mark("halted") },
    armTerminalSweep: () => void order.push("arm sweep"),
    startWatchers: () => void order.push("watchers"),
    isDisposed: () => disposed,
    ...over,
  };
}

const named = (msg: string) => logs.records.filter((r) => r.msg === msg);

describe("runWarmPass ordering", () => {
  it("starts watchers and plugins while the baseline is still being taken", async () => {
    const baseline = gate();
    const pass = runWarmPass(
      deps({ worktreeDetector: { start: () => baseline.wait, heal: mark("heal") } }),
    );
    await vi.waitFor(() => expect(order).toContain("plugins"));
    expect(order).toContain("watchers");
    // The load-bearing half: no resumed turn before the baseline is in.
    expect(order).not.toContain("resumes");
    baseline.open();
    await pass;
    expect(order).toContain("resumes");
  });

  it("holds nothing behind the heal", async () => {
    const heal = gate();
    const pass = runWarmPass(
      deps({ worktreeDetector: { start: mark("baseline"), heal: () => heal.wait } }),
    );
    await vi.waitFor(() =>
      expect(order).toEqual(expect.arrayContaining(["resumes", "watchers", "plugins"])),
    );
    heal.open();
    await pass;
  });

  it("asks for the baseline before anything else, and heals last", async () => {
    await runWarmPass(deps());
    expect(order[0]).toBe("baseline");
    expect(order.at(-1)).toBe("heal");
  });

  it("keeps the orders the other steps depend on", async () => {
    await runWarmPass(deps());
    const before = (a: string, b: string): void =>
      expect(order.indexOf(a), `${a} before ${b}`).toBeLessThan(order.indexOf(b));
    before("backfill", "watchers"); // the first PR sweep needs the catalog
    before("runners", "plugins"); // autostart asks whether its process is alive
    before("roster", "sweep");
  });
});

describe("runWarmPass logging", () => {
  it("names every step with its own duration, and sums them up at the end", async () => {
    await runWarmPass(
      deps({
        terminals: { reconcile: mark("roster"), sweep: async () => ({ pruned: 3, dropped: 1 }) },
      }),
    );
    const steps = named("warm step finished");
    expect(steps.map((r) => r.step)).toEqual(
      expect.arrayContaining([
        "worktree baseline",
        "auto-resume restore",
        "terminal roster",
        "terminal sweep",
        "PR catalog backfill",
        "runner reconcile",
        "plugin activation",
        "worktree heal",
      ]),
    );
    for (const r of steps) expect(typeof r.ms).toBe("number");
    expect(steps.find((r) => r.step === "terminal sweep")!.counts).toEqual({ pruned: 3, dropped: 1 });
    expect(named("warm pass complete")[0]!.steps).toHaveProperty("worktree heal");
  });

  it("names a failing step and carries on with the rest", async () => {
    await runWarmPass(
      deps({
        prRegistry: { backfill: () => Promise.reject(new Error("disk")) },
        runner: {
          reconcile: () => {
            throw new Error("sync throw");
          },
        },
      }),
    );
    expect(named("warm step failed (continuing)").map((r) => r.step)).toEqual([
      "PR catalog backfill",
      "runner reconcile",
    ]);
    expect(order).toEqual(expect.arrayContaining(["watchers", "plugins", "heal"]));
  });
});

describe("runWarmPass under shutdown", () => {
  it("arms nothing once disposed, and waits for both halves to unwind", async () => {
    const baseline = gate();
    const roster = gate();
    let settled = false;
    const pass = runWarmPass(
      deps({
        worktreeDetector: { start: () => baseline.wait, heal: mark("heal") },
        terminals: { reconcile: () => roster.wait, sweep: mark("sweep") },
      }),
    ).then(() => {
      settled = true;
    });
    disposed = true;
    roster.open();
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false); // the baseline is still in flight
    baseline.open();
    await pass;
    expect(order).toEqual([]);
  });
});
