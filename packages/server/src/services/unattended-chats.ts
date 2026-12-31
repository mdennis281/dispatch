/**
 * The chats Dispatch starts by itself: a reviewer for a PR, one for a batch of
 * new issues, and a scheduled run. Each watcher decides WHEN; what gets started,
 * and with which settings, is decided here.
 */
import { composeMessageText, SCHEDULE_RUN_PURPOSE, type Chat } from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { launchAgentTask } from "./agent-tasks.js";
import type { CreateChatInput } from "./chat-creation.js";
import type { IssueWatcherSpawn } from "./issue-watcher.js";
import type { PrReviewAgentHooks } from "./pr-review-watcher.js";
import { scheduleRunParts, scheduleRunTitle, type ScheduleSpawn } from "./schedule-runner.js";
import type { SessionBroker } from "./session-broker.js";
import { logger } from "../log.js";

const log = logger("services");

/** `launchAgentTask`, with the container already bound. */
export type LaunchTask = (input: Parameters<typeof launchAgentTask>[1]) => ReturnType<typeof launchAgentTask>;

/** Start Dispatch's own reviewer on a PR. Null = it could not be launched. */
export async function spawnReviewer(
  { store, launchTask }: { store: Pick<Store, "projectOrNull">; launchTask: LaunchTask },
  { projectId, repo, number, round, policy }: Parameters<PrReviewAgentHooks["spawn"]>[0],
): Promise<{ chatId: string } | null> {
  // The project's OWN effort pin, not `policy.effort`: the resolved value
  // is never empty (it bottoms out at the profile's "high"), so passing it
  // would shadow the app's per-provider reviewer default every time.
  // Unpinned, `launchAgentTask` walks provider default → task default.
  const project = await store.projectOrNull(projectId);
  const out = await launchTask({
    projectId,
    taskId: "pr:review",
    // `?? undefined`: the field is nullable on the wire (null = "clear
    // this pin"), and both spellings mean the same thing here — let
    // `launchAgentTask` walk provider default → task default.
    effort: project?.workflow?.pr?.reviewAgent?.effort ?? undefined,
    harness: policy.harness,
    model: policy.model,
    agentId: policy.agentId,
    params: {
      repo,
      number,
      round,
      maxRounds: policy.maxRounds,
      post: policy.post,
      // The reviewer may block. Which verdicts it can actually reach is
      // GitHub's call in the end — it refuses REQUEST_CHANGES on your
      // own PR — and `submitReview` reports the downgrade rather than
      // hiding it.
      blocking: true,
      houseRules: policy.instructions,
    },
  }).catch(log.fallback(null, "reviewer chat could not be launched; its round is spent", { projectId, repo, number }, { level: "error" }));
  return out ? { chatId: out.chat.id } : null;
}

/** Start the one chat that handles a poll's batch of new issues. Null = it could not be launched. */
export async function spawnIssueChat(
  { launchTask }: { launchTask: LaunchTask },
  { projectId, issues: batch, policy, sourceLabel }: IssueWatcherSpawn,
): Promise<{ chatId: string } | null> {
  const out = await launchTask({
    projectId,
    taskId: "issue:handle",
    effort: policy.effort,
    harness: policy.harness,
    model: policy.model,
    agentId: policy.agentId,
    personaId: policy.personaId,
    params: {
      issues: batch,
      mode: policy.mode,
      sourceLabel,
      claimLabel: policy.claimLabel,
      houseRules: policy.instructions,
    },
  }).catch(log.fallback(null, "issue chat could not be launched", { projectId, issues: batch.map((i) => i.number) }, { level: "error" }));
  return out ? { chatId: out.chat.id } : null;
}

/** Start a schedule's next run: a fresh chat, or the next turn of the one it continues. Throws when it cannot; the runner records why. */
export async function spawnScheduledRun(
  { broker, createChat, ensureSession }: {
    broker: Pick<SessionBroker, "sendMessage">;
    createChat: (input: CreateChatInput) => Promise<Chat>;
    ensureSession: (chatId: string) => Promise<unknown>;
  },
  input: ScheduleSpawn,
): Promise<{ chatId: string }> {
  const { schedule } = input;
  const parts = scheduleRunParts(input);
  if (input.continueChatId) {
    // The chat keeps the settings it has: somebody may have changed them there
    // since, and the schedule's pins were applied when it was created.
    await ensureSession(input.continueChatId);
    await broker.sendMessage(input.continueChatId, composeMessageText(parts), {
      parts,
      // Only "Run now" can find it mid-turn. It waits, and doesn't dismiss a
      // question the last run left for the human.
      sendMode: "queue",
      keepPendingQuestions: true,
    });
    return { chatId: input.continueChatId };
  }
  // Pins only what the schedule actually names — anything passed to
  // createChat is frozen onto the chat and beats the project defaults
  // (see CreateChatInput), so an unset model must stay unset here.
  const chat = await createChat({
    projectId: input.projectId,
    title: scheduleRunTitle(schedule, Date.now()),
    personaId: schedule.personaId,
    model: schedule.model,
    effort: schedule.effort,
    harness: schedule.harness,
    modeId: schedule.modeId,
    purpose: { kind: SCHEDULE_RUN_PURPOSE, label: `Scheduled: ${schedule.name}` },
    scheduleId: schedule.id,
  });
  await ensureSession(chat.id);
  await broker.sendMessage(chat.id, composeMessageText(parts), { parts });
  return { chatId: chat.id };
}
