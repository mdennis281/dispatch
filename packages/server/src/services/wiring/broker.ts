/**
 * What a session reaches through its broker that is built around the broker, and
 * so cannot be one of its constructor arguments.
 */
import type { Chat } from "@dispatch/shared";
import { logger } from "../../log.js";
import { createAgentResources } from "../agent-resources.js";
import type { ChatCompletionNotices } from "../chat-completion-notice.js";
import type { CreateChatInput } from "../chat-creation.js";
import { spawnChat } from "../chat-spawn.js";
import type { ChatWakes } from "../chat-wakes.js";
import type { Services } from "../container.js";
import { armPrWatch, nudgeRequestedReview } from "../pr-review-hooks.js";
import { createScheduleEditor } from "../schedule-editor.js";

const log = logger("services");

export type BrokerAttachDeps = Pick<
  Services,
  "store" | "broker" | "resume" | "prRegistry" | "prReviewWatcher" | "chatMessenger" | "plugins" | "browserPreview"
  | "projectConfig" | "scheduleRunner" | "processTracker" | "resources" | "resourceHistory" | "chatProcesses"
> & {
  chatCompletionNotices: ChatCompletionNotices;
  chatWakes: ChatWakes;
  createChat: (input: CreateChatInput) => Promise<Chat>;
  ensureSession: (chatId: string) => Promise<unknown>;
};

export function attachToBroker(
  {
    store, broker, resume, prRegistry, prReviewWatcher, chatMessenger, plugins, browserPreview,
    projectConfig, scheduleRunner, processTracker, resources, resourceHistory, chatProcesses, chatCompletionNotices, chatWakes, createChat, ensureSession,
  }: BrokerAttachDeps,
): void {
  broker.attach({
    onTurnError: (chatId, reason, hit) => {
      void resume.onTurnError(chatId, reason, hit).catch(log.swallow("auto-resume arm failed", { chatId }));
    },
    armPrWatch: (chatId, ref) => armPrWatch({ store, prRegistry, prReviewWatcher }, chatId, ref),
    onReviewRequested: (chatId, repo, number) =>
      nudgeRequestedReview({ store, prReviewWatcher }, chatId, repo, number),
    messenger: chatMessenger,
    wakes: chatWakes,
    schedules: createScheduleEditor({ store, projectConfig, scheduleRunner }),
    resources: createAgentResources({ store, processTracker, resources, resourceHistory, chatProcesses }),
    // Read live, so a toggle in Settings takes effect on the next session
    // without a restart.
    plugins,
    // What `request_browser_takeover` checks before it puts a card up: a card
    // for a browser nobody can open is a card the human can only dismiss.
    browserPreviewStatus: (chatId) => browserPreview.status(chatId),
    spawnChat: (input) =>
      spawnChat({ store, broker, chatCompletionNotices, createChat, ensureSession }, input),
  });
}
