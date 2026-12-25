/** Which modes a chat's picker offers. What a chat then gets is checked against the broker, in the server's permission-check.test.ts. */
import { expect, it } from "vitest";
import type { ModeConfig } from "./domain.js";
import { modesForProject } from "./mode-catalog.js";

const mode = (id: string, name: string, projectId?: string): ModeConfig =>
  ({ id, name, permissionMode: "default", scope: projectId ? "project" : "global", projectId });

const ALL = [
  mode("auto", "Shop's auto", "shop"), mode("review", "Till's review", "till"), mode("review", "Shop's review", "shop"),
  // The copy the old modes dialog left in the store beside the project's file.
  mode("review", "Stripped copy", "shop"),
  mode("auto", "Auto"), mode("plan", "Plan"),
];
const names = (projectId?: string | null, keep?: string) => modesForProject(ALL, projectId, keep).map((m) => m.name);

it("offers a project its own modes first, each id once, and nobody else's", () => {
  expect(names("shop")).toEqual(["Shop's auto", "Shop's review", "Plan"]);
  expect(names("till")).toEqual(["Till's review", "Auto", "Plan"]);
  expect(names(null)).toEqual(["Auto", "Plan"]);
});

it("keeps a mode already in use, even another project's", () => {
  expect(names("other", "review")).toEqual(["Auto", "Plan", "Till's review"]);
  expect(names("shop", "review")).toEqual(names("shop"));
  expect(names("other", "gone")).toEqual(names("other"));
  // A chat here on `bypass` runs the built-in, whatever Shop calls by that name.
  const withBypass = [mode("bypass", "Shop's bypass", "shop"), ...ALL];
  expect(modesForProject(withBypass, "other", "bypass").map((m) => m.name)).toEqual(names("other"));
});
