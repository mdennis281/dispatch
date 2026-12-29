/**
 * dispatchClientAction — the single inbound-action router.
 *
 * Every `WsClientAction` (from the WS socket) and the REST action endpoints
 * funnel through here so there is exactly one place mapping a wire action to the
 * right service call. It is deliberately socket-agnostic: it takes the action +
 * the service container, performs the side effect, and lets the services publish
 * their own bus events (which the WS layer fans back out). Failures are caught
 * and surfaced as an `error` bus event rather than throwing into the socket.
 *
 * What the REST routes and services do the same way lives in services: a GitHub
 * action in gh-actions.ts, creating a chat and binding its session in
 * chat-creation.ts.
 */
import {
  composeMessageText,
  type WsClientAction,
  type ImageRef,
  type WorktreeInfo,
} from "@dispatch/shared";
import { createChat, ensureSession } from "../services/chat-creation.js";
import { resolveProject, runGhAction } from "../services/gh-actions.js";
import type { Services } from "../services/container.js";
import type { PermissionActor } from "../services/session-broker.js";
import { ProviderUnavailableError } from "../harness/index.js";
import { logger } from "../log.js";

/* ----------------------------------------------------------------- helpers */

function emitError(
  services: Services,
  message: string,
  detail?: string,
  chatId?: string,
  code?: string,
): void {
  services.bus.publish({ type: "error", chatId, message, detail, ...(code ? { code } : {}) });
}

/**
 * Composer sends already taken, per server instance: `chatId:clientId` →
 * whether it has finished. A Retry re-sends under the same id after a socket
 * drop left the client unsure whether the first attempt arrived; when it did,
 * delivering it again would hand the agent the same message twice. Bounded —
 * a retry follows its original within seconds, not thousands of sends later.
 */
const seenSends = new WeakMap<Services, Map<string, "running" | "done">>();
const SEEN_SENDS_MAX = 512;

