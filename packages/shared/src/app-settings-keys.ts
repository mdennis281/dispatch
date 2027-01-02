/**
 * Who keeps each top-level key of the app settings alive through a save.
 *
 * `PUT /api/settings` is a FULL REPLACE, and the Settings page builds its body
 * from `normalize()` (client `AppSettingsView`), which names fields one by one.
 * So a settings key survives a save from that page only if one of two things
 * is true: the draft carries it, or the server copies it over from what is
 * already stored. A key in neither list is deleted by the next save of
 * anything — picking a theme used to wipe the agent-context budgets, the new
 * project config location and every app-level MCP pin exactly that way, and
 * Agent context rendered blank after every reload because the draft never held
 * it in the first place.
 *
 * These lists are the contract that stops the next field repeating it. They are
 * not read at runtime; two tests hold the code to them from either side:
 *  - server `routes/settings.test.ts` — every key of `AppSettingsSchema` is in
 *    one list or the other, and every SERVER-kept key really survives a PUT
 *    that omits it;
 *  - client `components/settings/normalizeAppSettings.test.ts` — `normalize()`
 *    returns exactly the DRAFT keys, each still defined.
 *
 * Adding a settings field therefore fails a test until somebody decides which
 * side owns it. Here rather than in either package because neither can import
 * the other.
 */

/** Keys the Settings draft (`normalize`) carries, and the client therefore sends. */
export const APP_SETTINGS_DRAFT_KEYS = [
  "theme",
  "defaultModeId",
  "globalChatModeId",
  "maxActiveSessions",
  "reviewersSkipCap",
  "uncappedProjects",
  "idleSessionMinutes",
  "webhook",
  "autoCompact",
  "showInjectedContext",
  "shellFilter",
  "sidebar",
  "terminalLocations",
  "projectConfigLocation",
  "spawnChat",
  "worktreeCleanup",
  "issueWatcher",
  "reviewAgent",
  "retention",
  "agentContext",
  "plugins",
  "mcpEnabled",
  "mcpEnabledFor",
  "attentionQueue",
  "harness",
] as const;

/**
 * Keys owned by some OTHER endpoint, which `PUT /api/settings` copies from the
 * stored settings instead of taking from the body. A key may be in both lists
 * (`plugins`, the MCP pins): the draft round-trips it for honesty about what it
 * holds, and the server wins — unconditionally, absence included — so a draft
 * loaded before a toggle can neither undo it nor resurrect a cleared value.
 */
export const APP_SETTINGS_SERVER_KEPT_KEYS = [
  "auth",
  "updateChannel",
  "setup",
  "subscriptions",
  "defaultSendMode",
  "autoAllowTools",
  "plugins",
  "pluginCatalogs",
  "mcpEnabled",
  "mcpEnabledFor",
] as const;
