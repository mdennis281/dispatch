/**
 * The stores, and what fills them, under one import path. This file only
 * re-exports, except for the offline fixture at the bottom.
 *
 *   serverEvents.ts     an event from the server, to the stores it changes
 *   hydrate.ts          everything, each time the socket opens
 *   liveData.ts         follows the open chat and project, and calls the two below
 *   transcriptLoads.ts  a chat's rows
 *   projectLoads.ts     worktrees, PRs, runs, memories, diffs
 *   liveSession.ts      open cards and lifted guards
 *
 * A module in this directory imports the others directly and never this file,
 * which would be a cycle.
 */
import { useProjects } from "./projects.js";
import { useChats } from "./chats.js";
import { useMessages } from "./messages.js";
import { useAttention } from "./attention.js";
import { useRunners } from "./runners.js";
import { usePanels } from "./panels.js";
import { usePrs } from "./prs.js";
import {
  MOCK_PROJECTS,
  MOCK_AGENTS,
  MOCK_MODES,
  MOCK_CHATS,
  MOCK_MESSAGES,
  MOCK_ATTENTION,
  MOCK_RUNNERS,
  MOCK_RUNNER_LOGS,
  MOCK_WORKTREES,
  MOCK_WORKTREE_DIFF,
  MOCK_PRS,
  MOCK_PR_RECORDS,
  MOCK_WORKFLOW_RUNS,
} from "../lib/mock.js";

export { useConnection } from "./connection.js";
export type { ConnState } from "./connection.js";
export { useProjects, useActiveProject } from "./projects.js";
export { useChats, useProjectChats } from "./chats.js";
export { useMessages, useChatMessages, useChatPage, useStreamRows } from "./messages.js";
export type { StreamRow, ChatPage } from "./messages.js";
export { useAttention } from "./attention.js";
export { useRunners } from "./runners.js";
export { useTerminals } from "./terminals.js";
export { usePanels } from "./panels.js";
export { usePrs, useAllPrs, selectPrs } from "./prs.js";
export { useMemory, useProjectMemories } from "./memory.js";
export { useGit, useGitChangeCount, changeCount } from "./git.js";
export type { GitSelection, GitTab } from "./git.js";
export { useCheckpoints, useHasCheckpoint } from "./checkpoints.js";
export { useNotices } from "./notices.js";
export type { Toast, NoticeLevel } from "./notices.js";
export { useUsage } from "./usage.js";
export { useSubscriptions } from "./subscriptions.js";
export { useUpdate } from "./update.js";
export { useRestartResume } from "./restartResume.js";
export { useModels } from "./models.js";
export { useSettings } from "./settings.js";
export { useHarnesses } from "./harnesses.js";
export { useTheme, watchSystemTheme } from "./theme.js";
export type { ThemePref, ResolvedTheme } from "./theme.js";

export { applyServerEvent } from "./serverEvents.js";
export { hydrateFromServer, hydrateUntilLanded } from "./hydrate.js";
export { startLiveData, stopLiveData } from "./liveData.js";
export {
  TRANSCRIPT_PAGE_SIZE,
  ensureChatMessages,
  hydrateFullRows,
  hydrateToolCall,
  loadOlderMessages,
  reloadChatMessages,
} from "./transcriptLoads.js";
export { loadProjectMemory, loadProjectPanels, loadWorktreeDiff } from "./projectLoads.js";
export { loadExemptions, restorePendingPermissions } from "./liveSession.js";

/** Seed all stores from the offline fixture (call once at boot). */
export function hydrateFromMock(): void {
  useProjects.getState().hydrate({
    projects: MOCK_PROJECTS,
    agents: MOCK_AGENTS,
    modes: MOCK_MODES,
  });
  useChats.getState().hydrate(MOCK_CHATS);
  // The REGISTRY rows, not the panel's `PRInfo`. The sidebar's tree joins a
  // reviewer chat to its parent through `reviewOf` -> `PrRecord.chatId`, so
  // without this the fixture's reviewers sit at the top level and the nesting
  // looks broken in exactly the shell it exists to be designed in.
  usePrs.getState().hydrate(MOCK_PR_RECORDS);
  useMessages.getState().hydrate(MOCK_MESSAGES);
  useAttention.getState().hydrate(MOCK_ATTENTION);
  useRunners.getState().hydrate(MOCK_RUNNERS, MOCK_RUNNER_LOGS);
  usePanels.getState().hydrate({
    worktrees: MOCK_WORKTREES,
    diffs: MOCK_WORKTREE_DIFF,
    prs: MOCK_PRS,
    workflowRuns: MOCK_WORKFLOW_RUNS,
  });
}