function sendsSeen(services: Services): Map<string, "running" | "done"> {
  let m = seenSends.get(services);
  if (!m) seenSends.set(services, (m = new Map()));
  return m;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Republish a worktree with its `chatId` tag cleared so the (per-chat) worktrees
 * panel drops it from `chatId` after a `detach-worktree`. The panel matches a
 * runtime worktree to a chat by EITHER the chat's `worktrees[]` OR the worktree's
 * own `chatId` tag; the detach clears the former, this clears the latter. We emit
 * a minimal, tag-less record (branch derived from the path, which is the branch
 * with `/`→`-`) rather than shelling out to git per click — the card is leaving
 * this chat, so only the now-empty attribution matters; the next detector
 * reconcile / diff load refreshes any remaining detail.
 */
function clearWorktreeAttribution(
  services: Services,
  worktreePath: string,
): void {
  const branch =
    worktreePath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? worktreePath;
  const worktree: WorktreeInfo = { path: worktreePath, branch };
  services.bus.publish({ type: "worktree-update", worktree });
}

/* ---------------------------------------------------------------- dispatch */

/**
 * Route one inbound client action to the services. Never throws — any failure is
 * caught and published as an `error` event tagged with the action's chatId.
 *
 * `ping` and `connection-lost` are excluded from the parameter type rather than
 * given a dead `case` here: they are about the socket itself and handled there
 * (see routes/ws.ts). Excluding them keeps the exhaustive switch
 * below meaningful — if the socket layer ever stops intercepting it, this stops
 * compiling instead of silently swallowing every heartbeat.
 */
export async function dispatchClientAction(
  services: Services,
  action: Exclude<WsClientAction, { type: "ping" | "connection-lost" }>,
  /**
   * Who is on the other end of the socket. Read by exactly one case today:
   * a PLUGIN approval card is the owner's alone to answer, and this is the
   * only place an answer arrives with an identity attached. Absent means
   * "unknown", which that case treats as not the owner.
   */
  actor?: PermissionActor,
): Promise<void> {
  const { broker, worktrees, runner, store } = services;
  const chatId = "chatId" in action ? action.chatId : undefined;
  try {
    switch (action.type) {
      case "create-chat":
        await createChat(services, action);
        return;

      case "subscribe":
      case "unsubscribe":
        // Socket-scoped; the WS layer broadcasts every event, so these are
        // acknowledged no-ops at the service layer.
        return;

      case "send-message": {
        const seen = sendsSeen(services);
        const { clientId } = action;
        const key = clientId ? `${action.chatId}:${clientId}` : undefined;
        if (key && clientId) {
          const prior = seen.get(key);
          // Still running: the original's own row/ack will settle the ghost.
          if (prior === "running") return;
          if (prior === "done") {
            services.bus.publish({ type: "send-ack", chatId: action.chatId, clientId });
            return;
          }
          seen.set(key, "running");
          while (seen.size > SEEN_SENDS_MAX) seen.delete(seen.keys().next().value!);
        }
        try {
          await ensureSession(services, action.chatId);
          await broker.sendMessage(
            action.chatId,
            action.text ?? (action.parts ? composeMessageText(action.parts) : ""),
            {
              priority: action.priority,
              images: action.images as ImageRef[] | undefined,
              parts: action.parts,
              effort: action.effort,
              sendMode: action.sendMode,
              clientId: action.clientId,
            },
          );
        } catch (err) {
          // Settle the sender's ghost as FAILED, then let the shared handler
          // below toast it as before. The composer cleared its box on Send, so
          // without this the ghost is the only copy of the text and would sit
          // there "sending" forever.
          if (key) seen.delete(key); // a failed send may be retried for real
          if (clientId) {
            services.bus.publish({
              type: "send-ack",
              chatId: action.chatId,
              clientId,
              error: errText(err),
            });
          }
          throw err;
        }
        if (key) seen.set(key, "done");
        // After the row (which settles the ghost by itself) — this is for the
        // send that wrote none: one parked behind a live turn by `queue` or
        // `interrupt`, which now shows as the composer's "waiting" chip instead.
        if (clientId) {
          services.bus.publish({ type: "send-ack", chatId: action.chatId, clientId });
        }
        return;
      }

      case "steer":
        await ensureSession(services, action.chatId);
        await broker.sendMessage(action.chatId, action.text, {
          priority: action.priority ?? "next",
        });
        return;

      case "answer-permission": {
        // Before the generic resolver, which refuses these cards outright: a
        // plugin's approval is answered only with the actor attached, and an
        // edited input or "always allow" means nothing for it, so neither is
        // passed on.
        if (broker.isPluginApproval(action.requestId)) {
          const r = broker.answerPluginApproval(action.requestId, action.decision, actor);
          if (!r.ok) emitError(services, r.message, action.requestId, action.chatId);
          return;
        }
        const ok = broker.resolvePermission(action.requestId, {
          decision: action.decision,
          updatedInput: action.updatedInput,
          message: action.message,
          remember: action.remember,
        }, { human: true });
        if (!ok) {
          emitError(
            services,
            "no pending permission for that request",
            action.requestId,
            action.chatId,
          );
        }
        return;
      }

      case "answer-question": {
        // AskUserQuestion rides the permission channel; the broker feeds the
        // chosen answer back to the model as the tool's ALLOW result (with the
        // answer merged into the tool input as `answers`), not a raw input swap.
        const refused = broker.answerRefusal(action.requestId, actor);
        if (refused) {
          emitError(services, refused, action.requestId, action.chatId);
          return;
        }
        const ok = broker.answerQuestion(
          action.requestId,
          {
            optionId: action.optionId,
            answer: action.answer,
            notes: action.notes,
            images: action.images,
            answers: action.answers,
          },
          actor,
        );
        if (!ok) {
          emitError(
            services,
            "no pending question for that request",
            action.requestId,
            action.chatId,
          );
        }
        return;
      }

      case "question-activity":
        // Best-effort heartbeat. Native harness questions have no configured
        // timer, while manager questions reset theirs on every interaction.
        broker.touchQuestion(action.chatId, action.requestId);
        return;

      case "decline-question": {
        // Decline resolves the AskUserQuestion as a DENY, so the model sees the
        // user chose not to answer rather than a fabricated selection.
        const ok = broker.declineQuestion(action.requestId);
        if (!ok) {
          emitError(
            services,
            "no pending question for that request",
            action.requestId,
            action.chatId,
          );
        }
        return;
      }

      case "set-mode":
        await ensureSession(services, action.chatId);
        await broker.setMode(action.chatId, action.modeId);
        return;

      case "set-effort":
        await ensureSession(services, action.chatId);
        await broker.setEffort(action.chatId, action.effort);
        return;

      case "set-agent":
        await ensureSession(services, action.chatId);
        await broker.setAgent(action.chatId, action.agentId);
        return;

      case "set-model":
        await ensureSession(services, action.chatId);
        await broker.setModel(action.chatId, action.model);
        return;

      case "set-harness":
        await broker.setHarness(action.chatId, action.harness);
        return;

      case "set-subscription":
        await broker.setSubscription(action.chatId, action.subscriptionId);
        return;

      case "regenerate-title":
        // Best-effort + async: don't block the socket on a title round-trip.
        // `void` escapes this function's try/catch, so it needs its own handler —
        // without one a failed regenerate was an unhandled rejection, i.e. fatal.
        void services.title.regenerate(action.chatId)
          .catch(logger("titles").swallow("title regeneration failed", { chatId: action.chatId }));
        return;

      case "set-title": {
        // Explicit rename: persist the new title on the chat record and fan out
        // `chat-update` so every connected client re-titles it in place.
        const chat = await store.getChat(action.chatId);
        if (!chat) throw new Error(`chat "${action.chatId}" not found`);
        const title = action.title.trim() || "Untitled chat";
        if (title === chat.title) return;
        const saved = await store.saveChat({ ...chat, title, updatedAt: Date.now() });
        services.bus.publish({ type: "chat-update", chat: saved });
        return;
      }

      case "interrupt":
        await broker.interrupt(action.chatId);
        return;

      case "compact-context":
        await ensureSession(services, action.chatId);
        await broker.compact(action.chatId, action.focus);
        return;

      case "clear-context":
        await ensureSession(services, action.chatId);
        broker.clearContext(action.chatId);
        return;

      case "clear-error":
        // `ensureSession` rather than a bare store patch: a chat that errored
        // BEFORE this server started has no live session, and `resume` is what
        // reconciles its stale record into the `error` the clear then lifts.
        await ensureSession(services, action.chatId);
        broker.clearError(action.chatId);
        return;

      case "rollback": {
        const cp = await store.getCheckpoint(action.chatId, action.messageId);
        if (!cp) {
          services.bus.publish({
            type: "notice",
            chatId: action.chatId,
            level: "warn",
            text: "No checkpoint recorded for that message — nothing to roll back.",
          });
          return;
        }
        const res = await services.checkpoints.rollback(
          action.chatId,
          action.messageId,
        );
        if (res.sessionMessageUuid) {
          await broker.fork(action.chatId, res.sessionMessageUuid);
        }
        services.bus.publish({
          type: "notice",
          chatId: action.chatId,
          level: "info",
          text: `Rolled back to ${action.messageId} (${res.removed.length} file(s) reverted).`,
        });
        return;
      }

      case "start-runner": {
        const project = await resolveProject(services, action);
        const subApp = project.subApps.find((s) => s.id === action.subAppId);
        if (!subApp) {
          throw new Error(
            `subApp "${action.subAppId}" not found on project "${project.id}"`,
          );
        }
        // Prefer the explicit path; otherwise resolve (or create) a worktree for
        // the chosen branch. One of the two must be supplied.
        const worktreePath =
          action.worktreePath ??
          (action.branch
            ? await services.worktrees.resolveLaunchPath(project, action.branch)
            : undefined);
        if (!worktreePath) {
          throw new Error("start-runner requires worktreePath or branch");
        }
        await runner.start(worktreePath, subApp, {
          projectId: project.id,
          chatId: action.chatId,
          branch: action.branch,
        });
        return;
      }

      case "stop-runner":
        await runner.stop(action.runnerId);
        return;

      case "create-worktree": {
        const project = await resolveProject(services, {
          projectId: action.projectId,
          chatId: action.chatId,
        });
        await worktrees.create(project, action.branch, { chatId: action.chatId });
        // If a session was already spun up (e.g. via set-mode/effort) before this
        // worktree existed, it is bound to the wrong cwd. Drop it while it is
        // still unstarted so it rebinds to the worktree on next use.
        if (action.chatId) {
          const sess = broker.getSession(action.chatId);
          if (sess?.started) {
            // A RUNNING SDK session is pinned to the cwd it launched in — the new
            // worktree can't retro-bind. Don't silently mislead the user: warn
            // them and point at the fix (fresh chat, worktree created first).
            services.bus.publish({
              type: "notice",
              chatId: action.chatId,
              level: "warn",
              text: "This chat is already running in its original directory, so the new worktree won't apply to it. Start a fresh chat (create the worktree first) for worktree-isolated work.",
            });
          } else if (sess) {
            await broker.stop(action.chatId);
          }
        }
        return;
      }

      case "remove-worktree":
        await worktrees.remove(action.worktreePath, { chatId: action.chatId });
        return;

      case "detach-worktree": {
        // Attribution-only unlink: drop the path from the chat's `worktrees[]`
        // WITHOUT deleting it on disk (fixes a mis-attributed row). The panel also
        // attributes a runtime worktree by its `chatId` tag, so clear that too —
        // otherwise the card lingers under this chat even after it leaves the
        // record. Best-effort: a no-op detach still clears the tag.
        await worktrees.detachFromChat(action.chatId, action.worktreePath);
        clearWorktreeAttribution(services, action.worktreePath);
        return;
      }

      case "gh-action":
        await runGhAction(services, action);
        return;

      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown action ${JSON.stringify(_exhaustive)}`);
      }
    }
  } catch (err) {
    // The code rides along so the composer can tell "your provider is gone"
    // (keep the draft, point at the switch) from any other failed send.
    emitError(
      services,
      `action "${action.type}" failed`,
      errText(err),
      chatId,
      err instanceof ProviderUnavailableError ? err.code : undefined,
    );
  }
}
