import { describe, expect, it } from "vitest";
import { openingRange, splitAt, usageQueries } from "./resource-usage.js";

const window = { from: 0, to: 100 };

describe("openingRange", () => {
  const MIN = 60_000;
  const now = 100 * 24 * 60 * MIN;

  it("opens on the shortest range that holds the history there is", () => {
    expect(openingRange(now - 9 * MIN, now)).toBe("live");
    expect(openingRange(now - 40 * MIN, now)).toBe("1h");
    expect(openingRange(now - 200 * MIN, now)).toBe("6h");
  });

  it("opens on a day once there is one, and when there is nothing", () => {
    expect(openingRange(now - 20 * 24 * 60 * MIN, now)).toBe("24h");
    expect(openingRange(null, now)).toBe("24h");
  });
});

describe("splitAt", () => {
  it("shows chats inside a project without forgetting what was picked", () => {
    expect(splitAt({ projectId: "p" }, "project")).toBe("chat");
    expect(splitAt({}, "project")).toBe("project");
    expect(splitAt({ projectId: "p" }, "role")).toBe("role");
  });
});

describe("usageQueries", () => {
  it("asks for kinds only when the top level is split by them", () => {
    expect(Object.keys(usageQueries({}, "project", window)).sort()).toEqual(["chat", "project"]);
    expect(Object.keys(usageQueries({}, "role", window)).sort()).toEqual(["chat", "project", "role"]);
  });

  it("scopes every read of a project to it, and totals it from its kinds", () => {
    const q = usageQueries({ projectId: "p" }, "chat", window);
    expect(Object.keys(q).sort()).toEqual(["chat", "role"]);
    expect(Object.values(q).every((x) => x.projectId === "p")).toBe(true);
  });

  it("reads one chat by id: its totals, kinds and processes", () => {
    const q = usageQueries({ projectId: "p", chatId: "c" }, "role", window);
    expect(Object.keys(q).sort()).toEqual(["chat", "process", "role"]);
    expect(Object.values(q).every((x) => x.chatIds?.[0] === "c" && !x.projectId)).toBe(true);
  });
});
