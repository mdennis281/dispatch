/**
 * The client half of the settings key contract (shared `app-settings-keys.ts`;
 * the server half is server `routes/settings.test.ts`).
 *
 * `PUT /api/settings` is a full replace built from this function's output, so a
 * key it drops is a key the next save deletes, and a section reading the draft
 * renders it as unset. That is how Agent context showed blank after every
 * reload and lost its budgets on any save.
 */
import { describe, expect, it } from "vitest";
import { APP_SETTINGS_DRAFT_KEYS } from "@dispatch/shared";
import type { AppSettings } from "../../lib/api.js";
import { normalizeAppSettings } from "./normalizeAppSettings.js";

/**
 * A value for every draft key. Typed against the list, so a key added there
 * without a sample here is a compile error rather than one the test skips.
 */
const FULL = {
  theme: "light",
  defaultModeId: "mode-a",
  globalChatModeId: "mode-g",
  maxActiveSessions: 4,
  reviewersSkipCap: true,
  uncappedProjects: ["p1"],
  idleSessionMinutes: 12,
  webhook: { kind: "pushover", url: "https://example.test/hook", enabled: true },
  autoCompact: { enabled: false, window: 1000, perModel: { m: 5 }, instructions: "keep it" },
  showInjectedContext: true,
  shellFilter: ["git"],
  sidebar: { groups: [], hidden: ["metrics"] },
  terminalLocations: ["local"],
  projectConfigLocation: "repo",
  spawnChat: { autoApprove: true },
  worktreeCleanup: { enabled: false, deleteBranch: false, graceMinutes: 3 },
  issueWatcher: { enabled: false },
  reviewAgent: { maxRounds: 2 },
  retention: { chatDeleteDays: 9 },
  agentContext: { houseRulesLimit: 4321, memory: { surfaceLimit: 7 } },
  plugins: { p: { enabled: false } },
  mcpEnabled: { playwright: false },
  mcpEnabledFor: { goose: { playwright: false } },
  attentionQueue: { kinds: {}, reviewKinds: {} },
  harness: { defaultHarness: "claude", defaults: {}, contextLimits: {} },
} satisfies Record<(typeof APP_SETTINGS_DRAFT_KEYS)[number], unknown>;

describe("normalizeAppSettings — key contract", () => {
  it("returns exactly the draft keys, each still populated", () => {
    const out = normalizeAppSettings(FULL as unknown as AppSettings);
    // Exact, both ways: a key normalize names but the list doesn't would mean
    // the server-side ownership check is reasoning from a stale list.
    expect(Object.keys(out).sort()).toEqual([...APP_SETTINGS_DRAFT_KEYS].sort());
    for (const key of APP_SETTINGS_DRAFT_KEYS) expect(out[key], key).toBeDefined();
  });

  it("carries the inherit-when-unset blocks raw rather than materialising defaults", () => {
    const out = normalizeAppSettings(FULL as unknown as AppSettings);
    expect(out.agentContext).toEqual(FULL.agentContext);
    expect(out.projectConfigLocation).toBe("repo");
    expect(out.mcpEnabled).toEqual(FULL.mcpEnabled);
    expect(out.mcpEnabledFor).toEqual(FULL.mcpEnabledFor);

    // Unset stays unset: pinning `external` or today's budgets here would turn
    // "never chose" into a choice the first time anyone saved a theme.
    const bare = normalizeAppSettings({ theme: "dark" });
    expect(bare.agentContext).toBeUndefined();
    expect(bare.sidebar).toBeUndefined();
    expect(bare.projectConfigLocation).toBeUndefined();
  });
});
