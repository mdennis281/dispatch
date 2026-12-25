/**
 * Custom agents and modes: instructions plus a permission posture, and the
 * scope each one is defined at.
 */
import * as z from "zod";
import { EffortSchema, PermissionModeSchema } from "../common.js";

/**
 * Config scope: global (all projects), a single project, or — for modes only —
 * an installed plugin's `contributes.modes`. A `plugin` mode is listed and
 * resolvable but never written: `POST/PUT /api/modes` and `mode_write` only
 * ever produce `global`/`project` rows, so the Settings dialog's scope picker
 * keeps offering just those two.
 */
export const ConfigScopeSchema = z.enum(["global", "project", "plugin"]);
export type ConfigScope = z.infer<typeof ConfigScopeSchema>;

/** A custom agent: instructions + permission profile + tool gating. */
export const AgentConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** System-prompt append / agent prompt. */
  instructions: z.string(),
  permissionMode: PermissionModeSchema,
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  model: z.string().optional(),
  /**
   * Reasoning effort this agent pins for itself. Unset ⇒ it inherits the chat's
   * effort, exactly like `model`. Passed straight through as
   * `AgentDefinition.effort`, so it applies whether the agent runs as the main
   * thread or is spawned as a subagent.
   *
   * Accepts `null` as "inherit" so a PUT can CLEAR a pinned level — an omitted
   * key means "unchanged" once the route merges over the stored record, which
   * would otherwise make the pin a one-way door.
   */
  effort: EffortSchema.nullish().transform((v) => v ?? undefined),
  scope: ConfigScopeSchema.default("global"),
  /** Set when scope === "project". */
  projectId: z.string().optional(),
  /**
   * Source filename within the agents dir, when this agent was loaded from a
   * repo's `.dispatch/`. The id is a slug of the frontmatter NAME, which need
   * not match the filename — so anything opening or deleting the file has to be
   * told which file it was, not derive it.
   */
  file: z.string().optional(),
  createdAt: z.number().int().optional(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
/**
 * What a CLIENT may send for an agent (pre-parse). Differs from
 * {@link AgentConfig} on `effort`, where `null` is the wire form of "inherit" —
 * the only way to clear a pinned level through a merging PUT.
 */
export type AgentConfigInput = z.input<typeof AgentConfigSchema>;

/** A mode = a named permission posture + optional instruction overlay. */
export const ModeConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** One line on when to pick this mode — shown in listings, never injected. */
  description: z.string().optional(),
  permissionMode: PermissionModeSchema,
  /**
   * Tool gating, on the same terms as {@link AgentConfigSchema} — an allowlist
   * (absent = every tool) and a denylist applied over it.
   *
   * `ConfigModeSchema` has carried these since `.dispatch/modes/` existed,
   * with a comment promising "later phases map permissionMode/tools onto the
   * SDK options when a chat selects it". This is that phase: the fields are on
   * the store type too, so a mode is one shape wherever it came from, and the
   * broker enforces them for every mode rather than only for authored ones.
   */
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  /**
   * Tools that skip the permission PROMPT while this mode is selected — added
   * to `AppSettings.autoAllowTools`, never instead of it. Not a restriction:
   * that is `allowedTools`, which the SDK's own option of the same name does
   * NOT mean. See shared `auto-allow.ts`.
   */
  autoAllowTools: z.array(z.string()).optional(),
  instructions: z.string().optional(),
  scope: ConfigScopeSchema.default("global"),
  projectId: z.string().optional(),
  /** Set when scope === "plugin": the contributing plugin's id. */
  pluginId: z.string().optional(),
});
export type ModeConfig = z.infer<typeof ModeConfigSchema>;
