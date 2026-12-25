/**
 * The typed REST client for the @dispatch/server API (everything under /api),
 * speaking the @dispatch/shared domain types. This file only composes it: the
 * calls live in `lib/api/`, one module per domain, because every feature used to
 * add its own here and parallel branches kept colliding in one 2,000-line file.
 *
 * To add a call, put it in its domain's module. A new group also goes in `api`
 * below, and a new exported type in the re-exports, so the rest of the client
 * keeps importing from `lib/api` alone (tests mock that one path).
 *
 * Pass the response's schema when `@dispatch/shared` has one, and build a path
 * with a parameter in it with `route`: a mismatch is then reported (api/check.ts).
 */
import { chats, commands } from "./api/chats.js";
import { projects, projectConfig, schedules, tasks } from "./api/projects.js";
import { personas, agents, modes, models, harnesses, subscriptions } from "./api/agents.js";
import { memory, authored, houseRules, claudeMemory } from "./api/knowledge.js";
import { setup, settings } from "./api/settings.js";
import { files, fs } from "./api/files.js";
import { worktrees, git } from "./api/git.js";
import { prs, github, ci, issues, reviewer } from "./api/github.js";
import { runners, processes, terminals, resources } from "./api/processes.js";
import { attention, webhooks, push } from "./api/notifications.js";
import { plugins, pluginCatalogs, mcp } from "./api/plugins.js";
import { sshKeys, secrets } from "./api/secrets.js";
import { shutdown, restart, update, scheduler, restartResume, debugTrace } from "./api/server.js";
import { home, usage, metrics, growth } from "./api/metrics.js";
import { logs } from "./api/logs.js";

export { ApiError } from "./apiError.js";
export { request } from "./api/http.js";
export type { ChatTriState, ChatPatch, UploadAssetBody } from "./api/chats.js";
export { assetUrl, fsAssetUrl } from "./api/chats.js";
export type { ProjectDefaultsPatch } from "./api/projects.js";
export type { HarnessInfo } from "./api/agents.js";
export type { AuthoredBody } from "./api/knowledge.js";
export type { AppSettings, AppSettingsDefaults } from "./api/settings.js";
export type { IndexedFile, FileSearchResult, PathProbe } from "./api/files.js";
export type {
  ServerFileDiff,
  ServerWorktreeDiff,
  WorktreeFileContent,
  WorktreeImageContent,
} from "./api/git.js";
export { gitFileRawUrl } from "./api/git.js";
export type { ProjectProcess, KillResult } from "./api/processes.js";
export type { UsageTarget } from "./api/metrics.js";
export type { LogQuery, LogPageResponse } from "./api/logs.js";

/** The typed REST surface, grouped by resource. */
export const api = {
  personas,
  schedules,
  projects,
  chats,
  agents,
  modes,
  models,
  harnesses,
  subscriptions,
  projectConfig,
  tasks,
  commands,
  memory,
  authored,
  houseRules,
  claudeMemory,
  mcp,
  attention,
  webhooks,
  push,
  runners,
  processes,
  terminals,
  prs,
  files,
  fs,
  worktrees,
  git,
  github,
  ci,
  setup,
  plugins,
  pluginCatalogs,
  settings,
  issues,
  sshKeys,
  secrets,
  reviewer,
  shutdown,
  restart,
  update,
  scheduler,
  restartResume,
  debugTrace,
  home,
  usage,
  metrics,
  resources,
  growth,
  logs,
};

export type Api = typeof api;
