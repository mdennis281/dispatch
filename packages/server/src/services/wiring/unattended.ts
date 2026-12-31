/**
 * What starts turns with nobody at the keyboard: new issues, schedules, and
 * messages queued for later. What the first two start is in unattended-chats.ts,
 * and they run only in the installed app.
 */
import type { Chat } from "@dispatch/shared";
import type { CreateChatInput } from "../chat-creation.js";
import { ChatWakes } from "../chat-wakes.js";
import type { ServiceOverrides, Services } from "../container.js";
import { IssueWatcher } from "../issue-watcher.js";
import { ScheduleRunner } from "../schedule-runner.js";
import { spawnIssueChat, spawnScheduledRun, type LaunchTask } from "../unattended-chats.js";

export type UnattendedWiringDeps = Pick<Services, "store" | "bus" | "projectConfig" | "issues" | "release" | "broker"> & {
  overrides: Pick<ServiceOverrides, "issueWatcher" | "scheduleRunner">;
  createChat: (input: CreateChatInput) => Promise<Chat>;
  ensureSession: (chatId: string) => Promise<unknown>;
  launchTask: LaunchTask;
};

export function wireUnattended(
  { store, bus, projectConfig, issues, release, broker, overrides, createChat, ensureSession, launchTask }: UnattendedWiringDeps,
): Pick<Services, "issueWatcher" | "scheduleRunner" | "chatWakes"> {
  const issueWatcher =
    overrides.issueWatcher ??
    new IssueWatcher({
      store,
      bus,
      configFor: (projectId) => projectConfig.getIssues(projectId),
      trackerFor: (projectId) => issues.forProject(projectId),
      chatExists: async (chatId) => !!(await store.getChat(chatId)), // strict: a reject keeps the claim
      // Only the INSTALLED app polls. Stable and dev share config/ (both would
      // see a project enrolled) but not data/ (neither sees the other's
      // claims), so a dev checkout polling too would race stable for every
      // issue. `release.supported` is "this payload came from a release", which
      // is exactly the installed/dev line. The env var is the escape hatch for
      // exercising the watcher from a checkout on purpose.
      active: () => {
        const forced = process.env.DISPATCH_ISSUE_WATCHER;
        if (forced === "1" || forced === "true") return true;
        if (forced === "0" || forced === "false") return false;
        return release.supported;
      },
      spawn: (input) => spawnIssueChat({ launchTask }, input),
    });
  const scheduleRunner =
    overrides.scheduleRunner ??
    new ScheduleRunner({
      store,
      schedulesFor: (projectId) => projectConfig.getSchedules(projectId),
      // Same line as the issue watcher, for the same reason: stable and dev
      // load the same `.dispatch/schedules/` but keep separate run state, so a
      // dev checkout firing too would run every schedule twice. The env var is
      // the escape hatch for exercising the timer from a checkout on purpose.
      active: () => {
        const forced = process.env.DISPATCH_SCHEDULES;
        if (forced === "1" || forced === "true") return true;
        if (forced === "0" || forced === "false") return false;
        return release.supported;
      },
      spawn: (input) => spawnScheduledRun({ broker, createChat, ensureSession }, input),
    });
  const chatWakes = new ChatWakes({
    store,
    bus,
    getStatus: (chatId) => broker.getStatus(chatId),
    send: async (chatId, text, opts) => {
      await ensureSession(chatId);
      // `queue` for a turn that opened since the status was read.
      await broker.sendMessage(chatId, text, { ...opts, sendMode: "queue", keepPendingQuestions: true });
    },
  });
  return { issueWatcher, scheduleRunner, chatWakes };
}
