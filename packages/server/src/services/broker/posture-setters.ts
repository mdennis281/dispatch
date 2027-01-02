/**
 * Changing a chat's own posture while it exists: its mode, effort, persona, agent, model, provider and account.
 * {@link PostureLookup} answers what each of those resolves to; this pins the choice, saves it, and gets it to a
 * runtime that is already there. What a runtime fixed when it started takes a quiet restart, never in the middle of a
 * turn.
 */
import {
  LOCAL_TERMINAL_BACKEND,
  findSubscription,
  pinnedIdOf,
  providerAvailability,
  providerFor,
  subscriptionFor,
  type Chat,
  type ChatMessage,
  type Effort,
  type HarnessKind,
  type PermissionMode,
  type Project,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { ProviderUnavailableError, type HarnessRegistry } from "../../harness/index.js";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import type { AuthoredConfigService } from "../authored-config.js";
import { configPathsFor } from "../config-location.js";
import { PersonaRefused, resolvePersona } from "../personas.js";
import { accountOf, chatSubscription } from "../subscriptions.js";
import type { LiveSession } from "./live-session.js";
import type { BrokerPluginContributions, SessionServices } from "./options.js";
import type { PostureLookup } from "./posture.js";
import { BUILTIN_MODE_PERMISSION, toolPolicyKey } from "./session-policy.js";

const log = logger("broker");

/** Statuses in which a turn is in flight — see `setMode`'s deferred restart. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "queued",
  "waiting",
  "awaiting-input",
]);

/** Who moved a chat's terminals. The chat itself needs no telling. */
export type TerminalMover = { kind: "self" } | { kind: "user" } | { kind: "chat"; chatId: string; title?: string };

export interface TerminalMove {
  id: string;
  label: string;
  changed: boolean;
  /** When the runtime picks it up. `none` when it has not started, or nothing changed. */
  restart: "none" | "done" | "after-turn";
}

export interface PostureSettersDeps {
  store: Pick<Store, "getChat" | "chatOrNull" | "saveChat" | "patchChat" | "settingsOrNull" | "projectOrNull" | "projectConfigDir">;
  bus: Pick<EventBus, "publish">;
  /** Every live session. A move to another provider or account takes the old one out. */
  sessions: Pick<Map<string, LiveSession>, "get" | "delete">;
  posture: Pick<PostureLookup, "resolvePosture" | "resolveMode" | "stampModeGate">;
  harnesses: () => Pick<HarnessRegistry, "find"> | undefined;
  authored: () => AuthoredConfigService | undefined;
  /** Assigned to the broker after it is built, so asked for at each switch. */
  plugins: () => Pick<BrokerPluginContributions, "activationSettled"> | undefined;
  now: () => number;
  /** The live session, or a throw naming the chat. */
  mustGet: (chatId: string) => LiveSession;
  create: (chat: Chat, project: Project | null, worktreeCwd: string | undefined) => void;
  /** `create`, and the next turn continues the conversation on the record. */
  resume: (chat: Chat, project: Project | null, worktreeCwd: string | undefined) => void;
  stop: (chatId: string) => Promise<void>;
  /** End the provider's thread and keep the chat, for a change it cannot take in place. */
  retireNativeSession: (session: LiveSession, why: string) => void;
  projectForChat: (chatId: string) => Promise<Project | null>;
  terminals: () => SessionServices["terminalBackends"];
  genId: () => string;
  /** Write a row to the chat's transcript. */
  emit: (session: LiveSession, message: ChatMessage) => Promise<void>;
  /** Save and publish. Reports a failed write itself and never rejects. */
  patchChat: (chatId: string, patch: Partial<Chat>) => Promise<void>;
}

/**
 * For a record read before the stop that dropped the chat's queued messages:
 * saved as it was, it would hand them back to the next boot.
 */
function withoutHeld(chat: Chat): Chat {
  return chat.interruption?.held ? { ...chat, interruption: undefined } : chat;
}

export class PostureSetters {
  private readonly store: PostureSettersDeps["store"];
  private readonly bus: PostureSettersDeps["bus"];
  private readonly sessions: PostureSettersDeps["sessions"];
  private readonly posture: PostureSettersDeps["posture"];
  private readonly harnessesNow: PostureSettersDeps["harnesses"];
  private readonly authoredNow: PostureSettersDeps["authored"];
  private readonly pluginsNow: PostureSettersDeps["plugins"];
  private readonly now: PostureSettersDeps["now"];
  private readonly mustGet: PostureSettersDeps["mustGet"];
  private readonly create: PostureSettersDeps["create"];
  private readonly resume: PostureSettersDeps["resume"];
  private readonly stop: PostureSettersDeps["stop"];
  private readonly retireNativeSession: PostureSettersDeps["retireNativeSession"];
  private readonly projectForChat: PostureSettersDeps["projectForChat"];
  private readonly patchChat: PostureSettersDeps["patchChat"];
  private readonly terminals: PostureSettersDeps["terminals"];
  private readonly genId: PostureSettersDeps["genId"];
  private readonly emit: PostureSettersDeps["emit"];

  constructor(deps: PostureSettersDeps) {
    this.store = deps.store;
    this.bus = deps.bus;
    this.sessions = deps.sessions;
    this.posture = deps.posture;
    this.harnessesNow = deps.harnesses;
    this.authoredNow = deps.authored;
    this.pluginsNow = deps.plugins;
    this.now = deps.now;
    this.mustGet = deps.mustGet;
    this.create = deps.create;
    this.resume = deps.resume;
    this.stop = deps.stop;
    this.retireNativeSession = deps.retireNativeSession;
    this.projectForChat = deps.projectForChat;
    this.patchChat = deps.patchChat;
    this.terminals = deps.terminals;
    this.genId = deps.genId;
    this.emit = deps.emit;
  }

  private get harnesses(): ReturnType<PostureSettersDeps["harnesses"]> {
    return this.harnessesNow();
  }
  private get authored(): AuthoredConfigService | undefined {
    return this.authoredNow();
  }
  private get plugins(): ReturnType<PostureSettersDeps["plugins"]> {
    return this.pluginsNow();
  }

  /**
   * Switch the chat's mode; applies live via `setPermissionMode` if running.
   * `null` clears the chat's pin: the session drops to whatever the project /
   * app chain says right now and keeps tracking it from then on.
   */
  async setMode(chatId: string, modeId: string | null): Promise<PermissionMode> {
    const session = this.mustGet(chatId);
    // Both reads come before any change, so a mode that cannot be read throws with the chat as it was.
    const unpinned = { ...session, pins: { ...session.pins, modeId: undefined } };
    const target = modeId ?? (await this.posture.resolvePosture(unpinned)).modeId.effective;
    const resolved = await this.posture.resolveMode(target, session.projectId);
    if (modeId === null) delete session.pins.modeId;
    else session.pins.modeId = modeId;
    session.modeId = target;
    // Re-stamp the tool gate, not just the permission mode. Without this a
    // chat switched INTO a restricted mode kept running under the previous
    // mode's (absent) denylist until its next session build, and a chat
    // switched OUT of one stayed restricted — in both directions the guard
    // was enforcing a mode the chat was no longer in.
    const policyBefore = toolPolicyKey(session);
    this.posture.stampModeGate(session, resolved);
    // The guard is now right, but the RUNTIME's tool catalogue is not: those
    // lists are fixed when the session is created, and `setPermissionMode`
    // does not revisit them. So a chat switched out of a restrictive mode
    // would keep its tools hidden, and one switched in would keep seeing tools
    // the guard will now refuse — the catalogue disagreeing with the rule.
    // Retire the runtime and resume its transcript, the same move
    // `setPersona` makes for the same reason (instructions are fixed at
    // startup too). Only when the policy actually MOVED: most mode switches
    // change nothing here and must not cost a restart.
    //
    // NEVER MID-TURN, though — and not merely as a courtesy. `chat_set_mode`
    // is a tool the agent can call on its OWN chat, from inside its own turn:
    // `stop()` waits for that run loop, the run loop is waiting for this tool
    // handler to return, and the call hangs until the stop timeout fires and
    // aborts the turn it was serving. A human switching mode on a running
    // chat would lose the turn the same way, just without the deadlock.
    //
    // Deferring is safe because the two halves have different jobs. The GUARD
    // is the enforcement and it is already updated above, synchronously, so
    // the very next call is judged by the new policy. The CATALOGUE is only
    // what the model can see, and a stale one costs a refusal it could have
    // been spared — never a tool it should not have had. But it must actually
    // HAPPEN: left to "the next session build" the runtime can outlive many
    // more turns, and a chat switched OUT of a restrictive mode would keep its
    // newly allowed tools unregistered until some unrelated reap. So the debt
    // is recorded and settled by `drainPendingPolicyRestart` at turn end.
    if (session.started && toolPolicyKey(session) !== policyBefore) {
      if (!session.turnOpen && !ACTIVE_STATUSES.has(session.status)) {
        session.switching = true;
        await this.stop(chatId);
      } else {
        session.pendingPolicyRestart = true;
      }
    }
    const mode = resolved?.permissionMode ?? BUILTIN_MODE_PERMISSION[target] ?? "default";
    if (session.harnessSession) {
      // The freshly stamped gate travels with the mode. An adapter whose only
      // interception point is its own permission prompt (ACP) has to know the
      // policy moved, because the deferred restart above may be a whole turn
      // away and the spec's copy was frozen at construction.
      const policy = { allowedTools: session.allowedTools, disallowedTools: session.deniedTools };
      await session.harnessSession.setPermissionMode(mode, policy).catch((err) => {
        this.bus.publish({
          type: "error",
          chatId,
          message: "setMode failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
    // `undefined` is how the store drops a key — `patchChat` spreads the patch
    // over the row and JSON serialisation omits it — so this really unpins.
    void this.patchChat(chatId, { modeId: modeId ?? undefined });
    return mode;
  }

  /**
   * Set reasoning effort; applies live via the flag-settings layer if running.
   * `null` clears the pin, as in {@link setMode}.
   */
  async setEffort(chatId: string, effort: Effort | null): Promise<void> {
    const session = this.mustGet(chatId);
    let next: Effort;
    if (effort === null) {
      delete session.pins.effort;
      next = (await this.posture.resolvePosture(session)).effort.effective;
    } else {
      session.pins.effort = effort;
      next = effort;
    }
    this.applyEffort(session, next);
    void this.patchChat(chatId, { effort: effort ?? undefined });
  }

  async setPersona(chatId: string, personaId: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    if (session.personaChange) throw new PersonaRefused("A persona change is already in progress.");
    const assertIdle = () => {
      if (session.turnOpen || ["running", "queued", "waiting", "awaiting-input"].includes(session.status)) {
        throw new PersonaRefused("Wait for the current turn to finish before changing persona.");
      }
    };
    assertIdle();
    const change = (async () => {
      if (personaId) {
        if (!this.authored) throw new Error("Persona configuration is unavailable.");
        const project = await this.projectForChat(chatId);
        const paths = project ? configPathsFor(project, this.store.projectConfigDir(project.id)) : null;
        await resolvePersona(this.authored, personaId, paths?.configDir);
      }
      // A message may have started while the definition was being read.
      assertIdle();
      // Instructions are fixed at provider startup. Retire the idle runtime and
      // resume its transcript so selection changes reach both providers.
      if (session.started) {
        session.switching = true;
        await this.stop(chatId);
      }
      const saved = await this.store.patchChat(chatId, { personaId: personaId ?? undefined });
      if (!saved) throw new PersonaRefused("Chat no longer exists.");
      session.personaId = saved.personaId;
      this.bus.publish({ type: "chat-update", chat: saved });
    })();
    session.personaChange = change;
    try { await change; }
    finally { session.personaChange = undefined; }
  }

  /**
   * Point the chat's new terminals at a location; `null` clears the pin.
   * Shells already open stay where they are.
   */
  async setTerminalLocation(chatId: string, location: string | null, by: TerminalMover): Promise<TerminalMove> {
    const session = this.mustGet(chatId);
    const before = await this.terminalHome(session);
    const saved = await this.store.patchChat(chatId, { terminalBackend: location ?? undefined });
    if (!saved) throw new Error(`chat "${chatId}" not found`);
    this.bus.publish({ type: "chat-update", chat: saved });
    return this.terminalLocationChanged(chatId, before, by);
  }

  /**
   * The chat's pin was saved; `before` is where its terminals went until then.
   *
   * A runtime is given its prompt, its terminal tool and the machine its browser
   * servers run on when it starts. Only saving the pin moved the shells and left
   * an open chat's browser on the old machine until something else restarted it.
   * So the runtime is retired as {@link setMode} does it, and for the same
   * reasons never in the middle of a turn.
   */
  async terminalLocationChanged(chatId: string, before: string, by: TerminalMover): Promise<TerminalMove> {
    const session = this.mustGet(chatId);
    const id = await this.terminalHome(session);
    const label = this.terminals()?.labelOf?.(id) ?? id;
    if (id === before) return { id, label, changed: false, restart: "none" };
    // The rebuilt prompt does not tell it: a move back to this machine only
    // REMOVES the section about where terminals run. A self move still clears an
    // earlier note, which would now name the wrong place.
    let note: string | undefined;
    if (by.kind !== "self") {
      const who = by.kind === "user" ? "The user" : `Another chat (${by.title ? `"${by.title}", ` : ""}${by.chatId})`;
      note =
        `<system-reminder>\n${who} changed where this chat's terminals run: new terminals now open on ` +
        `${label} (\`${id}\`), not \`${before}\`. Terminals already open stay where they are; use a new ` +
        `name to get one there. Browser tools set to follow the terminal move with it.\n</system-reminder>`;
      if (by.kind === "chat") {
        await this.emit(session, {
          kind: "notice", id: this.genId(), chatId, ts: this.now(), level: "info",
          text: `${who} moved this chat's new terminals to ${label}.`,
        });
      }
    }
    await this.patchChat(chatId, { terminalMoved: note });
    if (!session.started) return { id, label, changed: true, restart: "none" };
    if (session.turnOpen || ACTIVE_STATUSES.has(session.status)) {
      session.pendingPolicyRestart = true;
      return { id, label, changed: true, restart: "after-turn" };
    }
    session.switching = true;
    // Held where a message waits for it: picking a location and then sending
    // would otherwise hand the message to the runtime being retired.
    const stopping = this.stop(chatId).catch((err: unknown) => {
      session.switching = false;
      session.pendingPolicyRestart = true;
      log.warn("terminal location restart failed", { chatId, err });
    });
    session.personaChange = stopping;
    try { await stopping; }
    finally { if (session.personaChange === stopping) session.personaChange = undefined; }
    return { id, label, changed: true, restart: "done" };
  }

  /** The runtime has these messages, and with them what they said about a move. A newer note stays. */
  async moveTold(chatId: string, items: readonly { moveContext?: string }[]): Promise<void> {
    const told = items.findLast((item) => item.moveContext)?.moveContext;
    if (!told || (await this.store.chatOrNull(chatId))?.terminalMoved !== told) return;
    await this.patchChat(chatId, { terminalMoved: undefined });
  }

  /** Where the chat's new terminals go right now: its pin, else the project's default, else this machine. */
  async terminalHome(session: Pick<LiveSession, "chatId" | "projectId">): Promise<string> {
    const chat = await this.store.getChat(session.chatId);
    return this.terminals()?.defaultBackendOf?.({
      terminalBackend: chat?.terminalBackend, projectId: session.projectId,
    }) ?? LOCAL_TERMINAL_BACKEND;
  }

  /** Switch the active agent (applies to the next turn / restart). */
  async setAgent(chatId: string, agentId: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    session.agentId = agentId ?? undefined;
    void this.patchChat(chatId, { agentId: agentId ?? undefined });
  }

  /**
   * Switch the model backing the chat. Applies live via the session's
   * `setModel` when one is running, pins new/resumed sessions, and persists
   * `chat.model` (emitting `chat-update`). `null` or an empty string clears the
   * PIN — the session then runs whatever model the project / app chain names,
   * or the runtime's own default when neither does.
   */
  async setModel(chatId: string, model: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    const pin = model?.trim() || undefined;
    let next: string | undefined;
    if (pin === undefined) {
      delete session.pins.model;
      next = (await this.posture.resolvePosture(session)).model.effective;
    } else {
      session.pins.model = pin;
      next = pin;
    }
    session.modelOverride = next;
    session.model = next; // reflect the choice on subsequent transcript rows
    if (session.harnessSession && next) {
      await session.harnessSession.setModel(next).catch((err) => {
        this.bus.publish({
          type: "error",
          chatId,
          message: "setModel failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      });
      // A PROVIDER THAT CANNOT SWITCH LIVE HAS ONLY RECORDED THE CHOICE.
      //
      // goose resolves its model from `GOOSE_MODEL` when the process spawns and
      // has no way to change it afterwards, so `AcpSession.setModel` just stores
      // it — while `chat.model` was already persisted and the picker already
      // shows the new name. Measured on the wire: pick a different model
      // mid-chat and EVERY subsequent request still goes out as the old one,
      // with the UI naming the new one. A model picker that silently does not
      // change the model is worse than one that refuses.
      //
      // So retire the native session the way `/clear` does and let the next
      // message spawn a fresh one — that one reads the new model. Dispatch's
      // transcript is the durable record either way, and the handoff is the
      // path the provider already supports.
      if (!this.harnesses?.find(session.harnessKind)?.capabilities.liveModelSwitch) {
        this.retireNativeSession(session, `switching to ${next}`);
      }
    }
    void this.patchChat(chatId, { model: pin });
  }

  /**
   * Move a Dispatch chat to another runtime. Native session ids cannot cross
   * providers, so the new provider starts a fresh native session and receives a
   * bounded, provider-neutral transcript handoff on its first turn.
   */
  async setHarness(chatId: string, harness: HarnessKind, subscriptionId?: string): Promise<void> {
    const chat = await this.store.getChat(chatId);
    if (!chat) throw new Error(`chat "${chatId}" not found`);
    // Refused for a provider nothing registered. The switch stops the live
    // session and drops the native session id, so moving a chat onto a
    // provider that cannot run it would strand it on that provider with its
    // old session already gone. A registered-but-not-installed provider is
    // allowed: the chat then shows that state, and installing the CLI fixes it.
    if (this.harnesses && !this.harnesses.find(harness)) {
      // Same post-listen activation window as `resolveHarness`.
      await this.plugins?.activationSettled?.();
      if (!this.harnesses.find(harness)) {
        throw new ProviderUnavailableError(providerAvailability(harness, [])!);
      }
    }
    const previous = chat.harness;
    if (previous === harness) {
      if (subscriptionId) await this.setSubscription(chatId, subscriptionId);
      return;
    }

    const existing = this.sessions.get(chatId);
    if (existing) {
      existing.switching = true;
      await this.stop(chatId);
      this.sessions.delete(chatId);
    }

    const settings = await this.store.settingsOrNull();
    const efforts =
      this.harnesses?.find(harness)?.capabilities.efforts ?? providerFor(harness).efforts;
    const updated: Chat = {
      ...chat,
      harness,
      // No handoff from a chat that named no provider: there is no runtime to
      // hand off FROM, and `from` is a provider id.
      harnessHandoff: previous ? { from: previous, to: harness, at: this.now() } : undefined,
      // Pinned on the new provider exactly as a new chat is: the named account
      // when it belongs to that provider, else that provider's default. The old
      // pin cannot carry over — it names the previous provider's login.
      subscriptionId: pinnedIdOf(subscriptionFor(settings, harness, subscriptionId)),
      sessionId: undefined,
      agentId: (this.harnesses?.find(harness)?.capabilities.subagents ??
        providerFor(harness).subagents)
        ? chat.agentId
        : undefined,
      // A model pin names the OLD provider's catalogue, so it is dropped — the
      // chat then inherits the new provider's project/app default live. An
      // effort pin is provider-neutral and survives, unless the new provider
      // has no such level, in which case it is dropped for the same reason
      // rather than clamped into a pin the human never chose.
      model: undefined,
      effort: chat.effort && efforts.includes(chat.effort) ? chat.effort : undefined,
      status: "idle",
      updatedAt: this.now(),
    };
    const saved = await this.store.saveChat(withoutHeld(updated));
    const project = await this.store.projectOrNull(saved.projectId);
    this.create(saved, project, saved.worktrees[0]);
    this.bus.publish({ type: "chat-update", chat: saved });
    this.bus.publish({
      type: "notice",
      chatId,
      level: "info",
      text: previous
        ? `Switched from ${previous} to ${harness}. The next turn will receive a transcript handoff.`
        : `Switched to ${harness}.`,
    });
  }

  /**
   * Move a chat to another login account.
   *
   * Another provider's account is a provider move, so it goes through
   * `setHarness` and its transcript handoff. Another account of the SAME
   * provider keeps the conversation native when it can: the session is stopped,
   * the provider copies its session file into the target account's config dir,
   * and the next turn resumes it there — full context, no summary. When the
   * copy can't be made (no session yet on disk, a provider that can't transfer,
   * an I/O failure) it degrades to the same handoff a provider move uses, so a
   * switch never leaves a chat unable to continue.
   */
  async setSubscription(chatId: string, subscriptionId: string): Promise<void> {
    const chat = await this.store.getChat(chatId);
    if (!chat) throw new Error(`chat "${chatId}" not found`);
    const settings = await this.store.settingsOrNull();
    const target = findSubscription(settings, subscriptionId);
    if (!target) throw new Error(`subscription "${subscriptionId}" not found`);
    const provider = chat.harness;
    if (!provider || target.provider !== provider) {
      await this.setHarness(chatId, target.provider, target.id);
      return;
    }
    const current = chatSubscription(settings, {
      harness: provider,
      subscriptionId: chat.subscriptionId,
    });
    if (current.id === target.id) {
      // Nothing to move, but make an implicit resolution explicit so a later
      // change of default can't re-home this chat underneath its session.
      if (!target.implicit && chat.subscriptionId !== target.id) {
        const saved = await this.store.saveChat({ ...chat, subscriptionId: target.id });
        const live = this.sessions.get(chatId);
        if (live) live.subscriptionId = target.id;
        this.bus.publish({ type: "chat-update", chat: saved });
      }
      return;
    }

    const existing = this.sessions.get(chatId);
    if (existing) {
      existing.switching = true;
      await this.stop(chatId);
      this.sessions.delete(chatId);
      if (!existing.sessionId) chat.sessionId = undefined; // The stop carried out a "Clear context" still waiting.
    }

    const from = accountOf(current);
    const to = accountOf(target);
    const harness = this.harnesses?.find(provider);
    const carried =
      Boolean(chat.sessionId) &&
      (await (harness?.transferSession?.(chat.sessionId!, from, to) ?? Promise.resolve(false)).catch(
        log.fallback(false, "session not carried to the other account", { chatId }),
      ));

    const updated: Chat = carried
      ? { ...chat, subscriptionId: pinnedIdOf(target), status: "idle", updatedAt: this.now() }
      : {
          ...chat,
          subscriptionId: pinnedIdOf(target),
          // A session that exists only in the old account's dir is unresumable
          // from the new one — resuming it would fail on the first turn.
          sessionId: undefined,
          ...(chat.sessionId
            ? {
                harnessHandoff: {
                  from: provider,
                  to: provider,
                  at: this.now(),
                  fromSubscription: current.id,
                  toSubscription: target.id,
                },
              }
            : {}),
          status: "idle",
          updatedAt: this.now(),
        };
    const saved = await this.store.saveChat(withoutHeld(updated));
    const project = await this.store.projectOrNull(saved.projectId);
    // `resume`, not `create`, when the session came across: `create` arms no
    // resume id, so the next turn would open a FRESH session on the new account
    // and the copied transcript would sit there unread — caught on a live run,
    // where the chat answered "this appears to be the start of our conversation".
    if (carried) this.resume(saved, project, saved.worktrees[0]);
    else this.create(saved, project, saved.worktrees[0]);
    this.bus.publish({ type: "chat-update", chat: saved });
    this.bus.publish({
      type: "notice",
      chatId,
      level: "info",
      text: carried
        ? `Switched to ${target.name}. The conversation continues on that account with its full context.`
        : chat.sessionId
          ? `Switched to ${target.name}. The session couldn't be carried across, so the next turn receives a transcript handoff.`
          : `Switched to ${target.name}.`,
    });
  }

  applyEffort(session: LiveSession, effort: Effort): void {
    session.effort = effort;
    // Pushed from this one place: a per-message effort used to stop at
    // `session.effort` here, so it only reached the runtime when the session
    // was next rebuilt.
    void session.harnessSession?.setEffort(effort).catch((err: unknown) => {
      this.bus.publish({
        type: "error",
        chatId: session.chatId,
        message: "setEffort failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Retire a runtime whose tool catalogue a mode switch left stale.
   *
   * `setMode` cannot do this itself: `chat_set_mode` is a tool the agent can
   * call on its own chat, so `stop()` would wait on the run loop that is
   * waiting on the tool handler. It records the debt instead and this pays it
   * once the turn has settled.
   *
   * Re-checks everything rather than trusting the flag. `flushPendingSends`
   * runs first and may already have started the next turn, in which case the
   * debt stands and the turn after this one pays it — a stale catalogue costs
   * a refusal the model could have been spared, never a tool it should not
   * have had, so waiting is cheap and interrupting is not.
   */
  drainPendingPolicyRestart(session: LiveSession): void {
    if (!session.pendingPolicyRestart) return;
    if (!session.started || session.stopping) return;
    if (session.turnOpen || ACTIVE_STATUSES.has(session.status)) return;
    session.pendingPolicyRestart = false;
    session.switching = true;
    const stopping = this.stop(session.chatId).catch((err: unknown) => {
      // The transcript is resumed on the next send either way, so a failed
      // teardown costs the catalogue refresh and nothing else.
      log.warn("policy restart stop failed", { chatId: session.chatId, err });
      session.switching = false;
    }).finally(() => {
      if (session.personaChange === stopping) session.personaChange = undefined;
    });
    // A message that was queued behind the turn is being prepared right now, and
    // must wait for the new runtime rather than go into the one being stopped.
    session.personaChange = stopping;
  }
}
