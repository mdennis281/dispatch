/**
 * `PUT /api/settings` is a full replace, so every settings key needs an owner
 * that keeps it alive through a save: the client's draft carries it, or this
 * route copies it from what is stored. A key with neither is deleted by the
 * next save of anything — how a theme change used to wipe the agent-context
 * budgets, the project-config location and every app-level MCP pin.
 *
 * The client half of the contract (that `normalize()` really carries the draft
 * keys) is `normalizeAppSettings.test.ts` in the client package.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { APP_SETTINGS_DRAFT_KEYS, APP_SETTINGS_SERVER_KEPT_KEYS } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { EventBus } from "../bus.js";
import { AppSettingsSchema, Store, type AppSettings } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string | undefined;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  if (dir) await removeTemp(dir);
  dir = undefined;
});

async function boot(): Promise<Store> {
  dir = await mkdtemp(join(tmpdir(), "cm-settings-"));
  const store = new Store(dir);
  await store.init();
  app = await buildApp({ config: { ...loadConfig(), dataDir: dir }, store, bus: new EventBus() });
  return store;
}

/**
 * A real value for every server-kept key. Typed against the list, so adding a
 * key there without a sample here is a compile error rather than a key this
 * test silently never exercises.
 */
const KEPT_SAMPLES = {
  auth: { enabled: false, firstRunDismissed: true },
  updateChannel: "unstable",
  setup: { completed: true },
  subscriptions: [{ id: "claude2", name: "Second", provider: "claude" }],
  defaultSendMode: "queue",
  autoAllowTools: ["Read"],
  plugins: { "some-plugin": { enabled: false } },
  pluginCatalogs: { disabled: ["dispatch"] },
  mcpEnabled: { playwright: false },
  mcpEnabledFor: { goose: { playwright: false } },
} satisfies Record<(typeof APP_SETTINGS_SERVER_KEPT_KEYS)[number], unknown>;

describe("settings key ownership", () => {
  it("every AppSettingsSchema key is carried by the draft or kept by the server", () => {
    // The failure this guards against is a NEW field: add it to the schema and
    // forget both owners, and it renders blank after a reload and is deleted by
    // the next save. Decide which side owns it and add it to the matching list
    // in shared `app-settings-keys.ts`.
    const owned = new Set<string>([...APP_SETTINGS_DRAFT_KEYS, ...APP_SETTINGS_SERVER_KEPT_KEYS]);
    const orphans = Object.keys(AppSettingsSchema.shape).filter((k) => !owned.has(k));
    expect(orphans).toEqual([]);
    // And the other direction, so a renamed or removed field doesn't leave the
    // lists asserting ownership of something that no longer exists.
    const stale = [...owned].filter((k) => !(k in AppSettingsSchema.shape));
    expect(stale).toEqual([]);
  });

  it("a Settings PUT that omits a server-kept key does not delete it", async () => {
    const store = await boot();
    await store.saveSettings({ theme: "dark", ...KEPT_SAMPLES } as AppSettings);
    // Read back rather than compared to the samples: the schema fills defaults
    // in, and boot may have touched a key — what matters is that the PUT
    // doesn't change what was stored.
    const before = await store.getSettings();

    const res = await app!.inject({ method: "PUT", url: "/api/settings", payload: { theme: "light" } });
    expect(res.statusCode).toBe(200);

    const after = await store.getSettings();
    expect(after.theme).toBe("light");
    for (const key of APP_SETTINGS_SERVER_KEPT_KEYS) {
      expect(before[key], key).toBeDefined();
      expect(after[key], key).toEqual(before[key]);
    }
  });

  it("a stale draft cannot resurrect a server-kept key its owner has since cleared", async () => {
    // The draft round-trips `plugins` and the MCP pins and is hydrated once, so
    // it can still hold a pin the MCP route has deleted since (the route clears
    // the last pin to `undefined`). A preserve guarded on the stored value
    // existing skipped exactly that case and let the stale body write the pin
    // back — the server's answer has to win even when it is "nothing".
    const store = await boot();
    await store.saveSettings({ theme: "dark" });

    const res = await app!.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "light", ...KEPT_SAMPLES, auth: undefined },
    });
    expect(res.statusCode).toBe(200);

    const after = await store.getSettings();
    for (const key of APP_SETTINGS_SERVER_KEPT_KEYS) {
      if (key === "auth") continue; // schema-defaulted by boot; covered above
      expect(after[key], key).toBeUndefined();
    }
  });

  it("keeps the MCP pins and stores agentContext/projectConfigLocation from a draft-shaped PUT", async () => {
    const store = await boot();
    await store.saveSettings({
      theme: "dark",
      mcpEnabled: { playwright: false },
      mcpEnabledFor: { goose: { "chrome-devtools": false } },
    });

    // What the Settings page sends: its draft, with the MCP pins as they were
    // when the page loaded — here, from before both were written. The server's
    // copy must win, and the two draft-owned fields must land as sent.
    const res = await app!.inject({
      method: "PUT",
      url: "/api/settings",
      payload: {
        theme: "dark",
        agentContext: { houseRulesLimit: 4321, memory: { surfaceLimit: 7, charBudget: 9000 } },
        projectConfigLocation: "repo",
      },
    });
    expect(res.statusCode).toBe(200);

    const after = await store.getSettings();
    expect(after.mcpEnabled).toEqual({ playwright: false });
    expect(after.mcpEnabledFor).toEqual({ goose: { "chrome-devtools": false } });
    expect(after.agentContext).toEqual({ houseRulesLimit: 4321, memory: { surfaceLimit: 7, charBudget: 9000 } });
    expect(after.projectConfigLocation).toBe("repo");

    // And a later save that carries them through (as the draft now does) keeps
    // them, rather than this only holding for the one PUT that set them.
    const again = await app!.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { ...after, theme: "light" },
    });
    expect(again.json()).toMatchObject({
      theme: "light",
      agentContext: { houseRulesLimit: 4321 },
      projectConfigLocation: "repo",
      mcpEnabled: { playwright: false },
    });
  });
});
