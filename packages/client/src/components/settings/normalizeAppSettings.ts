/**
 * The Settings page's draft shape — split out of AppSettingsView so the key
 * contract in `@dispatch/shared` (APP_SETTINGS_DRAFT_KEYS) can be tested
 * against it without rendering the page.
 */
import { SHELL_TRANSCRIPT_CATEGORIES } from "@dispatch/shared";
import type { AppSettings } from "../../lib/api.js";

/**
 * The server's response, filled out to the shape every section edits.
 *
 * Both the baseline and the draft go through this, which is what makes "did
 * anything change?" an honest question — without it, a section rendering its
 * effective default would read as an edit the moment you opened it.
 */
export function normalizeAppSettings(s: AppSettings): AppSettings {
  return {
    // Vestigial: the theme is per browser now (stores/theme), but the server
    // schema still requires the field and PUT is a full replace, so it rides
    // through untouched. Nothing reads it back into the page.
    theme: s.theme ?? "dark",
    defaultModeId: s.defaultModeId,
    globalChatModeId: s.globalChatModeId,
    // Deliberately NOT filled in with an effective default like the fields
    // below: unset is a meaningful answer here ("whatever this server was
    // started with"), and the only honest number to substitute lives on the
    // server — which the field asks for separately (`/api/settings/defaults`)
    // and shows as a placeholder.
    maxActiveSessions: s.maxActiveSessions,
    reviewersSkipCap: s.reviewersSkipCap,
    uncappedProjects: s.uncappedProjects,
    idleSessionMinutes: s.idleSessionMinutes,
    webhook: {
      kind: s.webhook?.kind ?? "ntfy",
      url: s.webhook?.url ?? "",
      enabled: s.webhook?.enabled ?? false,
    },
    autoCompact: {
      enabled: s.autoCompact?.enabled ?? true,
      window: s.autoCompact?.window,
      perModel: s.autoCompact?.perModel ?? {},
      instructions: s.autoCompact?.instructions ?? "",
    },
    showInjectedContext: s.showInjectedContext ?? false,
    shellFilter: s.shellFilter ?? [...SHELL_TRANSCRIPT_CATEGORIES],
    // Carried RAW: unset is the built-in layout, which must not be written out.
    sidebar: s.sidebar,
    // Carried RAW: unset means "no choice", and a field this function drops is
    // a field the next save of anything else DELETES (PUT is a full replace).
    terminalLocations: s.terminalLocations,
    spawnChat: { autoApprove: s.spawnChat?.autoApprove ?? false },
    // Both default TRUE — unset means fully enabled (see the schema). Spelling
    // the effective values out here is what keeps a save of some unrelated
    // preference from silently clearing them: PUT /api/settings is a full
    // replace, so a field missing from this draft is a field being turned off.
    worktreeCleanup: {
      enabled: s.worktreeCleanup?.enabled ?? true,
      deleteBranch: s.worktreeCleanup?.deleteBranch ?? true,
      graceMinutes: s.worktreeCleanup?.graceMinutes,
    },
    issueWatcher: { enabled: s.issueWatcher?.enabled ?? true },
    // Carried through RAW, unlike the blocks above — and that is the point.
    // `normalize` drops anything it does not name, and PUT /api/settings is a
    // full replace, so an omitted field is a field being deleted: saving a
    // theme would have wiped the round policy. Not spelled out to its effective
    // values either, because "unset" here means "inherit the shipped default",
    // and materialising that would pin every install to today's numbers the
    // first time anyone saved anything.
    reviewAgent: s.reviewAgent,
    // Carried RAW for the same reason as `reviewAgent` above: every field in it
    // means "inherit the shipped default" when unset, and materialising the
    // effective numbers here would pin this install to today's windows the first
    // time anyone saved a theme. Naming it at all is the load-bearing part — a
    // field this function omits is a field the next save DELETES.
    retention: s.retention,
    // Carried RAW, and this one is not even edited here: Settings → Plugins
    // writes through its own targeted routes. It is named so that saving a
    // theme from this draft does not delete every plugin's settings and
    // toggles — the server preserves it too, but a draft that round-trips the
    // field is honest about what it holds.
    plugins: s.plugins,
    // Carried RAW like `plugins`, and for the same reason: the MCP view writes
    // these pins through their own route (the server keeps them on this PUT
    // too), so this draft never edits them — it just must not be the thing
    // that deletes them.
    mcpEnabled: s.mcpEnabled,
    mcpEnabledFor: s.mcpEnabledFor,
    // Carried RAW, as `reviewAgent`: every field inside means "inherit the
    // shipped default" when unset. This one was simply missing, which cost
    // twice over — Agent context rendered blank after every reload (the section
    // reads the draft, and the draft never held it), and the next save of ANY
    // section deleted the house-rules cap and memory budgets.
    agentContext: s.agentContext,
    // Carried RAW: unset means `external`, and pinning that here would turn
    // "never chose" into "chose external". Missing until now, so Chat → New
    // project config always showed the default and every save reset it.
    projectConfigLocation: s.projectConfigLocation,
    // Spelled out for the reason above, and it matters doubly here: a field
    // this function drops is a field the section renders as "nothing muted"
    // whatever is stored, AND one the next save clears.
    attentionQueue: {
      kinds: s.attentionQueue?.kinds ?? {},
      reviewKinds: s.attentionQueue?.reviewKinds ?? {},
    },
    harness: {
      // As stored — absent stays absent. Filling Claude in here meant saving
      // ANY setting wrote `defaultHarness: "claude"` onto an install that might
      // not have Claude at all (#426).
      defaultHarness: s.harness?.defaultHarness,
      defaults: s.harness?.defaults ?? {},
      contextLimits: s.harness?.contextLimits ?? {},
    },
  };
}
