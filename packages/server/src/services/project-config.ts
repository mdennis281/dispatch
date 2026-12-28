/**
 * ProjectConfigService — loads, syncs, and watches a managed repo's
 * self-contained `.dispatch/` config.
 *
 * A managed repo may carry a committable `.dispatch/` directory at its
 * root that is the SOURCE OF TRUTH for its authored Dispatch config. This
 * service:
 *   - DISCOVERS `.dispatch/project.yaml` under a project's `repoPath`,
 *   - PARSES + VALIDATES the manifest (yaml@2 + zod) and LOADS the `agents/`,
 *     `modes/`, `instructions/` files it references into the normalized
 *     {@link ProjectConfig} — resiliently: a malformed file yields a structured
 *     error surfaced over the API, never a crash,
 *   - SYNCS the loaded authored config into the existing project store as a
 *     runtime cache (authored fields OVERRIDE the `.data` project record) so
 *     every existing consumer keeps working — precedence:
 *       `.dispatch/` present → its fields win;
 *       absent → the current `.data` store is used as-is (back-compat), and
 *   - WATCHES `.dispatch/` (debounced) and re-runs the above on change,
 *     emitting a `project-config-update` bus event.
 *
 * `.data` keeps ONLY runtime state; this service never persists anything but the
 * merged project record (via the normal `store.saveProject`), and only when it
 * actually changed. Projects without a `.dispatch/` are never mutated.
 *
 * fs / yaml parsing + the fs watcher are behind small injectable seams so tests
 * can drive load + reload deterministically without a real watcher.
 */
