/**
 * The whole-block project overrides (`agentContext:`, `retention:`) as page
 * drafts: what counts as unsaved, and what goes into the write.
 *
 * Both panes go back to inheriting by setting a key to `undefined`, so a pin
 * and its reset leave `{ memory: {} }` behind on a project that authored
 * nothing. Read as a change, that is a Save bar and a rail dot over an edit
 * that changed nothing — and written, an empty `memory:` in project.yaml.
 */
import { describe, expect, it } from "vitest";
import { overridesDirty, pruneOverrides, useProjectSettingsDraft } from "./settingsDraft.js";

describe("pruneOverrides", () => {
  it("drops undefined keys and objects they leave empty", () => {
    expect(pruneOverrides({ houseRulesLimit: undefined, memory: { surfaceLimit: undefined } })).toEqual({});
    expect(pruneOverrides({ memory: { surfaceLimit: 4, fullLimit: undefined } })).toEqual({
      memory: { surfaceLimit: 4 },
    });
  });

  it("keeps a real 0 — it means something on every retention field", () => {
    expect(pruneOverrides({ maxChatsPerProject: 0, artifactCacheMb: undefined })).toEqual({
      maxChatsPerProject: 0,
    });
  });

  it("reads null as the empty block", () => {
    expect(pruneOverrides(null)).toEqual({});
  });
});

describe("overridesDirty", () => {
  it("is clean until something is edited", () => {
    expect(overridesDirty(null, { houseRulesLimit: 3000 })).toBe(false);
  });

  it("a pin and its reset is not a change, whether the file had a block or not", () => {
    expect(overridesDirty({ memory: { surfaceLimit: undefined } }, null)).toBe(false);
    expect(
      overridesDirty({ houseRulesLimit: 3000, memory: { charBudget: undefined } }, { houseRulesLimit: 3000 }),
    ).toBe(false);
  });

  it("a moved value is", () => {
    expect(overridesDirty({ houseRulesLimit: 4000 }, { houseRulesLimit: 3000 })).toBe(true);
    // Back to inheriting is a change too: the file still pins it.
    expect(overridesDirty({ houseRulesLimit: undefined }, { houseRulesLimit: 3000 })).toBe(true);
  });
});

describe("the project draft store", () => {
  it("drops the override drafts on discard and on a project switch", () => {
    const s = useProjectSettingsDraft.getState();
    s.bind("p1");
    s.setAgentContext({ houseRulesLimit: 5 });
    s.setRetention({ maxChatsPerProject: 9 });
    useProjectSettingsDraft.getState().discard();
    expect(useProjectSettingsDraft.getState()).toMatchObject({ agentContext: null, retention: null });

    s.setAgentContext({ houseRulesLimit: 5 });
    useProjectSettingsDraft.getState().bind("p2");
    expect(useProjectSettingsDraft.getState().agentContext).toBeNull();
  });
});
