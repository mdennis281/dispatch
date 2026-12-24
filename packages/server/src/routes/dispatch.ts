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
 * The chat-creation + gh-action helpers are exported so the REST routes reuse
 * the exact same logic as the WS path.
 */
import { nanoid } from "nanoid";
import { resolve as resolvePath } from "node:path";
import {
  pinnedPostureFields,
  providerAvailability,
  providerFor,
  PROVIDER_UNAVAILABLE,
  prRecordKey,
  composeMessageText,
  resolveChatPosture,
  enforceGlobalPosture,
  type WsClientAction,
  type Chat,
  type ChatPurpose,
  type PostureParent,
  type Project,
  type Effort,
  type HarnessKind,
  type ImageRef,
  type WorktreeInfo,
} from "@dispatch/shared";
import { resolvePersona } from "../services/personas.js";
import { configPathsFor } from "../services/config-location.js";
import { COPILOT_LOGIN } from "../services/github.js";
import { resolveReviewer } from "../services/reviewer.js";
import type { Services } from "../services/container.js";
import type { PermissionActor } from "../services/session-broker.js";
import { ProviderUnavailableError } from "../harness/index.js";
import { logger } from "../log.js";
import { catalogFault } from "../services/pr-registry.js";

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
 * Input accepted by chat creation (WS `create-chat` + REST POST /api/chats).
 *
 * `modeId`, `effort` and `model` are PINS. A caller passes one only when the
 * human (or the spawning agent) actually chose it — anything passed here wins
 * the whole chain and is frozen onto the chat, so a call site that "helpfully"
 * fills in today's default silently disables every setting beneath it. That
 * was the bug behind Settings → Chat → Effort never applying (PR #114), and
 * the reason the client's two new-chat buttons no longer pin `modeId`.
 */
export interface CreateChatInput {
  projectId: string;
  title?: string;
  modeId?: string;
  agentId?: string;
  personaId?: string;
  effort?: Effort;
  /** Runtime override; otherwise project → app → built-in default. */
  harness?: HarnessKind;
  /**
   * Login account. Names its provider too when `harness` is absent — an account
   * belongs to exactly one — and is ignored when it names a different provider
   * than an explicit `harness`, which then gets its own default account.
   */
  subscriptionId?: string;
  /**
   * SDK model id to pin on the new chat. Omitted leaves it unpinned, which is
   * NOT the same as pinning today's default: an unpinned chat keeps tracking
   * the project/runtime recommendation as it changes.
   */
  model?: string;
  /** Why the app spawned this chat (drives its sidebar icon/tint). */
  purpose?: ChatPurpose;
  /** The integration token that started it. See `Chat.startedBy`. */
  startedBy?: Chat["startedBy"];
  /** The PR this chat reviews, `owner/repo#number`. See `Chat.reviewOf`. */
  reviewOf?: string;
  /** The schedule that launched it. See `Chat.scheduleId`. */
  scheduleId?: string;
  /** The chat that spawned this one, so the sidebar can file it. See `Chat.parentChatId`. */
  parentChatId?: string;
  /** The chat told each time this one finishes a run. See `Chat.notifyChatId`. */
  notifyChatId?: string;
  /**
   * What the spawning chat runs as, for a `spawn_chat` child. Sits between the
   * request and the project in the posture chain — see `resolveChatPosture`.
   * Distinct from `parentChatId`, which is the sidebar's display edge and is
   * omitted for a detached spawn that still inherits its parent's posture.
   */
  parent?: PostureParent;
}

/**
 * Create + persist a Chat, register a (lazy) broker session for it, and publish
 * `chat-update`.
 *
 * The posture — harness, account, mode, effort, model — comes from ONE resolver
 * (`resolveChatPosture`), the same one the broker consults at session start,
 * so what a chat starts as and what it runs as cannot disagree. Only the
 * harness, the account, and whatever the request or the parent pinned are
 * written to the row; the rest keeps inheriting project → app live.
 */
export async function createChat(
  services: Services,
  input: CreateChatInput,
): Promise<Chat> {
  const { store, bus } = services;
  const project = await store.getProject(input.projectId);
  if (!project) throw new Error(`project "${input.projectId}" not found`);

  if (input.personaId) {
    const paths = configPathsFor(project, store.projectConfigDir(project.id));
    await resolvePersona(services.authored, input.personaId, paths?.configDir);
  }
  const settings = await store.settingsOrNull();
  const resolve = (chat: {
    harness?: HarnessKind;
    subscriptionId?: string;
    modeId?: string;
    effort?: Effort;
    model?: string;
  }) =>
    resolveChatPosture(
      enforceGlobalPosture(project.id, {
        chat,
        parent: input.parent,
        project: services.projectConfig?.getDefaults(project.id),
        settings,
      }),
    );
  const requested = {
    harness: input.harness,
    subscriptionId: input.subscriptionId,
    modeId: input.modeId,
    effort: input.effort,
    model: input.model,
  };
  let posture = resolve(requested);
  // Don't open a chat on a login that has nothing left. Without this the chat
  // is created, the first turn dies on the limit, and the failover path picks it
  // up a turn later — which works, but means every chat started after a limit
  // has an error as its first row. See services/failover.ts.
  const wantedAccount = posture.subscription.effective;
  const redirect = wantedAccount
    ? await services.failover?.redirectNewChat(wantedAccount).catch(logger("failover").fallback(null, "account check for a new chat failed", { account: wantedAccount.id }))
    : null;
  if (redirect) {
    posture = resolve({
      ...requested,
      harness: redirect.provider,
      subscriptionId: redirect.id,
      // A model id belongs to the provider that advertised it. Falling back
      // across providers has to drop the pin and let the new one's default
      // answer, or the first turn fails on an unknown model.
      ...(redirect.provider === posture.harness.effective ? {} : { model: undefined }),
    });
  }
  const harness = posture.harness.effective;
  // Refused rather than created on a guess. With no provider named anywhere
  // there is nothing to run the chat on, and a provider nothing registered
  // (a disabled plugin, a typo in a manifest) would make a chat that can never
  // run. Either used to land on Claude (#426). A registered provider whose CLI
  // is missing is allowed: the chat shows that, and installing it fixes it.
  if (!harness) {
    throw new ProviderUnavailableError({
      code: PROVIDER_UNAVAILABLE,
      reason: "unset",
      message:
        "No provider is chosen. Pass a provider, or set a default in Settings → Chat (or the project's defaults).",
    });
  }
  if (services.harnesses && !services.harnesses.find(harness)) {
    // An installed provider plugin activates in `warm()`, AFTER the port opens.
    // A create that lands in that window (a spawn right after boot) would be
    // refused for a provider a moment away from registering — wait it out, as
    // the broker does before it calls a provider unregistered.
    await services.plugins?.activationSettled?.();
    if (!services.harnesses.find(harness)) {
      throw new ProviderUnavailableError(providerAvailability(harness, [])!);
    }
  }
  const now = Date.now();
  const chat: Chat = {
    id: nanoid(),
    projectId: input.projectId,
    title: input.title?.trim() || "New chat",
    agentId: (services.harnesses?.find(harness)?.capabilities.subagents ??
      providerFor(harness).subagents)
      ? input.agentId
      : undefined,
    personaId: input.personaId,
    ...pinnedPostureFields(posture),
    worktrees: [],
    prs: [],
    status: "idle",
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.startedBy ? { startedBy: input.startedBy } : {}),
    ...(input.reviewOf ? { reviewOf: input.reviewOf } : {}),
    ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
    ...(input.parentChatId ? { parentChatId: input.parentChatId } : {}),
    ...(input.notifyChatId ? { notifyChatId: input.notifyChatId } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const saved = await store.saveChat(chat);
  // The broker session is created lazily (see `ensureSession`) so its cwd binds
  // to the chat's worktree — which is often created AFTER the chat. Eagerly
  // creating it here bound the session to an empty `worktrees[]`, i.e. the main
  // checkout, defeating worktree isolation.
  bus.publish({ type: "chat-update", chat: saved });
  return saved;
}

/** Ensure the broker holds a live session for a chat (resume/create lazily). */
export async function ensureSession(services: Services, chatId: string): Promise<Chat> {
  const { store, broker } = services;
  const chat = await store.getChat(chatId);
  if (!chat) throw new Error(`chat "${chatId}" not found`);
  if (!broker.has(chatId)) {
    const project = await store.projectOrNull(chat.projectId);
    const cwd = chat.worktrees[0];
    if (chat.sessionId) broker.resume(chat, project, cwd);
    else broker.create(chat, project, cwd);
  }
  return chat;
}

/** Resolve the project a gh/worktree action targets (by id, or via its chat). */
async function resolveProject(
  services: Services,
  a: { projectId?: string; chatId?: string },
): Promise<Project> {
  const { store } = services;
  if (a.projectId) {
    const p = await store.getProject(a.projectId);
    if (!p) throw new Error(`project "${a.projectId}" not found`);
    return p;
  }
  if (a.chatId) {
    const chat = await store.getChat(a.chatId);
    if (!chat) throw new Error(`chat "${a.chatId}" not found`);
    const p = await store.getProject(chat.projectId);
    if (!p) throw new Error(`project "${chat.projectId}" not found`);
    return p;
  }
  throw new Error("gh-action requires a projectId or chatId");
}

/** Best-effort: the branch of a chat's first worktree (for `ship`). */
async function chatBranch(
  services: Services,
  chat: Chat | null,
  project: Project,
): Promise<{ branch?: string; cwd?: string }> {
  const wtPath = chat?.worktrees[0];
  if (!wtPath) return {};
  try {
    const list = await services.worktrees.list(project);
    const found = list.find(
      (w) => resolvePath(w.path) === resolvePath(wtPath),
    );
    return { branch: found?.branch, cwd: wtPath };
  } catch {
    return { cwd: wtPath };
  }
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

/* --------------------------------------------------------------- gh-action */

type GhAction = Extract<WsClientAction, { type: "gh-action" }>;

/** Map a `gh-action` op to the GitHubService. Publishes pr/workflow/notice events. */
export async function runGhAction(
  services: Services,
  action: GhAction,
): Promise<void> {
  const { github, store } = services;
  const project = await resolveProject(services, action);
  const repo = await github.repoForProject(project);
  const ctx = { chatId: action.chatId };
  const needPr = (): number => {
    if (action.prNumber === undefined) {
      throw new Error(`gh-action "${action.op}" requires a prNumber`);
    }
    return action.prNumber;
  };

  /**
   * Re-poll the catalog after a mutation.
   *
   * Every branch below CHANGES the PR — merges it, labels it, re-runs its CI,
   * resolves a thread on it. Without this the roster keeps showing the state
   * from before the click until the next sweep comes round, which for a parked
   * PR is ten minutes; the human who just pressed Hold watches nothing happen
   * and presses it again. Best-effort: the action itself already succeeded.
   */
  const recatalog = async (prNumber: number): Promise<void> => {
    await services.prRegistry
      .refresh(prRecordKey(repo, prNumber))
      .catch(catalogFault("refresh", { repo, number: prNumber }));
  };

  switch (action.op) {
    case "ship": {
      const chat = action.chatId ? await store.getChat(action.chatId) : null;
      const { branch, cwd } = await chatBranch(services, chat, project);
      if (!branch) {
        throw new Error("ship requires a chat with a worktree branch");
      }
      const shipped = await github.ship(project, branch, { cwd, chatId: action.chatId });
      // `ship` runs the project's own command, which may open a PR Dispatch has
      // never heard of. Put it in the catalog the same way `create_pr` does, so
      // the UI path and the agent path produce the same tracked PR rather than
      // one that is watched and one that is not.
      if (shipped) {
        await services.prRegistry
          .track(
            {
              number: shipped.number,
              url: shipped.url,
              branch: shipped.branch,
              repo,
              title: shipped.title,
              state: shipped.state,
            },
            { chatId: action.chatId, projectId: project.id },
          )
          .catch(catalogFault("track", { repo, number: shipped.number, chatId: action.chatId }));
        await recatalog(shipped.number);
      }
      return;
    }
    case "refresh":
      await github.refreshPr(repo, needPr(), ctx);
      await recatalog(needPr());
      return;
    case "merge":
      await github.merge(repo, needPr(), "squash", ctx);
      await recatalog(needPr());
      return;
    case "hold":
      await github.hold(repo, needPr(), true, ctx);
      await recatalog(needPr());
      return;
    case "unhold":
      await github.hold(repo, needPr(), false, ctx);
      await recatalog(needPr());
      return;
    case "label":
      if (!action.label) throw new Error("label op requires a label");
      await github.setLabel(repo, needPr(), action.label, true, ctx);
      await recatalog(needPr());
      return;
    case "unlabel":
      if (!action.label) throw new Error("unlabel op requires a label");
      await github.setLabel(repo, needPr(), action.label, false, ctx);
      await recatalog(needPr());
      return;
    case "rerun":
      await github.rerunFailedChecks(repo, needPr(), ctx);
      await recatalog(needPr());
      return;
    case "resolve-thread":
      if (!action.threadId) {
        throw new Error("resolve-thread op requires a threadId");
      }
      {
        const reviewer = await resolveReviewer(store, project);
        const outcome = await github.resolveThread(action.threadId, {
          ...ctx,
          reviewAgentLogin: reviewer.policy.enabled ? reviewer.policy.login : undefined,
        });
        if (outcome.dismissalError) {
          throw new Error(
            `Review thread resolved, but Dispatch's changes-requested review could not be ` +
              `cleared: ${outcome.dismissalError}`,
          );
        }
      }
      // Thread-keyed: this op is the one that never carries a PR number.
      await services.prRegistry
        .findByThread(action.threadId)
        .then((row) => (row ? services.prRegistry.refresh(row.key) : null))
        .catch(catalogFault("refresh by thread", { threadId: action.threadId }));
      return;
    case "review":
      await github.requestReview(repo, needPr(), COPILOT_LOGIN, ctx);
      await recatalog(needPr());
      return;
    case "dispatch": {
      if (!action.workflow) throw new Error("dispatch op requires a workflow");
      const ref = action.ref ?? project.defaultBranch ?? "main";
      await github.dispatch(repo, action.workflow, ref, action.inputs ?? {}, ctx);
      return;
    }
    default: {
      const _exhaustive: never = action.op;
      throw new Error(`unknown gh-action op ${String(_exhaustive)}`);
    }
  }
}

/* ---------------------------------------------------------------- dispatch */

/**
 * Route one inbound client action to the services. Never throws — any failure is
 * caught and published as an `error` event tagged with the action's chatId.
 *
 * `ping` is excluded from the parameter type rather than given a dead `case`
 * here: it is answered at the socket (see routes/ws.ts), which is the only place
 * that HAS the socket to answer on. Excluding it keeps the exhaustive switch
 * below meaningful — if the socket layer ever stops intercepting it, this stops
 * compiling instead of silently swallowing every heartbeat.
 */
export async function dispatchClientAction(
  services: Services,
  action: Exclude<WsClientAction, { type: "ping" }>,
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
