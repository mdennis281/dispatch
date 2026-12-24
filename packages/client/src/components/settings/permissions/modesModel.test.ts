import { describe, expect, it } from "vitest";
import { GLOBAL_MODE, type ModeCatalogEntry, type ModeConfig } from "@dispatch/shared";
import { applyToolChange } from "./ToolList.js";
import { afterDelete, describeAnswer, isDefaultMode, listedModes, modeEdit, modeInUse, modePatch, modeSections, modeSummary, readOnlyReason, shellGap } from "./modesModel.js";

const LISTS = { allowedTools: ["Read"], disallowedTools: ["Bash"], autoAllowTools: ["WebSearch"] };
const mode = (id: string, over: Partial<ModeConfig> = {}): ModeConfig => ({ id, name: id, permissionMode: "default", scope: "global", ...over });
const entry = (home: ModeCatalogEntry["home"], m: ModeConfig, over: Partial<ModeCatalogEntry> = {}): ModeCatalogEntry => ({ home, mode: m, shadowed: false, ...over });

describe("modePatch", () => {
  it("sends only what changed, so a save can't touch a list nobody edited", () => {
    const before = mode("m", { ...LISTS, instructions: "Hi" });
    expect(modePatch(before, before)).toEqual({});
    expect(modePatch(before, { ...before, permissionMode: "plan" })).toEqual({ permissionMode: "plan" });
    for (const key of ["allowedTools", "disallowedTools", "autoAllowTools"] as const) {
      expect(modePatch(before, { ...before, [key]: [...LISTS[key], "Edit"] })).toEqual({ [key]: [...LISTS[key], "Edit"] });
      expect(modePatch(before, { ...before, [key]: undefined })).toEqual({ [key]: null });
    }
    expect(modePatch(before, { ...before, instructions: "" })).toEqual({ instructions: null });
  });

  // [] on the restriction is "no tools at all"; sending null would be "every tool".
  it("keeps an emptied restriction empty instead of lifting it", () => {
    const before = mode("m", LISTS);
    expect(modePatch(before, { ...before, allowedTools: [] })).toEqual({ allowedTools: [] });
    expect(modePatch(mode("m"), { ...mode("m"), allowedTools: [] })).toEqual({ allowedTools: [] });
    expect(modePatch(before, { ...before, disallowedTools: [] })).toEqual({ disallowedTools: null });
  });

  it("says what each changed field held, and nothing about the rest", () => {
    const before = mode("m", { disallowedTools: ["Bash"], autoAllowTools: ["Read"] });
    expect(modeEdit(before, { disallowedTools: ["Bash", "Write"], instructions: "Hi" })).toEqual({
      disallowedTools: ["Bash", "Write"], instructions: "Hi", was: { disallowedTools: ["Bash"], instructions: null },
    });
  });
});

// The broker falls through to the next definition of the id, which can allow far more.
it("says where a deleted mode's chats go, by the order they are looked up in", () => {
  const project = entry("project", mode("auto", { projectId: "p1", disallowedTools: ["Bash"] }), { projectName: "Shop" });
  const other = entry("project", mode("auto", { projectId: "p2", disallowedTools: ["Edit"] }), { projectName: "Till", shadowed: true });
  const machine = entry("machine", mode("auto", { permissionMode: "bypassPermissions" }), { shadowed: true });
  const builtin = entry("builtin", mode("auto", { permissionMode: "acceptEdits" }), { shadowed: true });
  expect(afterDelete([project, other, machine, builtin], project)).toBe("Chats on it go to Till's mode of the same name: Ask first · 1 tool blocked.");
  expect(afterDelete([project, machine, builtin], project)).toBe("Chats on it go to this machine's mode of the same name: Run everything · nothing blocked.");
  expect(afterDelete([{ ...machine, shadowed: false }, builtin], { ...machine, shadowed: false })).toContain("the built-in mode of the same name: Edit without asking");
  expect(afterDelete([project], project)).toBe("Chats on it go to “Ask first” with nothing blocked.");
  expect(afterDelete([project, machine], machine)).toContain("nothing changes");
});

const ALL = [
  entry("project", mode("review"), { projectName: "Shop" }),
  entry("machine", mode("review"), { shadowed: true }),
  entry("machine", mode("auto", { permissionMode: "bypassPermissions" })),
  entry("plugin", mode("p", { pluginId: "acme" })),
  ...["auto", "bypass", "yolo", "global"].map((id) => entry("builtin", id === "global" ? GLOBAL_MODE : mode(id), { shadowed: id === "auto" })),
];

it("lists what a person can be offered, by where it lives, and keeps a copy of theirs that nothing uses", () => {
  expect(modeSections(ALL).map((s) => [s.title, s.entries.map((e) => e.mode.id)])).toEqual([
    ["On this machine", ["review", "auto"]],
    ["From Shop's config", ["review"]],
    ["From plugins", ["p"]],
    ["Built in", ["bypass", "global"]],
  ]);
  expect(modeInUse(ALL, "review")?.home).toBe("project");
  // `yolo` isn't offered, but a chat can be on it and the check has to answer.
  expect(modeInUse(ALL, "yolo")?.home).toBe("builtin");
  expect(listedModes(ALL).filter((e) => isDefaultMode(e, undefined)).map((e) => e.home)).toEqual(["machine"]);
});

it("says why a mode can't be edited", () => {
  const why = (home: ModeCatalogEntry["home"], id = "x") => readOnlyReason(entry(home, mode(id, { pluginId: "acme" })));
  expect([why("machine"), why("project")]).toEqual([null, null]);
  expect(why("plugin")).toContain("acme plugin");
  expect(why("builtin", "bypass")).toContain("built into Dispatch");
  expect(why("builtin", "global")).toContain("locked");
});

it("sums a mode up without hiding a restriction", () => {
  expect(modeSummary(mode("m"))).toBe("Ask first");
  expect(modeSummary(mode("m", LISTS))).toBe("Ask first · 1 tool blocked · only 1 tool allowed · 1 more never ask");
  expect(modeSummary(mode("m", { allowedTools: [] }))).toBe("Ask first · no tools allowed");
});

it("warns when edits are blocked but a shell isn't", () => {
  expect(shellGap(mode("m"))).toEqual([]);
  expect(shellGap(mode("m", { disallowedTools: ["Edit", "Bash"] }))).toEqual(["PowerShell", "mcp__dispatch-workspace__terminal"]);
  expect(shellGap(mode("m", { disallowedTools: ["Edit"], allowedTools: ["Read"] }))).toEqual([]);
});

it("applies a change to whatever the list is now", () => {
  expect(applyToolChange(["Read", "allowed-meanwhile"], { remove: "Read" })).toEqual(["allowed-meanwhile"]);
  expect(applyToolChange(["Read"], { add: ["Read", "Grep"] })).toEqual(["Read", "Grep"]);
});

it("names the list and the entry behind a quiet tool", () => {
  expect(describeAnswer({ outcome: "listed", by: "app", entry: "mcp__x" }, "Edit", "Every tool under x").why).toBe(
    "It's on the never-ask list for every chat, through “Every tool under x”.",
  );
  expect(describeAnswer({ outcome: "level", level: "dontAsk", answer: "refuses" }, "Night").headline).toBe("Refused, without asking you");
});
