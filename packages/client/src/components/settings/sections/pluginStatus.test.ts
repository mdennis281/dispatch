import { describe, expect, it } from "vitest";
import type { PluginInfo, PluginUsage } from "@dispatch/shared";
import { afterInstall, applied } from "./pluginStatus.js";

const row = (over: Partial<PluginInfo> = {}) => ({ id: "a", name: "A", status: "active", enabled: true, ...over }) as PluginInfo;

describe("what is said after an install", () => {
  it("is nothing more when it runs and adds nothing to the page", () => {
    expect(afterInstall([row()])).toBe("");
    expect(afterInstall([row({ enabled: false, status: "disabled", clientUrl: "/x.js" })])).toBe("");
    expect(afterInstall([undefined])).toBe("");
  });

  it("is to reload the page for its browser half", () => {
    expect(afterInstall([row({ clientUrl: "/x.js" })])).toBe("Reload this page to see what it adds to it.");
    expect(afterInstall([row(), row({ clientUrl: "/x.js" })])).toMatch(/what they add/);
  });

  it("is how to get the new version of one that runs", () => {
    expect(afterInstall([row({ needsRestart: true, updateReady: {} })])).toMatch(/until you press Apply now/);
    expect(afterInstall([row({ updateError: "boom" })])).toMatch(/A did not start: boom\. The one before it/);
    expect(afterInstall([row({ needsRestart: true })])).toBe("Switch it off and on to load the new version.");
  });

  it("is that it did not start, before anything else", () => {
    expect(afterInstall([row({ clientUrl: "/x.js" }), row({ name: "B", status: "error", error: "no" })])).toBe("B did not start: no");
    expect(afterInstall([row({ status: "blocked" })])).toBe("A did not start.");
  });
});

describe("what is said after Apply now", () => {
  const using = { chats: [{ id: "c1", title: "Fix the build" }] } as unknown as PluginUsage;
  const result = { plugin: row({ version: "2.0.0" }), others: [] as Array<{ name: string; error: string }>, halted: [] as string[], notResumed: [] as string[] };

  it("is the version that runs, and how many chats went on", () => {
    expect(applied(result, using)).toEqual({ level: "info", text: "A is running v2.0.0." });
    expect(applied({ ...result, halted: ["c1", "c2"] }, using).text).toBe("A is running v2.0.0. 2 chats continued.");
  });

  it("names the chats that did not go on", () => {
    expect(applied({ ...result, halted: ["c1"], notResumed: ["c1"] }, using)).toEqual({
      level: "warn", text: "A is running v2.0.0. Not continued, so send them a message: Fix the build.",
    });
  });

  it("names a plugin on top of it that did not come back", () => {
    expect(applied({ ...result, others: [{ name: "B", error: "no" }] }, using)).toEqual({
      level: "warn", text: "A is running v2.0.0. B did not start: no.",
    });
  });

  it("is why it did not start", () => {
    expect(applied({ ...result, error: "boom" }, using)).toEqual({ level: "warn", text: "The update of A did not start: boom." });
  });
});
