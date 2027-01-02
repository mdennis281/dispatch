import { describe, expect, it } from "vitest";
import type { PluginInfo } from "@dispatch/shared";
import { afterInstall } from "./pluginStatus.js";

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
    expect(afterInstall([row({ needsRestart: true })])).toBe("Switch it off and on to load the new version.");
  });

  it("is that it did not start, before anything else", () => {
    expect(afterInstall([row({ clientUrl: "/x.js" }), row({ name: "B", status: "error", error: "no" })])).toBe("B did not start: no");
    expect(afterInstall([row({ status: "blocked" })])).toBe("A did not start.");
  });
});
