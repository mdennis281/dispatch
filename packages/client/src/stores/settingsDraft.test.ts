import { describe, expect, it } from "vitest";
import { chatDefaultsPatch, dirtyAppSections } from "./settingsDraft.js";
import type { AppSettings } from "../lib/api.js";

describe("chatDefaultsPatch — terminalLocations", () => {
  it("pins a list, pins [] (no choice here), and sends null to go back to inheriting", () => {
    expect(chatDefaultsPatch({}, { terminalLocations: ["local", "box"] })).toEqual({
      defaults: { terminalLocations: ["local", "box"] },
    });
    expect(chatDefaultsPatch({ terminalLocations: ["local", "box"] }, { terminalLocations: [] })).toEqual({
      defaults: { terminalLocations: [] },
    });
    // `undefined` would drop out of the JSON and the merging writer would keep
    // the old pin — the inherit choice would silently undo itself.
    expect(chatDefaultsPatch({ terminalLocations: ["box"] }, {})).toEqual({
      defaults: { terminalLocations: null },
    });
  });

  it("a rebuilt copy of the same list is not a change", () => {
    expect(chatDefaultsPatch({ terminalLocations: ["local", "box"] }, { terminalLocations: ["local", "box"] })).toEqual({});
  });
});

describe("dirtyAppSections — terminalLocations", () => {
  it("routes the app list to the Chat section's dot", () => {
    const saved = { theme: "dark" } as AppSettings;
    const draft = { theme: "dark", terminalLocations: ["local", "box"] } as AppSettings;
    expect([...dirtyAppSections({ saved, draft })]).toEqual(["chat"]);
  });
});

describe("dirtyAppSections — fields that had no dot", () => {
  // Each of these was editable, unsaved and dotless: the save bar knew, the
  // rail pointed nowhere.
  const base = { theme: "dark" } as AppSettings;
  const dotFor = (draft: Partial<AppSettings>) => [
    ...dirtyAppSections({ saved: base, draft: { ...base, ...draft } as AppSettings }),
  ];

  it("routes each to the section that edits it", () => {
    expect(dotFor({ agentContext: { houseRulesLimit: 100 } })).toEqual(["agent-context"]);
    expect(dotFor({ idleSessionMinutes: 5 })).toEqual(["context"]);
    expect(dotFor({ worktreeCleanup: { enabled: false } })).toEqual(["review"]);
    expect(dotFor({ projectConfigLocation: "repo" })).toEqual(["review"]);
    expect(dotFor({ issueWatcher: { enabled: false } })).toEqual(["review"]);
  });

  // The reviewer model is stored INSIDE each provider's chat defaults but edited
  // under Review & shipping, so the one key has to be routed away from Chat.
  it("splits a provider's defaults between Chat and Review", () => {
    expect(
      dotFor({ harness: { defaults: { claude: { reviewer: { model: "opus" } } } } }),
    ).toEqual(["review"]);
    expect(dotFor({ harness: { defaults: { claude: { model: "opus" } } } })).toEqual(["chat"]);
  });
});
