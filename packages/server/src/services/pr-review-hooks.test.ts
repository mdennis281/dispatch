import { describe, expect, it, vi } from "vitest";
import type { PRRef } from "@dispatch/shared";
import { armPrWatch, brokerPrCatalog, discoverOpenPrs } from "./pr-review-hooks.js";

const resolved = vi.hoisted(() => ({ policy: { enabled: true, identity: "self" } }));
vi.mock("./reviewer.js", () => ({ resolveReviewer: async () => resolved }));

const REF: PRRef = { number: 7, url: "u", branch: "b", repo: "o/r" } as PRRef;

describe("armPrWatch", () => {
  function setup(policy: { enabled: boolean; identity: string }) {
    resolved.policy = policy;
    const order: string[] = [];
    let tracked!: () => void;
    const deps = {
      store: {
        chatOrNull: async () => ({ id: "c1", projectId: "p1" }),
        projectOrNull: async () => ({ id: "p1" }),
      },
      prRegistry: {
        track: () => new Promise<null>((done) => {
          tracked = () => {
            order.push("tracked");
            done(null);
          };
        }),
        requestReviewAgent: async () => void order.push("request"),
      },
      prReviewWatcher: {
        arm: async () => void order.push("arm"),
        nudgeReview: async () => void order.push("nudge"),
      },
    };
    armPrWatch(deps as never, "c1", REF);
    return { order, tracked: () => tracked() };
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("asks for a self-review only once the catalog has the row", async () => {
    // The request refuses on a PR the catalog has never seen, and the two used to race.
    const { order, tracked } = setup({ enabled: true, identity: "self" });
    await settle();
    expect(order).toEqual(["arm"]);
    tracked();
    await settle();
    expect(order).toEqual(["arm", "tracked", "request", "nudge"]);
  });

  it("leaves a dedicated account to GitHub's own queue, and only nudges", async () => {
    // A second, local request would give the sweep two ways to trigger one review.
    const { order } = setup({ enabled: true, identity: "account" });
    await settle();
    expect(order).toEqual(["arm", "nudge"]);
  });

  it("asks nobody when the project has no reviewer", async () => {
    const { order } = setup({ enabled: false, identity: "self" });
    await settle();
    expect(order).toEqual(["arm"]);
  });
});

describe("brokerPrCatalog", () => {
  it("forwards every argument of requestReviewAgent", async () => {
    // A hand-written arrow once dropped the options, and every type still checked.
    const seen: unknown[][] = [];
    const catalog = brokerPrCatalog({
      requestReviewAgent: async (...args: unknown[]) => void seen.push(args),
    } as never);
    await catalog.requestReviewAgent("o/r", 7, "c1", { maxRounds: 5 });
    expect(seen).toEqual([["o/r", 7, "c1", { maxRounds: 5 }]]);
  });

  it("answers no card for a PR the catalog has never seen", async () => {
    const catalog = brokerPrCatalog({
      refresh: async () => null, findByThread: async () => null, requestReviewAgent: async () => null,
    } as never);
    expect(await catalog.refresh("o/r", 1)).toBeNull();
    expect(await catalog.refreshByThread("t")).toBeNull();
    expect(await catalog.snapshotByThread("t")).toBeNull();
  });
});

describe("discoverOpenPrs", () => {
  it("skips a project whose repo or PR list cannot be read, and keeps the rest", async () => {
    const pr = { number: 1, url: "u", branch: "b", title: "T", state: "open" };
    const found = await discoverOpenPrs({
      store: { listProjects: async () => [{ id: "none" }, { id: "broken" }, { id: "ok" }] },
      github: {
        repoForProject: async (p: { id: string }) => {
          if (p.id === "none") throw new Error("no remote");
          return `o/${p.id}`;
        },
        projectOpenPrs: async (repo: string) => {
          if (repo === "o/broken") throw new Error("no auth");
          return [pr];
        },
      },
    } as never);
    expect(found).toEqual([{ projectId: "ok", ref: { ...pr, repo: "o/ok" } }]);
  });
});
