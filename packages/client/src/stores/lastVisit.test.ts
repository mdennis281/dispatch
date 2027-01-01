import { beforeEach, describe, expect, it } from "vitest";
import { arrive, AWAY_MS, leave, useLastVisit } from "./lastVisit.js";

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
});
