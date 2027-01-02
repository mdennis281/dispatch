import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arrive, AWAY_MS, leave, useLastVisit } from "./lastVisit.js";
import { useProjects } from "./projects.js";

const NOW = 1_800_000_000_000;
const since = (id: string) => useLastVisit.getState().since[id];

beforeEach(() => useLastVisit.setState({ since: {} }));

describe("the last visit", () => {
  it("is unknown the first time", () => {
    arrive("new", NOW);
    expect(since("new")).toBeUndefined();
  });

  it("is when you left, once you were away for a while", () => {
    leave("a", NOW);
    arrive("a", NOW + AWAY_MS);
    expect(since("a")).toBe(NOW);
  });

  it("is not moved by a glance at another project", () => {
    leave("b", NOW);
    arrive("b", NOW + AWAY_MS);
    leave("b", NOW + AWAY_MS + 1000);
    arrive("b", NOW + AWAY_MS + 5000);
    expect(since("b")).toBe(NOW);
  });

  it("is not made by passing through a project on the way to another", () => {
    leave("c", NOW);
    arrive("c", NOW + AWAY_MS);
    leave("c", NOW + AWAY_MS + 5);
    arrive("c", NOW + 2 * AWAY_MS);
    expect(since("c")).toBe(NOW);
  });
});

describe("with another window open", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps and uses what that one wrote", () => {
    leave("x", NOW);
    // The other window was in x since.
    stored.set("dispatch:project-seen", JSON.stringify({ x: { left: NOW + AWAY_MS } }));
    leave("y", NOW + AWAY_MS + 1);
    expect(JSON.parse(stored.get("dispatch:project-seen")!)).toMatchObject({ x: { left: NOW + AWAY_MS }, y: { left: NOW + AWAY_MS + 1 } });
    arrive("x", NOW + 3 * AWAY_MS);
    expect(since("x")).toBe(NOW + AWAY_MS);
  });

  it("outlives a reload, which is a short absence too", async () => {
    leave("z", NOW);
    arrive("z", NOW + AWAY_MS);
    leave("z", NOW + AWAY_MS + 5000);
    vi.resetModules();
    const reloaded = await import("./lastVisit.js");
    reloaded.arrive("z", NOW + AWAY_MS + 6000);
    expect(reloaded.useLastVisit.getState().since.z).toBe(NOW);
  });
});

describe("a window nobody is looking at", () => {
  it("does not count a reconnect that passes through another project", async () => {
    const page = { visibilityState: "visible", addEventListener: () => {} };
    vi.stubGlobal("document", page);
    vi.useFakeTimers({ now: NOW });
    try {
      useProjects.setState({ activeProjectId: "h" });
      leave("h", NOW + 5000);
      page.visibilityState = "hidden";
      vi.setSystemTime(NOW + AWAY_MS);
      useProjects.setState({ activeProjectId: "i" });
      useProjects.setState({ activeProjectId: "h" });
      arrive("h", NOW + 2 * AWAY_MS);
      expect(since("h")).toBe(NOW + 5000);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
