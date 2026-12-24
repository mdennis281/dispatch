/**
 * Creating a chat, and binding a broker session to one.
 *
 * Every way a chat starts goes through `createChat`: the composer, the REST
 * route, `spawn_chat`, an integration, a schedule, a reviewer, an issue batch.
 * That is what keeps a spawned or scheduled chat an ordinary chat, with the same
 * posture chain and the same refusals. `ensureSession` is the one place a
 * session is built for a chat that has none, including one whose process went
 * away long before the message that wakes it.
 *
 * Here and not in routes/, where both started out, because services call them
 * as much as routes do, and a service must not import from the layer above it.
 */
import { nanoid } from "nanoid";
import {
  HttpError,
  pinnedPostureFields,
  providerAvailability,
  providerFor,
  PROVIDER_UNAVAILABLE,
  resolveChatPosture,
  enforceGlobalPosture,
  type Chat,
  type ChatPurpose,
  type PostureParent,
  type Effort,
  type HarnessKind,
} from "@dispatch/shared";
import { resolvePersona } from "./personas.js";
import { configPathsFor } from "./config-location.js";
import type { Services } from "./container.js";
import { ProviderUnavailableError } from "../harness/index.js";
import { logger } from "../log.js";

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
  if (!project) throw new HttpError(404, `project "${input.projectId}" not found`);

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
  if (!chat) throw new HttpError(404, `chat "${chatId}" not found`);
  if (!broker.has(chatId)) {
    const project = await store.projectOrNull(chat.projectId);
    const cwd = chat.worktrees[0];
    if (chat.sessionId) broker.resume(chat, project, cwd);
    else broker.create(chat, project, cwd);
  }
  return chat;
}
