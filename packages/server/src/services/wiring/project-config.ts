/**
 * What a chat is told and allowed: the project's authored config, the secrets
 * expanded into it, memory, app-wide guidance, house rules and the `/` menu,
 * and the read-only view over all of them that the inspect tools serve.
 */
import { resolveAgentContext, type ResolvedAgentContext } from "@dispatch/shared";
// Value import (not `import type`): the InspectService needs to CONSTRUCT a
// second Store over the installed instance's roots for `instance: "stable"`.
import { Store } from "../../store/index.js";
import { AuthoredConfigService } from "../authored-config.js";
import { ClaudeMemoryService } from "../claude-memory.js";
import type { ServiceOverrides, Services } from "../container.js";
import { HouseRulesService, houseRulesDirFor } from "../house-rules.js";
import { InspectService, installedRoots } from "../inspect.js";
import { MemoryCommitter } from "../memory-committer.js";
import { MemoryHistoryService } from "../memory-history.js";
import { MemoryService } from "../memory.js";
import { ProjectConfigArchive } from "../project-config-archive.js";
import { ProjectConfigService } from "../project-config.js";
import { SecretsService } from "../secrets.js";
import { SlashCommandService } from "../slash-commands.js";

type Built =
  | "secrets" | "projectConfig" | "memory" | "authored" | "houseRules" | "claudeMemory" | "slashCommands"
  | "memoryCommitter" | "memoryHistory" | "projectConfigArchive" | "inspect";

export type ProjectConfigWiringDeps = Pick<Services, "config" | "store" | "bus"> & {
  overrides: Pick<ServiceOverrides, Built>;
  /** Built later; only called when a memory commit lands. */
  trunkSync: () => Services["trunkSync"];
};

export type ProjectConfigWiring = Pick<Services, Built> & {
  agentContextFor: (projectId?: string) => Promise<ResolvedAgentContext>;
};

export function wireProjectConfig(
  { config, store, bus, overrides, trunkSync }: ProjectConfigWiringDeps,
): ProjectConfigWiring {
  // Secrets live in the CONFIG root beside reviewer.json, so both instances
  // resolve the same `${secret:NAME}`. Constructed before project config, which
  // expands them into MCP server definitions at load.
  const secrets =
    overrides.secrets ?? new SecretsService({ configDir: config.configDir ?? config.dataDir });
  // Self-contained project config: discovers + validates the authored config for
  // a managed project — the repo's committed `.dispatch/` or the install-owned
  // dir, resolved per project by `config-location.ts` — syncs it into the
  // project store (authored overrides `.data`), and watches it for live reload.
  // A project with no config dir anywhere falls back to the `.data` store
  // untouched (back-compat). Constructed before `memory` so it can point a
  // config-dir project's memory at that config's `memory/`.
  const projectConfig =
    overrides.projectConfig ?? new ProjectConfigService({ store, bus, secrets });
  // Per-project durable agent memory: injected at session start + exposed to the
  // agent as `mcp__dispatch-memory__remember|recall|forget`, and curated in the UI. Reads
  // from the project config dir's `memory/` when it has one (source of truth),
  // else the `.data` store (back-compat) — which for the default EXTERNAL
  // placement is the same directory either way.
  const memory =
    overrides.memory ?? new MemoryService({ store, bus, projectConfig });
  // App-level authored guidance: Dispatch's own shipped instructions + skills,
  // and the operator's machine-wide ones under `<config>/global/`. Also the
  // write surface behind `mcp__dispatch-config__config_write`. Both scopes are
  // read on every session launch, so it is constructed once and shared.
  const authored =
    overrides.authored ?? new AuthoredConfigService({ globalRoot: store.globalConfigDir() });
  // Project house rules sit in the same dir as the project's config — its
  // `.dispatch/` when it has one, else the external config dir — so they travel
  // with the instructions they sit above. See `houseRulesDirFor` for why this
  // doesn't go through the parsed config.
  /**
   * What rides on every turn, resolved project-over-app. One closure, shared by
   * the house-rules service and the broker's memory surfacing, so the two can't
   * disagree about which project raised what.
   *
   * Reads the settings PER CALL rather than closing over a snapshot: these are
   * edited while chats are running, and a cap captured at boot would keep
   * refusing writes the human had already allowed.
   */
  const agentContextFor = async (projectId?: string) => {
    const settings = await store.settingsOrNull();
    return resolveAgentContext(
      settings?.agentContext,
      projectId ? projectConfig.getAgentContext(projectId) : null,
    );
  };
  const houseRules =
    overrides.houseRules ??
    new HouseRulesService({
      globalRoot: store.globalConfigDir(),
      projectDir: async (projectId) =>
        houseRulesDirFor(
          await store.projectOrNull(projectId),
          store.projectConfigDir(projectId),
        ),
      agentContext: agentContextFor,
    });
  const claudeMemory = overrides.claudeMemory ?? new ClaudeMemoryService();
  // The `/` command menu. Holds the process-wide snapshot of the runtime's
  // built-in commands, so it must be a singleton — see `slash-commands.ts`.
  const slashCommands =
    overrides.slashCommands ??
    new SlashCommandService({
      authored,
      projectSkillsDir: (projectId) => projectConfig.getConfig(projectId)?.skillsDir,
    });
  // `trunkSync` is constructed later (it needs the broker's chat wiring),
  // but the memory committer needs to reach it. A tiny forwarder keeps the
  // construction order readable instead of shuffling half the container around.
  const lazyTrunkSync = {
    syncForProject: (projectId: string, trigger: "merge") =>
      trunkSync().syncForProject(projectId, trigger),
  };
  // Memory always writes to the PRIMARY checkout (it's project-scoped, not
  // branch-scoped), so without this every `remember` would sit there as a
  // permanently-uncommitted change no worktree can see and no PR can carry.
  // Debounces a burst of writes into one pathspec-limited `chore(memory)` commit
  // — but only for projects whose workflow profile asks for it.
  const memoryCommitter =
    overrides.memoryCommitter ??
    new MemoryCommitter({ store, bus, projectConfig, trunkSync: lazyTrunkSync });
  // Reads those commits back: when a fact was written, how often it's been
  // rewritten, and which facts were deliberately RETIRED — the context a
  // consolidation pass needs before it decides what to delete.
  const memoryHistory =
    overrides.memoryHistory ?? new MemoryHistoryService({ store, projectConfig });
  // Export/import a project's `.dispatch/` as a portable `.dispatch` zip, and
  // scaffold a fresh one from the `.data` record. Reads the config dir, (re)watches
  // + reloads through `projectConfig` so an import/scaffold takes effect live.
  const projectConfigArchive =
    overrides.projectConfigArchive ??
    new ProjectConfigArchive({ store, projectConfig });
  // Read-only sweep across every chat + project, exposed to sessions as
  // `chat_find`/`chat_read`/`project_info`. Given `makeStore` so a DEV server can
  // open the INSTALLED instance's store and answer questions about production
  // chats — the one thing this whole surface exists to make cheap.
  const inspect =
    overrides.inspect ??
    new InspectService({
      store,
      projectConfig,
      memory,
      stableRoots: () => installedRoots(),
      makeStore: (dataDir, configDir) => new Store(dataDir, configDir),
    });
  return {
    secrets, projectConfig, memory, authored, agentContextFor, houseRules, claudeMemory, slashCommands,
    memoryCommitter, memoryHistory, projectConfigArchive, inspect,
  };
}
