/**
 * A project (one git repo) and the subApps inside it.
 */
import * as z from "zod";
import {
  McpServerConfigSchema,
  ShellTranscriptFilterSchema,
  ProjectConfigLocationSchema,
} from "../common.js";
import { WorkflowConfigSchema } from "../workflow.js";
import { SidebarLayoutSchema } from "../sidebar-layout.js";

/** A runnable app inside a project repo (game, metrics-server, studio-director…). */
export const SubAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Path relative to the repo root (or worktree root). */
  path: z.string(),
  install: z.string().optional(),
  dev: z.string().optional(),
  build: z.string().optional(),
  test: z.string().optional(),
  /** Ports the app binds; used for per-worktree offset allocation. */
  ports: z.array(z.number().int()).optional(),
  /**
   * Extra env for the dev process, with `{port}` / `{portN}` placeholders
   * substituted from the allocated ports (`{port}` = primary, `{port2}` =
   * second, …). This is how a tool that ignores the injected `PORT` gets its
   * port — e.g. Vite reads `CLIENT_PORT`, so `env: { CLIENT_PORT: "{port}" }`.
   * The `dev`/`build`/`test` command strings accept the same placeholders.
   */
  env: z.record(z.string(), z.string()).optional(),
  /** One-click URL template, e.g. "http://localhost:{port}". */
  url: z.string().optional(),
  /** Path to a docker-compose file to `docker compose up` instead of a process. */
  dockerCompose: z.string().optional(),
});
export type SubApp = z.infer<typeof SubAppSchema>;

/** A project = one git repo with many subApps. */
export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Absolute path to the repo working copy. */
  repoPath: z.string(),
  /** Directory under which per-task worktrees are created. */
  worktreeRoot: z.string(),
  /** Custom worktree command (Hivebreak → "pnpm worktree"). */
  worktreeCmd: z.string().optional(),
  /** Custom ship command (Hivebreak → "pnpm ship"). */
  shipCmd: z.string().optional(),
  /**
   * How change ships in this repo (see {@link WorkflowConfigSchema}). Absent →
   * inferred from `shipCmd` for back-compat; resolve it with `resolveWorkflow`
   * rather than reading this field directly.
   */
  workflow: WorkflowConfigSchema.optional(),
  /** Transcript-shell categories shown for this project; unset inherits the app. */
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /**
   * This project's sidebar layout; unset uses the app's. A copy of the manifest's
   * `sidebar`, on the row because the row is there at first paint and the loaded
   * config is not: read from there, the app's layout would flash first.
   */
  sidebar: SidebarLayoutSchema.optional(),
  /** MCP servers passed through to every session in this project. */
  mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
  // `harness` used to live here. It moved to the manifest as `defaults.harness`
  // (see `ManifestDefaultsSchema`) and is read from the loaded project config
  // only. Deliberately NOT kept as an optional key: an old row still parses —
  // `z.object` strips keys it doesn't declare — while a reader of
  // `project.harness` fails to compile instead of silently reading a value that
  // no longer means anything.
  subApps: z.array(SubAppSchema).default([]),
  /** Default branch for diff-vs-base / PR base (default "main"). */
  defaultBranch: z.string().optional(),
  /**
   * Where THIS project's config dir lives, overriding both the repo's own
   * evidence and the app-wide default (see {@link ProjectConfigLocationSchema}
   * and `resolveConfigDir`).
   *
   * Optional, and the absence is load-bearing twice over: an untouched project
   * record round-trips byte-identical, and "unset" is what lets a repo with a
   * committed `.dispatch/` keep it without anyone having to write that down.
   * Setting it is the ONLY way to move a project off a config dir it already
   * has — in either direction.
   */
  configLocation: ProjectConfigLocationSchema.optional(),
  createdAt: z.number().int(),
});
export type Project = z.infer<typeof ProjectSchema>;
