/**
 * Which mode, agent and settings a chat runs under, given everywhere one can be
 * defined, and the tool policy a mode puts on its session. The setters that
 * change a chat's own pins are in `posture-setters.ts`; this is what they look
 * things up with.
 */
import {
  BUILTIN_MODE_CONFIGS,
  enforceGlobalPosture,
  isAutoAllowed,
  isGlobalProject,
  isProtectedMode,
  resolveChatPosture,
  withAutoAllowed,
  type AgentConfig,
  type ChatPosture,
  type ModeConfig,
  type PermissionMode,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import { unreadable } from "../../store/unreadable.js";
import type { LiveSession } from "./live-session.js";
import type { BrokerPluginContributions, BrokerProjectConfig } from "./options.js";
import { BUILTIN_MODE_PERMISSION } from "./session-policy.js";

const log = logger("broker");

export interface PostureLookupDeps {
  store: Pick<Store, "getMode" | "getAgent" | "settingsOrNull" | "updateSettings">;
  projectConfig: Pick<BrokerProjectConfig, "getMode" | "getAgent" | "getDefaults"> | undefined;
  /** Assigned to the broker after it is built, so asked for at each lookup. */
  plugins: () => BrokerPluginContributions | undefined;
}

export class PostureLookup {
  private readonly store: PostureLookupDeps["store"];
  private readonly projectConfig: PostureLookupDeps["projectConfig"];
  private readonly pluginsNow: PostureLookupDeps["plugins"];

  constructor(deps: PostureLookupDeps) {
    this.store = deps.store;
    this.projectConfig = deps.projectConfig;
    this.pluginsNow = deps.plugins;
  }

  private get plugins(): BrokerPluginContributions | undefined {
    return this.pluginsNow();
  }

  async resolvePermissionMode(modeId: string, projectId?: string): Promise<PermissionMode> {
    const mode = await this.resolveMode(modeId, projectId);
    if (mode) return mode.permissionMode;
    return BUILTIN_MODE_PERMISSION[modeId] ?? "default";
  }

  /**
   * Resolve a mode by id for a chat in `projectId`: that project's own
   * `.dispatch/` file first, then the definitions that apply everywhere.
   *
   * Any project's file used to win for every chat, so one repo that set its own
   * `auto` to bypass did it for the whole install. The Permissions page follows
   * the same order (`modeInEffect` in shared).
   */
  async resolveMode(modeId: string, projectId?: string): Promise<ModeConfig | null> {
    // A PROTECTED built-in wins over both authored layers, which inverts this
    // method's usual rule. It has to: `global` is writable as a project mode
    // and as a store row, so under the normal order any repo could ship a
    // `modes/global.yaml` with no denylist and silently unrestrict every
    // global chat on the install. See `PROTECTED_MODE_IDS`.
    if (isProtectedMode(modeId)) return BUILTIN_MODE_CONFIGS[modeId] ?? null;
    const stored = await this.store.getMode(modeId).catch(unreadable(`The mode "${modeId}"`, { modeId }));
    return (
      (projectId ? this.projectConfig?.getMode(modeId, projectId) : null) ??
      // The old modes dialog kept a project's mode in the store too.
      (stored?.projectId && stored.projectId !== projectId ? null : stored) ??
      // A plugin's mode sits under both authored homes: something the operator
      // installed, but still somebody else's definition, so a project or the
      // store can refine or replace it by id.
      this.plugins?.modes().find((m) => m.id === modeId) ??
      // Other built-ins come LAST, so a project, the store or a plugin can refine them.
      BUILTIN_MODE_CONFIGS[modeId] ??
      // Another project's, when nothing else has the id: a chat already on it
      // would find no mode, and go on with none of its tools blocked.
      (modeId in BUILTIN_MODE_PERMISSION ? null : this.projectConfig?.getMode(modeId) ?? stored) ??
      null
    );
  }

  /**
   * Resolve an agent by id, config-first: a `.dispatch/`-authored agent
   * (the source of truth) wins over a `.data`-defined one on id collision.
   */
  async resolveAgent(agentId: string): Promise<AgentConfig | null> {
    return this.projectConfig?.getAgent(agentId) ??
      (await this.store.getAgent(agentId).catch(unreadable(`The agent "${agentId}"`, { agentId })));
  }

  /**
   * The chat's posture as the shared resolver sees it right now: the session's
   * pins over the project manifest's `defaults` over the app's per-provider
   * defaults. The SAME function `createChat` used to decide what the row pins,
   * so a chat starts as, and runs as, one answer.
   */
  async resolvePosture(session: LiveSession): Promise<ChatPosture> {
    let settings = await this.store.settingsOrNull();
    // Fail CLOSED on a dangling global-chat default. `globalChatModeId` is a
    // free-form id: pick a custom mode in Settings, delete that mode later,
    // and `resolveMode` returns null — `stampModeGate(session, null)` then
    // leaves NO denylist, so the global chat would come up with shells and
    // PR tools merely prompted. An id nothing resolves falls back to `global`.
    const globalDefault = settings?.globalChatModeId;
    if (
      settings &&
      globalDefault &&
      isGlobalProject(session.projectId) &&
      !(globalDefault in BUILTIN_MODE_PERMISSION) &&
      !(await this.resolveMode(globalDefault).catch(log.fallback(null, "default global mode unreadable, using the built-in", { modeId: globalDefault })))
    ) {
      settings = { ...settings, globalChatModeId: undefined };
    }
    return resolveChatPosture(
      enforceGlobalPosture(session.projectId, {
        chat: {
          harness: session.harnessKind,
          subscriptionId: session.subscriptionId,
          ...session.pins,
        },
        project: this.projectConfig?.getDefaults?.(session.projectId),
        settings,
      }),
    );
  }

  /**
   * Re-read every UNPINNED posture field from the layers beneath the chat.
   *
   * Called at the top of `buildOptions`, i.e. every time a session is (re)built
   * — a fresh chat, a resume after an idle purge, a restart. That is what makes
   * "absent means inherit" LIVE: an unpinned chat picks up a changed app default
   * or an edited manifest on its next session start, where it used to carry the
   * value `createChat` had copied in on the day it was made.
   */
  async refreshInheritedPosture(session: LiveSession): Promise<void> {
    const { pins } = session;
    if (pins.modeId !== undefined && pins.effort !== undefined && pins.model !== undefined) return;
    const posture = await this.resolvePosture(session);
    if (pins.modeId === undefined) session.modeId = posture.modeId.effective;
    if (pins.effort === undefined) session.effort = posture.effort.effective;
    if (pins.model === undefined) session.modelOverride = posture.model.effective;
  }

  /**
   * Copy the resolved mode's tool policy onto the session, where the guard
   * reads it.
   *
   * One function because two callers need it at different times — the session
   * build, and a live `setMode` — and a gate that only one of them refreshed
   * is a gate enforcing the wrong mode.
   */
  stampModeGate(session: LiveSession, mode: ModeConfig | null): void {
    session.modeName = mode?.name ?? session.modeId;
    session.allowedTools = mode?.allowedTools;
    session.deniedTools = mode?.disallowedTools;
    session.modeAutoAllow = mode?.autoAllowTools;
    session.planning =
      (mode?.permissionMode ?? BUILTIN_MODE_PERMISSION[session.modeId]) === "plan";
  }

  /**
   * Would this tool run without a prompt here? Read per call, not per session:
   * an "Always allow" clicked in one chat has to quiet the NEXT card in every
   * chat, including the dozen already mid-turn — which is the whole complaint
   * that motivated it.
   */
  async autoAllows(session: LiveSession, toolName: string): Promise<boolean> {
    const settings = await this.store.settingsOrNull();
    return isAutoAllowed(toolName, {
      app: settings?.autoAllowTools,
      mode: session.modeAutoAllow,
      planning: session.planning,
    });
  }

  /** "Always allow" — append to the app list. Best-effort: the call already ran. */
  async rememberAutoAllow(toolName: string): Promise<void> {
    try {
      await this.store.updateSettings((current) => {
        const next = withAutoAllowed(current.autoAllowTools, toolName);
        return next ? { ...current, autoAllowTools: next } : null;
      });
    } catch {
      /* the allow itself stands; only the remembering failed */
    }
  }
}