import { join, resolve, relative, isAbsolute } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { resolveConfigDir } from "./config-location.js";
import { resolveReviewer } from "./reviewer.js";
import { parse as parseYaml } from "yaml";
import {
  ProjectManifestSchema,
  ProjectConfigSchema,
  ProjectConfigResultSchema,
  AgentConfigSchema,
  ConfigModeSchema,
  ModeConfigSchema,
  SkillConfigSchema,
  PermissionModeSchema,
  EffortSchema,
  MANIFEST_FILE,
  resolveWorkflow,
  expandEnvVars,
  expandEnvList,
  expandEnvRecord,
  referencedSecrets,
  DEFAULT_INSTRUCTIONS_DIR,
  DEFAULT_AGENTS_DIR,
  DEFAULT_MODES_DIR,
  DEFAULT_MEMORY_DIR,
  DEFAULT_SKILLS_DIR,
  DEFAULT_SCHEDULES_DIR,
  SCHEDULE_ID_RE,
  ScheduleSchema,
  checkCron,
  type Schedule,
  type Project,
  type ProjectConfig,
  type ProjectAgentContext,
  type ProjectConfigResult,
  type ProjectConfigError,
  type NormalizedInstruction,
  type ConfigMode,
  type ModeConfig,
  type AgentConfig,
  type SkillConfig,
  type SubApp,
  type BrowserMcpConfig,
  type McpServerConfig,
  type WorkflowConfig,
  type IssueConfig,
  type ProjectConfigDefaults,
  migrateToolList,
  isReservedServerName,
  MANAGER_SERVER_PREFIX,
  realProjects,
  isReadableTerminalBackendId,
  UNREADABLE_TERMINAL_BACKEND_REASON,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import { readFault } from "../store/read-fault.js";
import { logger } from "../log.js";
import { parseFrontmatter } from "./frontmatter.js";

/** A file-watcher handle (the subset of fs.FSWatcher this service uses). */
export interface ConfigWatcher {
  close(): void;
}

export interface ProjectConfigServiceOptions {
  store: Store;
  bus: EventBus;
  /** Debounce for watcher-triggered reloads (ms). Default 250. */
  debounceMs?: number;
  /**
   * Injectable watch factory (tests). Given the config dir and a change
   * listener, returns a closable watcher. Defaults to a recursive
   * `fs.watch`. A factory that returns `null` disables watching.
   *
   * The listener takes the changed path (relative to the dir) so the service
   * can ignore churn it does not care about; it is optional because a test
   * factory that just calls `onChange()` is saying "something changed".
   */
  watch?: (dir: string, onChange: (file?: string) => void) => ConfigWatcher | null;
  /**
   * Resolves `${secret:NAME}` for a project. Absent (tests, or a build without
   * the store) leaves secret placeholders verbatim rather than blanking them.
   */
  secrets?: { resolverFor(projectId: string): (name: string) => string | undefined };
}

/* ------------------------------------------------------------------ helpers */

/**
 * Watcher events this service must ignore.
 *
 * An EXTERNAL config dir is the project's own entity dir, so the store's
 * `memory-stats.json` — recall counts, rewritten every time a memory is
 * surfaced — sits inside the tree this watches recursively. Without this, every
 * recall would debounce-reload the whole project config and publish a
 * `project-config-update` to every open client, for a file the loader never
 * reads.
 *
 * Deliberately NOT extended to `memory/` itself. Memory markdown has always
 * lived inside a repo's `.dispatch/` and always triggered a reload, and the
 * Memory panel is one of the things that reload refreshes; changing that is a
 * separate decision from where the config dir lives.
 */
const IGNORED_WATCH_FILES = new Set(["memory-stats.json"]);

function isIgnoredWatchPath(file: string | undefined): boolean {
  // An event with no filename (some platforms, some event types) says only
  // "something changed" — reload rather than risk missing a real edit.
  if (!file) return false;
  return IGNORED_WATCH_FILES.has(file.replace(/\\/g, "/"));
}

/**
 * Upper bound on the authored-instructions text injected into a session's
 * system prompt. Long-form instructions live in the append; a runaway file is
 * clamped (with a visible marker) so it can't blow the prompt budget.
 */
export const MAX_INSTRUCTION_INJECTION_CHARS = 24_000;

/**
 * Render a project's concatenated authored instructions into a clearly-delimited,
 * bounded system-prompt append section. Returns null for empty/blank text so an
 * unconfigured (or instruction-less) project injects nothing.
 */
export function renderInstructionsInjection(
  text: string | null | undefined,
): string | null {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  const bounded =
    trimmed.length > MAX_INSTRUCTION_INJECTION_CHARS
      ? `${trimmed.slice(0, MAX_INSTRUCTION_INJECTION_CHARS)}\n\n… (instructions truncated)`
      : trimmed;
  return [
    "## Project instructions",
    "_Authored in `.dispatch/` — project-specific house rules for this repo._",
    "",
    bounded,
  ].join("\n");
}

/** Map a config-authored {@link ConfigMode} onto the store {@link ModeConfig}
 *  shape (a named permission posture) so it flows through the same mode
 *  registry the broker/UI already consume. Config modes are project-scoped. */
export function configModeToModeConfig(
  mode: ConfigMode,
  projectId: string,
): ModeConfig {
  return ModeConfigSchema.parse({
    id: mode.id,
    name: mode.name,
    description: mode.description,
    permissionMode: mode.permissionMode,
    allowedTools: mode.allowedTools,
    disallowedTools: mode.disallowedTools,
    autoAllowTools: mode.autoAllowTools,
    instructions: mode.instructions,
    scope: "project",
    projectId,
  });
}

/**
 * Merge two id-keyed lists with `preferred` winning on id collision: every
 * `preferred` entry, plus each `fallback` entry whose id isn't already present.
 * Used so config-sourced agents/modes take precedence over `.data`-defined ones.
 */
export function mergeById<T extends { id: string }>(
  preferred: T[],
  fallback: T[],
): T[] {
  const seen = new Set(preferred.map((e) => e.id));
  return [...preferred, ...fallback.filter((e) => !seen.has(e.id))];
}

/** Kebab-case slug — a stable id from a free-text name / filename. */
export function slugifyConfigName(name: string): string {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

/** What a project with no config loads as. */
function emptyResult(): ProjectConfigResult {
  return ProjectConfigResultSchema.parse({ sourceDir: null, config: null, errors: [] });
}

/** Collapse a (possibly multi-line) string to a single trimmed line. */
function oneLine(text: unknown): string {
  return String(text ?? "").replace(/\s*\r?\n\s*/g, " ").trim();
}

/**
 * A tool allow/deny list read off committed config, with names carried through
 * the manager-server rename.
 *
 * Mapped as READ rather than rewritten on disk: `.dispatch/` is committed, and
 * silently dirtying a working tree to carry a rename would land the change in
 * whatever commit an agent happened to make next. Idempotent by construction, so
 * an already-current file costs one pass and changes nothing.
 *
 * Preserves `undefined`. "No list" and "an empty list" are different answers —
 * an empty `allowedTools` is a profile that permits NOTHING — so an absent key
 * must not become `[]` on the way through.
 */
function toToolList(v: unknown): string[] | undefined {
  // NOT via `toStringArray`, which collapses `[]` to `undefined` — the exact
  // distinction the comment above promises to keep. An authored mode with
  // `allowedTools: []` permits nothing; passed through that helper it arrived
  // as "no list" and the broker read it as "allow everything", turning the
  // strictest policy expressible into the loosest. Only a NON-ARRAY is unset.
  if (!Array.isArray(v)) return undefined;
  const raw = v.filter((x): x is string => typeof x === "string");
  return raw.length ? migrateToolList(raw).tools : [];
}

/**
 * Normalize a manifest MCP transport into the flat store {@link McpServerConfig},
 * expanding `${VAR}` / `${VAR:-default}` placeholders from the manager's own
 * environment on the way through.
 *
 * `project.yaml` is COMMITTED, so an MCP server that needs an API key writes a
 * placeholder rather than the key; the substitution happens here, at load, so the
 * secret only ever exists in memory. A placeholder with no matching variable
 * expands to "" and is collected in `missing` — the server still gets built (one
 * unset key must not stop a project's sessions from starting) and the caller
 * turns the gap into a visible config warning.
 *
 * This is the ${VAR} pass, and it happens ONCE per config load — so whatever it
 * produces is shared by every chat in the project. Anything that must differ
 * BETWEEN chats (a per-worktree port, the worktree path) cannot be expressed
 * here; it uses the `{token}` placeholders resolved per session by
 * `resolveMcpServer` in `mcp-session.ts`. Writing `${SIM_PORT:-5273}` and
 * expecting each worktree to get its own is the exact trap that motivated that
 * split: it bakes one literal into all of them.
 */
function transportToMcpConfig(
  transport: {
    type: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    url?: string;
    headers?: Record<string, string>;
  },
  missing?: Set<string>,
  extras?: Pick<McpServerConfig, "ports" | "portRange" | "prewarm" | "location">,
): McpServerConfig {
  // No `secrets` lookup on purpose: `${secret:NAME}` stays a PLACEHOLDER in the
  // loaded config. This result is persisted onto the project record, broadcast
  // to every open tab and served by `GET /api/projects` — substituting here put
  // the plaintext in all three. It is filled in where a definition is handed to
  // a runtime instead (see `expandSecretsInMcpServers`).
  const opts = { onMissing: (name: string) => missing?.add(name) };
  const str = (v: string | undefined): string | undefined =>
    v === undefined ? undefined : expandEnvVars(v, opts);
  const dispatchOnly = {
    ...(extras?.ports !== undefined ? { ports: extras.ports } : {}),
    ...(extras?.portRange !== undefined ? { portRange: extras.portRange } : {}),
    ...(extras?.prewarm !== undefined ? { prewarm: str(extras.prewarm) } : {}),
    ...(extras?.location !== undefined ? { location: extras.location } : {}),
  };

  if (transport.type === "stdio") {
    return {
      type: "stdio",
      command: str(transport.command),
      args: expandEnvList(transport.args, opts),
      env: expandEnvRecord(transport.env, opts),
      ...(transport.cwd !== undefined ? { cwd: str(transport.cwd) } : {}),
      ...dispatchOnly,
    };
  }
  return {
    type: transport.type,
    url: str(transport.url),
    headers: expandEnvRecord(transport.headers, opts),
    ...dispatchOnly,
  };
}

/* ---------------------------------------------------------- ProjectConfigService */

export class ProjectConfigService {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly debounceMs: number;
  private readonly watchFactory: (
    dir: string,
    onChange: (file?: string) => void,
  ) => ConfigWatcher | null;

  /** projectId → last loaded result (the in-memory runtime cache). */
  private readonly cache = new Map<string, ProjectConfigResult>();
  /** projectId → active fs watcher. */
  private readonly watchers = new Map<string, ConfigWatcher>();
  /** projectId → debounce timer for a pending watcher-triggered reload. */
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** projectId → its latest deletion, which is how a reload finds it was overtaken by one. */
  private readonly deletions = new Map<string, { readonly pending: boolean }>();
  private readonly secrets: ProjectConfigServiceOptions["secrets"];
  /**
   * projectId → consumer (`mcp:<server>` / `subapp:<id>`) → secret names it
   * references. Recorded from the RAW manifest at load, because after expansion
   * the placeholder is gone — and this is what lets a secret change refresh only
   * what actually uses it.
   */
  private readonly secretRefs = new Map<string, Map<string, Set<string>>>();

  constructor(opts: ProjectConfigServiceOptions) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.debounceMs = opts.debounceMs ?? 250;
    this.secrets = opts.secrets;
    this.watchFactory =
      opts.watch ??
      ((dir, onChange) => {
        let w: FSWatcher;
        try {
          w = fsWatch(dir, { recursive: true }, (_event, file) =>
            onChange(typeof file === "string" ? file : undefined),
          );
        } catch {
          return null;
        }
        // An FSWatcher is an EventEmitter, and the try/catch above only covers a
        // SYNCHRONOUS failure to start watching. Runtime failures arrive later, as
        // an `'error'` EVENT — and Node throws an unlistened `'error'` emit as an
        // uncaught exception, which killed the whole server. That is not a rare
        // path here: this watches `<repoPath>/.dispatch` RECURSIVELY, the tree
        // MemoryCommitter and TrunkSync run `git add`/`commit`/`rebase` inside,
        // and Windows' ReadDirectoryChangesW readily reports EPERM/UNKNOWN when a
        // watched subtree is renamed under it. One watcher exists per project, so
        // every project added is another emitter that could take the process down.
        // A dead watcher just means this project stops live-reloading its config
        // until the next `watchProject` — strictly better than losing every session.
        w.on("error", () => {
          try {
            w.close();
          } catch {
            /* already gone */
          }
        });
        // Never keep the event loop alive just to watch (clean shutdown).
        w.unref?.();
        return { close: () => w.close() };
      });
  }

  /* ----------------------------------------------------------- lifecycle */

  /** Load + watch every existing project. Best-effort; never throws. */
  async start(): Promise<void> {
    let projects: Project[];
    try {
      // No repo, so no `.dispatch/` to load or watch.
      projects = realProjects(await this.store.listProjects());
    } catch (err) {
      return logger("project-config").error("projects could not be listed, so no project config is loaded", { err });
    }
    for (const project of projects) {
      await this.reload(project.id).catch(logger("project-config").swallow("project config could not be loaded", { projectId: project.id }));
      this.watchProject(project);
    }
  }

  /** Close every watcher + cancel pending reloads (teardown). */
  stop(): void {
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers.clear();
  }

  /* --------------------------------------------------------- public API */

  /** The cached result for a project (undefined until first loaded). */
  get(projectId: string): ProjectConfigResult | undefined {
    return this.cache.get(projectId);
  }

  /** The normalized config for a project, or null when it has none / it failed. */
  getConfig(projectId: string): ProjectConfig | null {
    return this.cache.get(projectId)?.config ?? null;
  }

  /**
   * This project's spawn-chat consent override, or null when it doesn't author
   * one (then the app setting decides — which defaults to asking). Null and
   * `false` are deliberately distinct: a project may insist on the prompt even
   * where the human turned auto-approve on globally.
   */
  getSpawnAutoApprove(projectId: string): boolean | null {
    return this.cache.get(projectId)?.config?.spawnChat?.autoApprove ?? null;
  }

  /**
   * This project's `agentContext:` block — its overrides for what rides on every
   * turn — or null when it authors none (then the app settings apply alone).
   *
   * Returned raw rather than resolved: the caller pairs it with the app-level
   * block through `resolveAgentContext`, which is the one place that chain is
   * walked. Handing back a resolved value here would need the settings, which
   * this service has no business reading.
   */
  getAgentContext(projectId: string): ProjectAgentContext | null {
    return this.cache.get(projectId)?.config?.agentContext ?? null;
  }

  /**
   * How deep this project lets `spawn_chat` stack chats, or null when it doesn't
   * author a cap (then {@link DEFAULT_SPAWN_MAX_DEPTH} applies).
   *
   * Null rather than the default so the caller can tell "this repo asked for 1"
   * from "nobody said" — the two are the same number today and will not be the
   * moment the default moves.
   */
  getSpawnMaxDepth(projectId: string): number | null {
    return this.cache.get(projectId)?.config?.spawnChat?.maxDepth ?? null;
  }

  /**
   * This project's authored `defaults:` block — the project layer of the chat
   * posture chain (`resolveChatPosture`) — or null when it has none. The ONLY
   * place `defaults.harness/mode/effort/model` are read from: none of them is
   * mirrored into the stored project row, so a reader that reaches for the row
   * instead of this gets a project that never authored anything.
   */
  getDefaults(projectId: string): ProjectConfigDefaults | null {
    return this.cache.get(projectId)?.config?.defaults ?? null;
  }

  /** This project's authored `issues:` block, or null when it has none (→ off). */
  getIssues(projectId: string): IssueConfig | null {
    return this.cache.get(projectId)?.config?.issues ?? null;
  }

  /** This project's loaded schedules (empty when it has none or no config). */
  getSchedules(projectId: string): Schedule[] {
    return this.cache.get(projectId)?.config?.schedules ?? [];
  }

  /* ----------------------------------------------------- agent/mode registry */

  /**
   * Every config-sourced agent across all loaded projects (already
   * project-scoped {@link AgentConfig}s). The broker + the `GET /api/agents`
   * listing merge these OVER the `.data` store (config wins on id collision).
   */
  configAgents(): AgentConfig[] {
    const out: AgentConfig[] = [];
    for (const result of this.cache.values()) {
      if (result.config) out.push(...result.config.agents);
    }
    return out;
  }

  /** A config-sourced agent by id (first match across projects), else null. */
  getAgent(id: string): AgentConfig | null {
    for (const result of this.cache.values()) {
      const found = result.config?.agents.find((a) => a.id === id);
      if (found) return found;
    }
    return null;
  }

  /**
   * Every config-sourced mode mapped onto the store {@link ModeConfig} shape,
   * across all loaded projects. Consumed by the broker's permission-mode
   * resolution + the `GET /api/modes` listing (config wins on id collision).
   */
  configModes(): ModeConfig[] {
    const out: ModeConfig[] = [];
    for (const [projectId, result] of this.cache) {
      for (const mode of result.config?.modes ?? []) {
        out.push(configModeToModeConfig(mode, projectId));
      }
    }
    return out;
  }

  /** A config-sourced mode by id: from one project, or the first match across all of them. */
  getMode(id: string, only?: string): ModeConfig | null {
    for (const [projectId, result] of this.cache) {
      const found = (only ?? projectId) === projectId && result.config?.modes.find((m) => m.id === id);
      if (found) return configModeToModeConfig(found, projectId);
    }
    return null;
  }

  /**
   * The bounded, clearly-delimited system-prompt append for a project's authored
   * custom instructions (from its `.dispatch/` config), or null when the
   * project has no config / no instructions — so nothing is injected.
   */
  buildInstructionsInjection(projectId: string): string | null {
    return renderInstructionsInjection(this.getConfig(projectId)?.instructionsText);
  }

  /**
   * Stable ids for a project's authored instruction entries, for the usage
   * ledger — "which house-rules file is actually riding along on turns".
   *
   * A file entry is named by its RESOLVED path (`rel`), because that is the
   * thing on disk you would go and edit; the authored `file` is ambiguous (the
   * loader accepts it relative to two directories). Inline `text` entries have
   * no name at all, so they're numbered by position — stable as long as the
   * manifest's order is, which is the best identity an anonymous block has.
   */
  listInstructions(projectId: string): string[] {
    const instructions = this.getConfig(projectId)?.instructions ?? [];
    return instructions.map(
      (entry, i) => entry.rel ?? entry.file ?? `(inline instruction ${i + 1})`,
    );
  }

  /**
   * A project's config-sourced external MCP servers (name → config), or `{}` when
   * it has no `.dispatch/`. The broker merges these into every session's
   * `Options.mcpServers` (config wins over the `.data` record; the in-process
   * `manager` server is always applied last and never clobbered), and the MCP
   * catalog probes them — so a config-declared server appears wherever a session's
   * servers do. Kept config-first (not just the store-synced copy) so a live
   * watcher edit is reflected even for a session that captured a stale project.
   */
  getMcpServers(projectId: string): Record<string, McpServerConfig> {
    return { ...(this.getConfig(projectId)?.mcpServers ?? {}) };
  }

  /**
   * This project's committed per-server MCP on/off pins (manifest `mcpEnabled`).
   * `{}` when the manifest pins nothing, which reads as "inherit" for every
   * server — see `mcp-enablement.ts` for how that resolves against the app layer.
   */
  getMcpEnabled(projectId: string): Record<string, boolean> {
    return { ...(this.getConfig(projectId)?.mcpEnabled ?? {}) };
  }

  /**
   * This project's bundled-browser block. `undefined` means the manifest said
   * nothing, which is NOT the same as `off` — the `auto` default still applies
   * and is resolved in `browser-mcp.ts`.
   */
  getBrowserConfig(projectId: string): BrowserMcpConfig | undefined {
    return this.getConfig(projectId)?.browser;
  }

  /**
   * A project's config-sourced sub-apps (mapped onto the store {@link SubApp}
   * shape), or `[]` when it has no `.dispatch/`. These are merged over the
   * `.data` record (config wins on id; `.data`-only sub-apps survive) into the
   * project the RunnerService + Apps panel consume.
   */
  /** Consumers in a project that reference a secret, e.g. `["mcp:linear", "subapp:web"]`. */
  secretConsumers(projectId: string, name: string): string[] {
    const refs = this.secretRefs.get(projectId);
    if (!refs) return [];
    return [...refs].filter(([, names]) => names.has(name)).map(([consumer]) => consumer);
  }

  /** Every secret a project's config references → the consumers referencing it. */
  secretReferences(projectId: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [consumer, names] of this.secretRefs.get(projectId) ?? []) {
      for (const n of names) (out[n] ??= []).push(consumer);
    }
    return out;
  }

  /** Projects whose loaded config references a secret at all. */
  projectsReferencingSecret(name: string): string[] {
    return [...this.secretRefs].filter(([, refs]) => [...refs.values()].some((n) => n.has(name))).map(([id]) => id);
  }

  getSubApps(projectId: string): SubApp[] {
    return [...(this.getConfig(projectId)?.subApps ?? [])];
  }

  /**
   * A project's config-sourced skills (loaded from `.dispatch/skills/`),
   * or `[]` when it has no `.dispatch/`. The broker MATERIALIZES these into
   * a session's effective `<cwd>/.claude/skills/` at launch (a merge that never
   * clobbers a skill the repo already ships) so the Agent SDK discovers them.
   * Consulted config-first (not the store) so a live watcher edit is reflected.
   */
  getSkills(projectId: string): SkillConfig[] {
    return [...(this.getConfig(projectId)?.skills ?? [])];
  }

  /**
   * The config dir this project resolves to — the repo's committed `.dispatch/`
   * or the install-owned external one. See `config-location.ts` for the
   * precedence; everything in this service goes through here so the two
   * locations are indistinguishable to the loader, the watcher and the cache.
   */
  private resolveDir(project: Project) {
    return resolveConfigDir(project, this.store.projectConfigDir(project.id));
  }

  /**
   * Load a project's config dir from disk into a normalized result.
   * Pure read — no store writes, no events. Resilient: any parse/read failure
   * becomes a structured error, never a throw.
   */
  async load(project: Project): Promise<ProjectConfigResult> {
    const resolved = this.resolveDir(project);
    const sourceDir = resolved.dir;
    const manifestPath = join(sourceDir, MANIFEST_FILE);

    // No config dir → back-compat: the `.data` store is used as-is.
    if (!resolved.exists) {
      return ProjectConfigResultSchema.parse({ sourceDir: null, config: null, errors: [] });
    }

    const errors: ProjectConfigError[] = [];

    // --- manifest ---
    let manifestRaw: string;
    try {
      manifestRaw = await readFile(manifestPath, "utf8");
    } catch (err) {
      errors.push({ scope: "io", file: MANIFEST_FILE, message: msg(err) });
      return ProjectConfigResultSchema.parse({ sourceDir, config: null, errors });
    }

    let manifestData: unknown;
    try {
      manifestData = parseYaml(manifestRaw);
    } catch (err) {
      errors.push({ scope: "manifest", file: MANIFEST_FILE, message: `YAML parse error: ${msg(err)}` });
      return ProjectConfigResultSchema.parse({ sourceDir, config: null, errors });
    }

    const parsed = ProjectManifestSchema.safeParse(manifestData ?? {});
    if (!parsed.success) {
      errors.push({ scope: "manifest", file: MANIFEST_FILE, message: parsed.error.message });
      return ProjectConfigResultSchema.parse({ sourceDir, config: null, errors });
    }
    const manifest = parsed.data;

    // A backend id this version cannot read is KEPT — a newer instance sharing
    // this config wrote it, and failing the manifest over it took the whole
    // project's config down with it. A human still needs to hear that terminals
    // sent there are refused here; the load errors are where they look.
    const terminalIds: [path: string, id: string][] = [];
    if (manifest.defaults?.terminalBackend) terminalIds.push(["defaults.terminalBackend", manifest.defaults.terminalBackend]);
    manifest.defaults?.terminalLocations?.forEach((id, i) => terminalIds.push([`defaults.terminalLocations[${i}]`, id]));
    for (const [path, id] of terminalIds) {
      if (isReadableTerminalBackendId(id)) continue;
      errors.push({
        scope: "manifest",
        file: MANIFEST_FILE,
        message:
          `${path}: "${id}" — ${UNREADABLE_TERMINAL_BACKEND_REASON}. Kept as written; until this ` +
          `instance is upgraded, a terminal sent there is refused rather than run here.`,
      });
    }

    // --- resolved dirs ---
    const instructionsDir = join(sourceDir, manifest.instructionsDir ?? DEFAULT_INSTRUCTIONS_DIR);
    const agentsDir = join(sourceDir, manifest.agents ?? DEFAULT_AGENTS_DIR);
    const modesDir = join(sourceDir, manifest.modes ?? DEFAULT_MODES_DIR);
    const skillsDir = join(sourceDir, manifest.skills ?? DEFAULT_SKILLS_DIR);
    const memoryDir = join(sourceDir, manifest.memory ?? DEFAULT_MEMORY_DIR);

    // --- instructions ---
    const instructions: NormalizedInstruction[] = [];
    for (const entry of manifest.instructions ?? []) {
      if ("text" in entry) {
        instructions.push({ source: "text", text: entry.text });
        continue;
      }
      // `file` is resolved relative to the instructions dir, then the config dir
      // (so both `instructions/house.md` and a bare `house.md` work).
      const rel = entry.file;
      const abs = this.resolveInstructionFile(sourceDir, instructionsDir, rel);
      if (!abs) {
        errors.push({ scope: "instruction", file: rel, message: "path escapes the config dir" });
        continue;
      }
      try {
        const text = await readFile(abs, "utf8");
        instructions.push({
          source: "file",
          file: rel,
          // Where it ACTUALLY resolved (see NormalizedInstruction.rel) — the
          // authored `rel` may be relative to either root.
          rel: relative(sourceDir, abs).replace(/\\/g, "/"),
          text: text.replace(/\r\n/g, "\n").trimEnd(),
        });
      } catch (err) {
        errors.push({ scope: "instruction", file: rel, message: msg(err) });
      }
    }
    const instructionsText = instructions
      .map((i) => i.text)
      .filter(Boolean)
      .join("\n\n");

    // --- agents ---
    const agents = await this.loadAgents(project.id, agentsDir, errors);

    // --- modes ---
    const modes = await this.loadModes(modesDir, errors);

    // --- skills ---
    const skills = await this.loadSkills(skillsDir, errors);

    // --- schedules ---
    const schedulesDir = join(sourceDir, DEFAULT_SCHEDULES_DIR);
    const schedules = await this.loadSchedules(schedulesDir, errors);

    // --- subApps (cwd → path, docker → dockerCompose) ---
    const refs = new Map<string, Set<string>>();
    const noteRefs = (consumer: string, values: unknown): void => {
      const names = new Set<string>();
      const walk = (v: unknown): void => {
        if (typeof v === "string") for (const n of referencedSecrets(v)) names.add(n);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
      };
      walk(values);
      if (names.size) refs.set(consumer, names);
    };
    for (const s of manifest.subApps ?? []) noteRefs(`subapp:${s.id}`, s.env);
    for (const m of manifest.mcpServers ?? []) noteRefs(`mcp:${m.name}`, [m.transport, m.prewarm]);
    this.secretRefs.set(project.id, refs);
    const secretLookup = this.secrets?.resolverFor(project.id);

    const subApps: SubApp[] = (manifest.subApps ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      path: s.cwd,
      install: s.install,
      dev: s.dev,
      build: s.build,
      test: s.test,
      ports: s.ports,
      env: s.env,
      url: s.url,
      dockerCompose: s.docker,
    }));

    // --- mcpServers (array → keyed record; transport flattened + env-expanded) ---
    const mcpServers: Record<string, McpServerConfig> = {};
    for (const server of manifest.mcpServers ?? []) {
      // A `dispatch-*` name is Dispatch's own. `mcp_add` and `dispatch mcp add`
      // both refuse to write one, so this can only be a hand-edit or a file
      // predating that guard — and it can never work: the category servers are
      // merged LAST and win, so the entry would sit in the manifest describing a
      // server no session ever gets. DROPPED here, at the one place that reads
      // the manifest, rather than filtered at each consumer — and reported as a
      // config error, which is what it is, and where a human already looks for
      // "why isn't my config doing anything".
      if (isReservedServerName(server.name)) {
        errors.push({
          scope: "manifest",
          file: MANIFEST_FILE,
          message:
            `MCP server "${server.name}" uses a name reserved for Dispatch's own tools ` +
            `(and its plugins' tool servers). It is ignored — Dispatch's server of that name ` +
            `is merged last and wins, and where it has none the name still is not yours. ` +
            `Rename it to something outside the "${MANAGER_SERVER_PREFIX}" prefix.`,
        });
        continue;
      }
      // A `${VAR}` the manager's environment doesn't define is a config problem
      // worth SHOWING (the server will just fail to authenticate otherwise), but
      // not worth failing the load over — so it lands in `errors`, not a throw.
      const missing = new Set<string>();
      mcpServers[server.name] = transportToMcpConfig(server.transport, missing, {
        ports: server.ports,
        portRange: server.portRange,
        prewarm: server.prewarm,
        location: server.location,
      });
      // Checked, never substituted — see `transportToMcpConfig`.
      const missingSecrets = new Set(
        secretLookup
          ? [...(refs.get(`mcp:${server.name}`) ?? [])].filter((n) => !secretLookup(n))
          : [],
      );
      if (missingSecrets.size) {
        errors.push({
          scope: "manifest",
          file: MANIFEST_FILE,
          message:
            `MCP server "${server.name}" references secret(s) Dispatch doesn't have: ` +
            `${[...missingSecrets].join(", ")}. Add them in Settings → Secrets, or have ` +
            "an agent ask for them with secret_request.",
        });
      }
      if (missing.size) {
        errors.push({
          scope: "manifest",
          file: MANIFEST_FILE,
          message:
            `MCP server "${server.name}" references unset environment ` +
            `variable(s): ${[...missing].join(", ")}. They expand to an empty ` +
            `string — set them where Dispatch runs.`,
        });
      }
    }

    // --- workflow sanity (non-fatal) ---
    await this.checkWorkflowCoherence(project, manifest, errors);

    const config: ProjectConfig = ProjectConfigSchema.parse({
      sourceDir,
      name: manifest.name,
      worktreeRoot: manifest.worktreeRoot,
      worktreeCmd: manifest.worktree,
      shipCmd: manifest.ship,
      workflow: manifest.workflow,
      spawnChat: manifest.spawnChat,
      agentContext: manifest.agentContext,
      retention: manifest.retention,
      issues: manifest.issues,
      browser: manifest.browser,
      defaults: manifest.defaults,
      instructions,
      instructionsText: instructionsText || undefined,
      subApps,
      mcpServers,
      mcpEnabled: manifest.mcpEnabled,
      agents,
      modes,
      skills,
      schedules,
      memoryDir,
      agentsDir,
      modesDir,
      skillsDir,
      instructionsDir,
      schedulesDir,
    });

    return ProjectConfigResultSchema.parse({ sourceDir, config, errors });
  }

  /**
   * Catch a workflow that PROMISES more than the repo can deliver, at config
   * load rather than three PRs later.
   *
   * The specific shape being caught: `profile: review` + `autoMerge: on-green`
   * on a repo that has NO CI workflows and configures NO reviewers. "Green" is
   * then trivially true — zero checks reported, nothing failing — so auto-merge
   * would land every PR on the strength of no evidence at all, with nobody
   * having looked at it either. That is exactly what happened on the run this
   * check was written for, and it went unnoticed until a human read the PRs by
   * hand. The new-project case ("this repo's CI flow is always trash at first")
   * is the same shape.
   *
   * Deliberately a WARNING, never fatal: a small repo with no CI is a legitimate
   * state, `pr.requireChecks` already refuses the merge at the moment it
   * matters, and breaking a project's config load over a policy opinion would be
   * a wildly disproportionate response.
   */
  private async checkWorkflowCoherence(
    project: Project,
    manifest: { workflow?: WorkflowConfig; ship?: string },
    errors: ProjectConfigError[],
  ): Promise<void> {
    const wf = resolveWorkflow({ workflow: manifest.workflow, shipCmd: manifest.ship });
    if (wf.autoMerge !== "on-green") return;
    if (wf.pr.reviewers.length > 0) return;
    // The list can be empty and somebody still asked: a dedicated reviewer needs
    // no entry in it. Judged on the manifest being loaded, not the stored row.
    const { reviewers } = await resolveReviewer(this.store, {
      ...project,
      workflow: manifest.workflow,
      shipCmd: manifest.ship,
    });
    if (reviewers.length > 0) return;

    let hasCi: boolean;
    try {
      const entries = await readdir(join(project.repoPath, ".github", "workflows"));
      hasCi = entries.some((f) => /\.ya?ml$/i.test(f));
    } catch (err) {
      // ENOENT = no workflows dir, which IS the condition. Any other error means
      // we couldn't tell, and a warning on a guess is worse than no warning.
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return;
      hasCi = false;
    }
    if (hasCi) return;

    // The gate above is the ASKED list, so a roster whose every row is switched
    // off lands here too — and "the list is empty, add a login" would be
    // misdirection about a login the reader can see, one switch away, on the
    // same config screen this error is shown on.
    const muted = wf.pr.reviewerRoster.length > 0;
    errors.push({
      scope: "manifest",
      file: MANIFEST_FILE,
      message:
        "`workflow.autoMerge: on-green` is vacuous here: this repo has no GitHub Actions " +
        "workflows, so no check ever reports and \"green\" is trivially true — and " +
        (muted
          ? "every reviewer in `workflow.pr.reviewers` is switched off, so nobody is asked " +
            "to look either. Add a CI workflow, switch a reviewer back on, or turn " +
            "auto-merge off. "
          : "`workflow.pr.reviewers` is empty, so nobody is asked to look either. Add a CI " +
            "workflow, list reviewers under `workflow.pr.reviewers`, or turn auto-merge off. ") +
        "Until then `pr.requireChecks`/`pr.requireReview` will refuse the merge.",
    });
  }

  /**
   * Reload a project by id: load from disk, SYNC into the store (authored fields
   * override the `.data` record — only persisted when actually changed), cache
   * the result, and emit `project-config-update`. Returns the result (an empty
   * back-compat result when the project has no `.dispatch/`). Never throws.
   */
  async reload(projectId: string): Promise<ProjectConfigResult> {
    const deletion = this.deletions.get(projectId);
    let unreadable = false;
    const project = await this.store.getProject(projectId).catch((err: unknown) => {
      unreadable = true;
      return readFault("project", { projectId })(err);
    });
    if (!project) {
      // Only a record that is really gone gives up its watcher: after one bad
      // read, the watcher is what brings the config back.
      if (unreadable) this.cache.delete(projectId);
      else this.unwatchProject(projectId);
      return emptyResult();
    }

    let result: ProjectConfigResult;
    try {
      result = await this.load(project);
    } catch (err) {
      logger("project-config").warn("project config could not be loaded", { projectId, err }); // never let reload throw
      result = ProjectConfigResultSchema.parse({
        sourceDir: this.resolveDir(project).dir,
        config: null,
        errors: [{ scope: "io", message: msg(err) }],
      });
    }

    // Deleted while this was reading the disk. Carrying on would list its agents
    // and modes again, and the save below would write the record itself back.
    // Nothing may be awaited between here and that save: it takes its place in
    // the store's queue now, so a deletion that starts later runs after it.
    const latest = this.deletions.get(projectId);
    if (latest !== deletion || latest?.pending) {
      // `load` notes these as it goes; a project let go of has no cache entry.
      if (!this.cache.has(projectId)) this.secretRefs.delete(projectId);
      return emptyResult();
    }

    this.cache.set(projectId, result);

    // Sync the authored config into the store so existing consumers transparently
    // see the overrides. Only touch `.data` when the project actually has authored
    // config AND the merged record differs (no churn / no back-compat mutation).
    if (result.config) {
      const merged = mergeProject(project, result.config);
      if (projectChanged(project, merged)) {
        const saved = await this.store.saveProject(merged).catch(logger("project-config").fallback(null, "project overrides not saved", { projectId }));
        if (saved) this.bus.publish({ type: "project-update", project: saved });
      }
    }

    this.bus.publish({
      type: "project-config-update",
      projectId,
      sourceDir: result.sourceDir,
      config: result.config,
      errors: result.errors,
    });
    return result;
  }

  /**
   * Watch a project's config dir for changes and debounced-reload. No-op
   * when the project has no config (a back-compat project needs no watcher)
   * or is already watched. Idempotent.
   *
   * Gated on the resolver's `exists` — a MANIFEST — rather than on the
   * directory being there, for two reasons. A relative `dir` (from a
   * degenerate `repoPath`) would otherwise be probed against the server
   * process's cwd; and an EXTERNAL config dir is the project's entity dir,
   * which exists as soon as the project has a single memory. Watching that
   * would put a watcher on every back-compat project and reload a config that
   * does not exist on every `remember`.
   */
  watchProject(project: Project): void {
    if (this.watchers.has(project.id)) return;
    const resolved = this.resolveDir(project);
    if (!resolved.exists) return;
    const watcher = this.watchFactory(resolved.dir, (file) => {
      if (isIgnoredWatchPath(file)) return;
      this.onWatchEvent(project.id);
    });
    if (watcher) this.watchers.set(project.id, watcher);
  }

  /**
   * Delete a project's record, and let go of everything held here for it.
   * The two are one call because a reload ends by SAVING the record: one already
   * under way when only the record was removed put the project back.
   */
  async deleteProject(projectId: string): Promise<void> {
    const previous = this.deletions.get(projectId);
    this.deletions.set(projectId, { pending: true });
    try {
      await this.store.deleteProject(projectId);
    } catch (err) {
      // Still there, so still loaded and watched.
      if (previous) this.deletions.set(projectId, previous);
      else this.deletions.delete(projectId);
      throw err;
    }
    // A new object, not the same one marked done: a reload that began while this
    // was pending is holding that one, and would take the match for "all clear".
    this.deletions.set(projectId, { pending: false });
    this.unwatchProject(projectId);
  }

  /** Forget a project: its watcher, a reload waiting out its debounce, and what was loaded. */
  private unwatchProject(projectId: string): void {
    const timer = this.debounceTimers.get(projectId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(projectId);
    }
    const watcher = this.watchers.get(projectId);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
      this.watchers.delete(projectId);
    }
    this.cache.delete(projectId);
    this.secretRefs.delete(projectId);
  }

  /* ---------------------------------------------------------- internals */

  /** Debounce a watcher event into a single reload. */
  private onWatchEvent(projectId: string): void {
    const existing = this.debounceTimers.get(projectId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(projectId);
      void this.reload(projectId).catch(logger("project-config").swallow("project config reload failed", { projectId }));
    }, this.debounceMs);
    timer.unref?.();
    this.debounceTimers.set(projectId, timer);
  }

  /** Resolve an instruction `file` against the instructions dir then config dir. */
  private resolveInstructionFile(
    sourceDir: string,
    instructionsDir: string,
    rel: string,
  ): string | null {
    for (const base of [instructionsDir, sourceDir]) {
      const abs = resolve(base, rel);
      const within = relative(sourceDir, abs);
      if (within && !within.startsWith("..") && !isAbsolute(within) && existsSync(abs)) {
        return abs;
      }
    }
    // Not found in either root, but still guard traversal for the error path.
    const abs = resolve(instructionsDir, rel);
    const within = relative(sourceDir, abs);
    if (!within || within.startsWith("..") || isAbsolute(within)) return null;
    return abs; // absent file → a read error is reported by the caller
  }

  /** Load `agents/*.md` into store {@link AgentConfig}s (frontmatter + body). */
  private async loadAgents(
    projectId: string,
    agentsDir: string,
    errors: ProjectConfigError[],
  ): Promise<AgentConfig[]> {
    if (!existsSync(agentsDir)) return [];
    let files: string[];
    try {
      files = (await readdir(agentsDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .map((e) => e.name);
    } catch (err) {
      errors.push({ scope: "agent", message: msg(err) });
      return [];
    }
    files.sort();
    const out: AgentConfig[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      try {
        const raw = await readFile(join(agentsDir, file), "utf8");
        const { data, body } = parseFrontmatter(raw);
        const name = typeof data.name === "string" && data.name.trim() ? data.name : file.replace(/\.md$/, "");
        const id = slugifyConfigName(name);
        if (!id) {
          errors.push({ scope: "agent", file, message: "agent name is empty" });
          continue;
        }
        if (seen.has(id)) {
          errors.push({ scope: "agent", file, message: `duplicate agent id "${id}"` });
          continue;
        }
        const permMode = PermissionModeSchema.safeParse(data.permissionMode);
        const agent = AgentConfigSchema.parse({
          id,
          name,
          instructions: body,
          permissionMode: permMode.success ? permMode.data : "default",
          allowedTools: toToolList(data.tools),
          disallowedTools: toToolList(data.disallowedTools),
          model: typeof data.model === "string" ? data.model : undefined,
          // `effort:` is optional and free-form in frontmatter; an unknown level
          // means "inherit the chat's" rather than a load error for the whole agent.
          effort: EffortSchema.safeParse(data.effort).data,
          scope: "project",
          projectId,
          // The id is a slug of `name`, which need not match the filename — keep
          // the real one so the UI can open/delete exactly this file.
          file,
        });
        seen.add(id);
        out.push(agent);
      } catch (err) {
        errors.push({ scope: "agent", file, message: msg(err) });
      }
    }
    return out;
  }

  /**
   * Load `schedules/*.md` into {@link Schedule}s (frontmatter + prompt body).
   *
   * Every rejection is a load ERROR, never a silently dropped schedule: a cron
   * typo that just made the schedule vanish would read as "it ran and did
   * nothing", which is the hardest kind of broken to notice on something whose
   * whole point is to run while nobody is watching.
   */
  private async loadSchedules(
    schedulesDir: string,
    errors: ProjectConfigError[],
  ): Promise<Schedule[]> {
    if (!existsSync(schedulesDir)) return [];
    let files: string[];
    try {
      files = (await readdir(schedulesDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.endsWith(".md"))
        .map((e) => e.name);
    } catch (err) {
      errors.push({ scope: "schedule", message: msg(err) });
      return [];
    }
    files.sort();
    const out: Schedule[] = [];
    for (const file of files) {
      const id = file.replace(/\.md$/, "");
      if (!SCHEDULE_ID_RE.test(id)) {
        errors.push({
          scope: "schedule",
          file,
          message: "file name must be lowercase letters, digits and dashes — it is the schedule's id",
        });
        continue;
      }
      try {
        const raw = await readFile(join(schedulesDir, file), "utf8");
        const { data, body } = parseFrontmatter(raw);
        const str = (v: unknown): string | undefined =>
          typeof v === "string" && v.trim() ? v.trim() : undefined;
        const cron = str(data.cron);
        if (!cron) {
          errors.push({ scope: "schedule", file, message: "missing `cron`" });
          continue;
        }
        const timezone = str(data.timezone);
        const check = checkCron(cron, timezone);
        if (!check.ok) {
          errors.push({ scope: "schedule", file, message: `cron "${cron}": ${check.error}` });
          continue;
        }
        if (!body.trim()) {
          errors.push({ scope: "schedule", file, message: "empty prompt — the body is what each run is asked" });
          continue;
        }
        const effort = EffortSchema.safeParse(data.effort);
        if (data.effort !== undefined && !effort.success) {
          errors.push({ scope: "schedule", file, message: `unknown effort "${String(data.effort)}"` });
          continue;
        }
        out.push(
          ScheduleSchema.parse({
            id,
            name: str(data.name) ?? id,
            cron,
            timezone,
            prompt: body,
            personaId: str(data.persona),
            model: str(data.model),
            effort: effort.success ? effort.data : undefined,
            harness: str(data.harness),
            modeId: str(data.mode),
            enabled: data.enabled !== false,
            catchUp: data.catchUp !== false,
            file,
          }),
        );
      } catch (err) {
        errors.push({ scope: "schedule", file, message: msg(err) });
      }
    }
    return out;
  }

  /** Load `modes/*.yaml` into {@link ConfigMode}s. */
  private async loadModes(
    modesDir: string,
    errors: ProjectConfigError[],
  ): Promise<ConfigMode[]> {
    if (!existsSync(modesDir)) return [];
    let files: string[];
    try {
      files = (await readdir(modesDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && (e.name.endsWith(".yaml") || e.name.endsWith(".yml")))
        .map((e) => e.name);
    } catch (err) {
      errors.push({ scope: "mode", message: msg(err) });
      return [];
    }
    files.sort();
    const out: ConfigMode[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      try {
        const raw = await readFile(join(modesDir, file), "utf8");
        const data = (parseYaml(raw) ?? {}) as Record<string, unknown>;
        const name = typeof data.name === "string" && data.name.trim() ? data.name : file.replace(/\.ya?ml$/, "");
        const id = slugifyConfigName(name);
        if (!id) {
          errors.push({ scope: "mode", file, message: "mode name is empty" });
          continue;
        }
        if (seen.has(id)) {
          errors.push({ scope: "mode", file, message: `duplicate mode id "${id}"` });
          continue;
        }
        const permMode = PermissionModeSchema.safeParse(data.permissionMode);
        if (!permMode.success) {
          errors.push({ scope: "mode", file, message: `invalid or missing permissionMode` });
          continue;
        }
        const mode = ConfigModeSchema.parse({
          id,
          name,
          description: typeof data.description === "string" ? oneLine(data.description) : undefined,
          permissionMode: permMode.data,
          allowedTools: toToolList(data.allowedTools),
          disallowedTools: toToolList(data.disallowedTools),
          autoAllowTools: toToolList(data.autoAllowTools),
          instructions:
            typeof data.instructions === "string" && data.instructions.trim()
              ? data.instructions.trim()
              : undefined,
          file,
        });
        seen.add(id);
        out.push(mode);
      } catch (err) {
        errors.push({ scope: "mode", file, message: msg(err) });
      }
    }
    return out;
  }

  /**
   * Load `.dispatch/skills/` into {@link SkillConfig}s. Two layouts:
   *   - a skill DIRECTORY `skills/<dir>/SKILL.md` (frontmatter `{ name,
   *     description }` + body; the whole dir is the skill), and
   *   - a FLAT `skills/<name>.md` single-file skill.
   * Resilient: a dir without a `SKILL.md`, a duplicate id, or a read failure
   * yields a structured `skill` error and the other skills still load.
   */
  private async loadSkills(
    skillsDir: string,
    errors: ProjectConfigError[],
  ): Promise<SkillConfig[]> {
    if (!existsSync(skillsDir)) return [];
    let entries: { name: string; isDir: boolean; isFile: boolean }[];
    try {
      entries = (await readdir(skillsDir, { withFileTypes: true })).map((e) => ({
        name: e.name,
        isDir: e.isDirectory(),
        isFile: e.isFile(),
      }));
    } catch (err) {
      errors.push({ scope: "skill", message: msg(err) });
      return [];
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const out: SkillConfig[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      // A skill directory: `skills/<dir>/SKILL.md` (+ any supporting files).
      if (entry.isDir) {
        const file = join(skillsDir, entry.name, "SKILL.md");
        if (!existsSync(file)) {
          errors.push({ scope: "skill", file: `${entry.name}/SKILL.md`, message: "missing SKILL.md" });
          continue;
        }
        await this.pushSkill(out, seen, errors, {
          file,
          rel: `${entry.name}/SKILL.md`,
          dir: entry.name,
          layout: "dir",
          fallbackName: entry.name,
        });
        continue;
      }
      // A flat single-file skill: `skills/<name>.md`.
      if (entry.isFile && entry.name.toLowerCase().endsWith(".md")) {
        const base = entry.name.replace(/\.md$/i, "");
        await this.pushSkill(out, seen, errors, {
          file: join(skillsDir, entry.name),
          rel: entry.name,
          dir: base,
          layout: "flat",
          fallbackName: base,
        });
      }
    }
    return out;
  }

  /** Read one skill's SKILL.md/`.md`, build a {@link SkillConfig}, dedupe by id. */
  private async pushSkill(
    out: SkillConfig[],
    seen: Set<string>,
    errors: ProjectConfigError[],
    src: { file: string; rel: string; dir: string; layout: "dir" | "flat"; fallbackName: string },
  ): Promise<void> {
    try {
      const raw = await readFile(src.file, "utf8");
      const { data } = parseFrontmatter(raw);
      const name =
        typeof data.name === "string" && data.name.trim() ? data.name.trim() : src.fallbackName;
      const id = slugifyConfigName(name);
      if (!id) {
        errors.push({ scope: "skill", file: src.rel, message: "skill name is empty" });
        return;
      }
      if (seen.has(id)) {
        errors.push({ scope: "skill", file: src.rel, message: `duplicate skill id "${id}"` });
        return;
      }
      const skill = SkillConfigSchema.parse({
        id,
        name,
        description: typeof data.description === "string" ? oneLine(data.description) : undefined,
        dir: src.dir,
        path: src.file,
        layout: src.layout,
      });
      seen.add(id);
      out.push(skill);
    } catch (err) {
      errors.push({ scope: "skill", file: src.rel, message: msg(err) });
    }
  }
}

/* ------------------------------------------------------------- merge helpers */

/** Error-message extractor. */
function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Produce the effective project record: authored `.dispatch/` fields
 * OVERRIDE the stored `.data` project. Absent manifest fields keep the stored
 * value (never clobbered). Identity/runtime fields (id, repoPath, createdAt,
 * defaultBranch) are always preserved. subApps AND mcpServers are MERGED
 * (authored wins per-id/-name; a `.data`-only entry survives) so a manually
 * added sub-app or MCP server isn't lost.
 */
export function mergeProject(stored: Project, config: ProjectConfig): Project {
  return {
    ...stored,
    name: config.name || stored.name,
    worktreeRoot: config.worktreeRoot ?? stored.worktreeRoot,
    worktreeCmd: config.worktreeCmd ?? stored.worktreeCmd,
    shipCmd: config.shipCmd ?? stored.shipCmd,
    workflow: config.workflow ?? stored.workflow,
    // A manifest-backed project uses absence to mean "inherit from the app".
    // Keeping the stored value here would resurrect an override the user reset.
    shellFilter: config.defaults?.shellFilter,
    subApps: mergeById(config.subApps, stored.subApps),
    mcpServers:
      Object.keys(config.mcpServers).length || stored.mcpServers
        ? { ...(stored.mcpServers ?? {}), ...config.mcpServers }
        : undefined,
  };
}

/** Shallow structural compare (JSON) to decide whether a re-persist is needed. */
export function projectChanged(a: Project, b: Project): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}
