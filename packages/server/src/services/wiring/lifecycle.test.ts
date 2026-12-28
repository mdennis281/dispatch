import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLogs, FLOOD_MAX, resetLoggingForTest } from "../../log.js";
import { createLifecycle, type LifecycleDeps } from "./lifecycle.js";

/** What a call answers, where `undefined` will not do. */
const ANSWERS: Record<string, unknown> = {
  "store.listChats": [],
  "store.getSettings": {},
  "metricsBackfill.run": { ran: true, rows: 3, chats: 2 },
  "tokenBackfill.run": { ran: true, rows: 5, chats: 4 },
};

/** The lifecycle over stand-ins that note every call, and throw from the ones `breaks` picks. */
function rig() {
  const calls: string[] = [];
  const state = { breaks: (_call: string): boolean => false };
  const call = (name: string): void => {
    calls.push(name);
    if (state.breaks(name)) throw new Error(`${name} broke`);
  };
  const service = (name: string) =>
    new Proxy({}, {
      get: (_target, key) => () => {
        call(`${name}.${String(key)}`);
        if (name === "bus") return () => call("bus.off");
        return Promise.resolve(ANSWERS[`${name}.${String(key)}`]);
      },
    });
  const deps = new Proxy({}, {
    get: (_target, name) =>
      name === "refreshKnownChats" ? async () => call(name) : service(String(name)),
  }) as LifecycleDeps;
  return { calls, state, lifecycle: createLifecycle(deps) };
}

/** Long enough for the backfills nobody awaits. */
const settled = () => new Promise((r) => setTimeout(r, 10));

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => {
  // The count behind FLOOD_MAX outlives a test, and the first one here uses it up.
  resetLoggingForTest();
  logs = captureLogs({ level: "warn" });
});
afterEach(() => logs.restore());

describe("dispose()", () => {
  async function disposing(breaks: (call: string) => boolean): Promise<string[]> {
    const { calls, state, lifecycle } = rig();
    await lifecycle.start();
    await lifecycle.warm();
    await settled();
    expect(logs.records).toEqual([]);
    calls.length = 0;
    state.breaks = breaks;
    await lifecycle.dispose();
    return calls;
  }

  it("runs every step, in the same order, when every step throws", async () => {
    const all = await disposing(() => false);
    expect(all).toContain("runner.stopAll");
    // The tickets are written from the snapshot, so without one there is nothing to write.
    const expected = all.filter((c) => c !== "restartResume.capture");
    expect(await disposing(() => true)).toEqual(expected);
    // Nothing above this sees it: app.ts swallows what `dispose()` rejects with.
    // One message for every step, so the logger stops at its cap for any one message.
    expect(logs.records).toHaveLength(Math.min(expected.length, FLOOD_MAX));
  });

  it("still stops the sub-apps and the sessions when an early sync stop throws", async () => {
    const all = await disposing(() => false);
    expect(await disposing((c) => c === "notifier.stop")).toEqual(all);
    expect(logs.records.map((r) => r.step)).toEqual(["notifier.stop"]);
  });
});

describe("start()", () => {
  // Vitest fails the run on an unhandled rejection, which is the other half of each of these.
  it.each([
    ["metricsBackfill.run", "metrics backfill failed"],
    ["home.invalidate", "metrics backfill failed"],
    ["tokenBackfill.run", "token backfill failed"],
    ["tokenBackfill.fillDurations", "token duration backfill failed"],
  ])("logs a synchronous throw from %s, and boots all the same", async (broken, message) => {
    const { calls, state, lifecycle } = rig();
    state.breaks = (c) => c === broken;
    await lifecycle.start();
    await settled();
    expect(calls).toContain(broken);
    expect(calls).toContain("retention.start");
    expect(logs.records.map((r) => r.msg)).toEqual([message]);
  });
});
