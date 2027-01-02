import { describe, expect, it } from "vitest";
import { usageQueries } from "./resource-usage.js";

const window = { from: 0, to: 100 };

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

  it("reads one chat by id, and its processes", () => {
    const q = usageQueries({ projectId: "p", chatId: "c" }, "role", window);
    expect(Object.keys(q).sort()).toEqual(["process", "role"]);
    expect(Object.values(q).every((x) => x.chatIds?.[0] === "c" && !x.projectId)).toBe(true);
  });
});
