/** What an agent is told before it starts: memory, skills and instructions, house rules. */
import type {
  AuthoredItem,
  AuthoredKind,
  AuthoredScope,
  ProjectMemory,
  MemoryType,
  HouseRules,
  HouseRulesFile,
  HouseRulesScope,
  ProjectAgentContext,
  ClaudeMemoryFile,
  ClaudeMemoryListing,
} from "@dispatch/shared";
import {
  AuthoredItemSchema,
  ClaudeMemoryFileSchema,
  ClaudeMemoryListingSchema,
  HouseRulesFileSchema,
  HouseRulesSchema,
  ProjectMemorySchema,
} from "@dispatch/shared";
import { get, post, put, del, route } from "./http.js";

/** One authored item's editable content. A skill's frontmatter is split out. */
export interface AuthoredBody {
  scope: AuthoredScope;
  path: string;
  description?: string;
  body: string;
}

/* per-project agent memory (durable, cross-chat facts) */
export const memory = {
  list: (projectId: string) =>
    get<ProjectMemory[]>(route`/api/projects/${projectId}/memory`, ProjectMemorySchema.array()),
  get: (projectId: string, name: string) =>
    get<ProjectMemory>(
      route`/api/projects/${projectId}/memory/${encodeURIComponent(name)}`,
      ProjectMemorySchema,
    ),
  create: (
    projectId: string,
    body: { name: string; description: string; type: MemoryType; body: string },
  ) => post<ProjectMemory>(route`/api/projects/${projectId}/memory`, body, ProjectMemorySchema),
  update: (
    projectId: string,
    name: string,
    body: { description: string; type: MemoryType; body: string },
  ) =>
    put<ProjectMemory>(
      route`/api/projects/${projectId}/memory/${encodeURIComponent(name)}`,
      body,
      ProjectMemorySchema,
    ),
  remove: (projectId: string, name: string) =>
    del<void>(`/api/projects/${projectId}/memory/${encodeURIComponent(name)}`),
};

/**
 * App-level skills, personas and instructions (routes/authored.ts). Lists
 * every scope above `project`; only `global` is writable.
 */
export const authored = {
  list: (kind: AuthoredKind) => get<AuthoredItem[]>(route`/api/authored/${kind}`, AuthoredItemSchema.array()),
  read: (kind: AuthoredKind, scope: AuthoredScope, name: string) =>
    get<AuthoredBody>(`/api/authored/${kind}/${scope}/${encodeURIComponent(name)}`),
  save: (kind: AuthoredKind, name: string, body: { body: string; description?: string }) =>
    put<AuthoredItem>(route`/api/authored/${kind}/${encodeURIComponent(name)}`, body, AuthoredItemSchema),
  /** Copy a shipped/plugin item (whole directory, for a skill) into global. 409 if one exists. */
  customize: (kind: AuthoredKind, name: string, from: { scope: AuthoredScope; plugin?: string }) =>
    post<AuthoredItem>(route`/api/authored/${kind}/${encodeURIComponent(name)}/customize`, {
      from: from.scope,
      plugin: from.plugin,
    }, AuthoredItemSchema),
  remove: (kind: AuthoredKind, name: string) =>
    del<void>(`/api/authored/${kind}/${encodeURIComponent(name)}`),
};

/* house rules — the human-owned, size-capped block every session gets */
export const houseRules = {
  get: (projectId?: string) =>
    get<HouseRules>(
      `/api/house-rules${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      HouseRulesSchema,
    ),
  save: (scope: HouseRulesScope, text: string, projectId?: string) =>
    put<HouseRulesFile>(route`/api/house-rules/${scope}`, { text, projectId }, HouseRulesFileSchema),
  /**
   * This repo's `agentContext:` block, written whole. `null` removes it, so
   * the project goes back to inheriting every app-level value.
   *
   * Not part of the settings PUT: that endpoint is the APP's settings, and
   * this lands in the project's `project.yaml` where it can be committed.
   */
  saveProjectContext: (projectId: string, block: ProjectAgentContext | null) =>
    put<{ manifestPath?: string }>(`/api/projects/${projectId}/config/agent-context`, block),
};

/* Claude Code's own auto-memory dir for a project's repo */
export const claudeMemory = {
  list: (projectId: string) =>
    get<ClaudeMemoryListing>(route`/api/projects/${projectId}/claude-memory`, ClaudeMemoryListingSchema),
  update: (projectId: string, file: string, content: string) =>
    put<ClaudeMemoryFile>(
      route`/api/projects/${projectId}/claude-memory/${encodeURIComponent(file)}`,
      { content },
      ClaudeMemoryFileSchema,
    ),
  remove: (projectId: string, file: string) =>
    del<void>(`/api/projects/${projectId}/claude-memory/${encodeURIComponent(file)}`),
};
