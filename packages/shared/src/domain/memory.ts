/**
 * What an agent is told every session: project memories, house rules, and the
 * memory files Claude Code writes itself.
 */
import * as z from "zod";
import { HouseRulesModeSchema } from "../agent-context.js";

/**
 * Classification of a durable project memory. Mirrors the kinds the human's own
 * Claude Code memory uses (a durable user preference, a piece of feedback, a
 * project fact, or a pointer to reference material).
 */
export const MemoryTypeSchema = z.enum(["user", "feedback", "project", "reference"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

/**
 * One durable, cross-chat fact scoped to a PROJECT. Persisted as a single
 * markdown file (frontmatter `{ name, description, type }` + a markdown body)
 * under `.data/projects/<projectId>/memory/<file>`, listed by a generated
 * `MEMORY.md` index. The index + descriptions are injected into every session at
 * start (read); agents append via `mcp__dispatch-memory__remember` (write); the Memory
 * panel curates them.
 */
export const ProjectMemorySchema = z.object({
  /** Owning project id. */
  projectId: z.string(),
  /** Kebab-case slug — the memory's stable identity within its project. */
  name: z.string(),
  /** One-line description shown in the index + injected into the prompt. */
  description: z.string(),
  type: MemoryTypeSchema,
  /** Full markdown body (the fact itself). */
  body: z.string(),
  /** Markdown filename within the project's memory dir (e.g. "my-fact.md"). */
  file: z.string(),
  /** Last write time (epoch ms). */
  updatedAt: z.number().int().optional(),
});
export type ProjectMemory = z.infer<typeof ProjectMemorySchema>;

export const HouseRulesScopeSchema = z.enum(["global", "project"]);
export type HouseRulesScope = z.infer<typeof HouseRulesScopeSchema>;

/** One house-rules file — machine-wide (`global`) or one project's. */
export const HouseRulesFileSchema = z.object({
  scope: HouseRulesScopeSchema,
  /** Current text ("" when the file doesn't exist yet). */
  text: z.string(),
  /** Absolute path the text is read from / written to. */
  path: z.string(),
  /**
   * Character cap for this file, as RESOLVED for this project — the app setting
   * unless the project overrode it. Sent per-file rather than assumed by the
   * client, because the two scopes can genuinely differ: a project may raise its
   * own cap without touching the machine-wide one.
   */
  limit: z.number().int(),
});
export type HouseRulesFile = z.infer<typeof HouseRulesFileSchema>;

export const HouseRulesSchema = z.object({
  global: HouseRulesFileSchema,
  /** Null when no project was asked about. */
  project: HouseRulesFileSchema.nullable(),
  /**
   * Whether the project's rules follow the global ones or stand in for them.
   * Always `append` when no project was asked about. Carried here so the editor
   * can warn that the global file it is showing is not actually being sent.
   */
  mode: HouseRulesModeSchema,
});
export type HouseRules = z.infer<typeof HouseRulesSchema>;

/**
 * One file from Claude Code's OWN auto-memory for a project
 * (`~/.claude/projects/<slug>/memory/`). Separate from {@link ProjectMemory}:
 * Dispatch doesn't write these, Claude Code does, and the frontmatter shape is
 * Claude Code's (`metadata.type`), so they're surfaced raw rather than coerced.
 */
export const ClaudeMemoryFileSchema = z.object({
  /** File name within the memory dir (e.g. "MEMORY.md", "my-fact.md"). */
  file: z.string(),
  /** Frontmatter `name`, else the file name without `.md`. */
  name: z.string(),
  description: z.string(),
  /** Frontmatter `type` / `metadata.type` when present. */
  type: z.string().optional(),
  /** The markdown body (frontmatter stripped). */
  body: z.string(),
  /** The whole file as it is on disk — what the editor edits. */
  content: z.string(),
  /** True for the `MEMORY.md` index Claude Code loads into every session. */
  isIndex: z.boolean(),
  updatedAt: z.number().optional(),
});
export type ClaudeMemoryFile = z.infer<typeof ClaudeMemoryFileSchema>;

export const ClaudeMemoryListingSchema = z.object({
  /** The directory Claude Code reads for this project's repo path. */
  dir: z.string(),
  exists: z.boolean(),
  /** Index first, then name-sorted. */
  files: z.array(ClaudeMemoryFileSchema),
});
export type ClaudeMemoryListing = z.infer<typeof ClaudeMemoryListingSchema>;
