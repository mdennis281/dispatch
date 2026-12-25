/**
 * What is done about a chat's context: compacting it, clearing it, and keeping a runtime to the limit in force.
 * {@link ContextMeter} only reports how full it is.
 */
import {
  compactCommand,
  normalizeCompactFocus,
  oneLineFocus,
  perModelThreshold,
  type Chat,
  type ChatMessage,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { HarnessRegistry } from "../../harness/index.js";
import { logger } from "../../log.js";
import type { AppSettings, Store } from "../../store/index.js";
import type { LiveSession, OutboxItem } from "./live-session.js";
import { RETIRABLE_STATUS } from "./session-policy.js";
import type { SlotRules } from "./slot-rules.js";
import type { UsageLedger } from "./usage-ledger.js";

const log = logger("broker");

export interface ContextControlDeps {
  bus: Pick<EventBus, "publish">;
  store: Pick<Store, "settingsOrNull">;
  slots: Pick<SlotRules, "pauseFor">;
  usage: Pick<UsageLedger, "resetBaseline">;
  harnesses: () => Pick<HarnessRegistry, "find"> | undefined;
  genId: () => string;
  now: () => number;
  /** The live session, or a throw naming the chat. */
  mustGet: (chatId: string) => LiveSession;
  /** Write a transcript row, on the session's write chain. */
  emit: (session: LiveSession, message: ChatMessage) => Promise<void>;
  /** Does this chat's runtime take `/compact` and `/clear` as turns of their own? */
  controlTurns: (session: LiveSession) => boolean;
  /** Get the outbox to the runtime: into the turn that runs, or by starting one when a slot allows. */
  schedule: (session: LiveSession) => void;
  /** Hand the outbox to the live runtime now. */
  flushOutbox: (session: LiveSession) => void;
  stop: (chatId: string) => Promise<void>;
  onTurnEnd: (session: LiveSession) => void;
  /** Save and publish. Reports a failed write itself and never rejects. */
  patchChat: (chatId: string, patch: Partial<Chat>) => Promise<void>;
}

export class ContextControl {
  private readonly bus: ContextControlDeps["bus"];
  private readonly store: ContextControlDeps["store"];
  private readonly slots: ContextControlDeps["slots"];
  private readonly usage: ContextControlDeps["usage"];
  private readonly harnessesNow: ContextControlDeps["harnesses"];
  private readonly genId: ContextControlDeps["genId"];
  private readonly now: ContextControlDeps["now"];
  private readonly mustGet: ContextControlDeps["mustGet"];
  private readonly emit: ContextControlDeps["emit"];
  private readonly controlTurns: ContextControlDeps["controlTurns"];
  private readonly schedule: ContextControlDeps["schedule"];
  private readonly flushOutbox: ContextControlDeps["flushOutbox"];
  private readonly stop: ContextControlDeps["stop"];
  private readonly onTurnEnd: ContextControlDeps["onTurnEnd"];
  private readonly patchChat: ContextControlDeps["patchChat"];

  constructor(deps: ContextControlDeps) {
    this.bus = deps.bus;
    this.store = deps.store;
    this.slots = deps.slots;
    this.usage = deps.usage;
    this.harnessesNow = deps.harnesses;
    this.genId = deps.genId;
    this.now = deps.now;
    this.mustGet = deps.mustGet;
    this.emit = deps.emit;
    this.controlTurns = deps.controlTurns;
    this.schedule = deps.schedule;
    this.flushOutbox = deps.flushOutbox;
    this.stop = deps.stop;
    this.onTurnEnd = deps.onTurnEnd;
    this.patchChat = deps.patchChat;
  }

  private get harnesses(): ReturnType<ContextControlDeps["harnesses"]> {
    return this.harnessesNow();
  }

  /**
   * Compact the session's context in place via the SDK's native `/compact`
   * command (summarize-and-continue, keeping the session id). Runs as a turn on
   * the existing subprocess; a notice marks it in the transcript. No-op guard is
   * unnecessary — an empty context compacts to nothing harmlessly.
   */
  async compact(chatId: string, focus?: string): Promise<void> {
    const session = this.mustGet(chatId);
    // An explicit focus wins; otherwise the app-wide standing one, so the meter
    // button and an agent's bare `compact_context` both honour it.
    const resolved = normalizeCompactFocus(focus) ?? (await this.defaultCompactFocus());
    await this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId,
      ts: this.now(),
      sessionId: session.sessionId,
      level: "info",
      // One transcript line; the focus itself keeps its shape on the way to the
      // adapter.
      text: resolved ? `Compacting context — keep: ${oneLineFocus(resolved)}` : "Compacting context…",
    });
    // A runtime whose compaction is a turn gets it queued like one: behind the
    // running turn, opening its own, and STARTING the session if it is not
    // live — handed to the adapter on the side, it was dropped by a session
    // that had not started and never showed the chat as busy.
    if (session.harnessSession && !this.controlTurns(session)) {
      this.reportRefusal(session, "compact", session.harnessSession.compact(resolved));
      return;
    }
    session.outbox.push({
      id: this.genId(),
      text: compactCommand(resolved),
      control: true,
      command: { kind: "compact", focus: resolved },
      priority: "next",
    });
    this.schedule(session);
  }

  /**
   * Say so when the live runtime will not do what it was just asked to. No turn fails with it, so nothing else would:
   * on Codex a refused `thread/compact/start` was an unhandled rejection, seen by the crash log alone, in a chat that
   * went on saying "Compacting context…". A row as well as the toast, because nobody is watching an automatic one.
   */
  reportRefusal(session: LiveSession, kind: NonNullable<OutboxItem["command"]>["kind"], asked: Promise<unknown>): void {
    const { chatId, harnessSession: runtime } = session;
    asked.catch((err: unknown) => {
      // The runtime is gone, and took the request with it. Whoever ended it has said so.
      if (session.harnessSession !== runtime) return log.debug(`${kind} cut off by the session's end`, { chatId, err });
      log.warn(`${kind} failed`, { chatId, harness: session.harnessKind, err });
      const detail = err instanceof Error ? err.message : String(err);
      this.bus.publish({ type: "error", chatId, message: `${kind} failed`, detail });
      void this.emit(session, {
        kind: "notice",
        id: this.genId(),
        chatId,
        ts: this.now(),
        sessionId: session.sessionId,
        level: "error",
        text: `${kind} failed: ${detail}`,
      });
    });
  }

  /** The standing compaction focus from settings, or undefined when none is set. */
  private async defaultCompactFocus(): Promise<string | undefined> {
    const settings = await this.store.settingsOrNull();
    return normalizeCompactFocus(settings?.autoCompact?.instructions);
  }

  /**
   * The token count past which THIS session's context should be compacted at
   * turn end, or undefined for "the model's own maximum". Per-model entries
   * beat the global per-chat limit; the per-model key is matched the way the
   * picker matches ids, so "opus[1m]" set in Settings still fires for a chat
   * whose runtime reported "claude-opus-4-8[1m]".
   */
  compactThreshold(
    session: LiveSession,
    settings: AppSettings | null,
  ): number | undefined {
    if ((settings?.autoCompact?.enabled ?? true) === false) return undefined;
    const perModel = settings?.autoCompact?.perModel ?? {};
    for (const id of [session.modelOverride, session.model]) {
      if (!id) continue;
      const hit = perModelThreshold(perModel, id);
      if (hit) return hit;
    }
    return settings?.harness?.contextLimits?.perChatTokens;
  }

  /**
   * Make the session about to take a message enforce the chat's CURRENT
   * threshold. Every runtime Dispatch ships fixes it at spawn — Claude accepts
   * `applyFlagSettings({ autoCompactWindow })` and changes nothing (measured:
   * a chat switched from a 100k-limit model to a 150k one kept compacting at
   * 100k), and Codex's `thread/settings/update` has no such field — so after a
   * model switch or a Settings edit the old limit kept firing. A provider that
   * implements `setContextTokenLimit` takes it live; otherwise the idle runtime
   * is retired and the message resumes it with the new one (context intact —
   * the same retire-and-resume the persona switch and idle sweep do).
   */
  async refreshContextLimit(session: LiveSession): Promise<void> {
    if (!session.started || session.turnOpen) return;
    if (!session.harnessSession) return;
    if (!RETIRABLE_STATUS.has(session.status) || session.outbox.length > 0) return;
    const settings = await this.store.settingsOrNull();
    const limit = this.compactThreshold(session, settings);
    // The window hint moves the trigger as surely as the limit does — but only
    // on a runtime that reads it, and the one sign of that is a session that
    // takes both live. Codex declares `nativeContextLimit` and ignores the
    // hint, so counting it there retired an idle Codex chat over a Claude-only
    // setting it never reads.
    const windowHint = settings?.autoCompact?.window;
    const live = session.harnessSession;
    const hintMoved = Boolean(live?.setContextTokenLimit) && windowHint !== session.compactWindowHint;
    if (limit === session.compactLimit && !hintMoved) {
      session.compactWindowHint = windowHint;
      return;
    }
    // A runtime that never reads the limit is held to it by the turn-end
    // check alone, which reads Settings live: just move the host's number.
    const caps = this.harnesses?.find(session.harnessKind)?.capabilities;
    if (!caps?.nativeContextLimit) {
      session.compactLimit = limit;
      session.compactWindowHint = windowHint;
      return;
    }
    if (live?.setContextTokenLimit) {
      try {
        // The adapter accepts a move its runtime would not notice (Claude:
        // two limits that clamp to one window) and refuses one it would.
        await live.setContextTokenLimit(limit, windowHint);
        session.compactLimit = limit;
        session.compactWindowHint = windowHint;
        return;
      } catch {
        /* fall through to the respawn */
      }
    }
    // Re-checked after the awaits: a message may have started the turn meanwhile.
    if (session.turnOpen || !RETIRABLE_STATUS.has(session.status)) return;
    // Quiet, like the idle sweep: a retired runtime is not a finished task.
    session.switching = true;
    await this.stop(session.chatId);
  }

  /**
   * Auto-compact when the last turn left the context past its threshold. The
   * broker's own trigger, applied identically to every provider — Claude also
   * has the SDK's native window-based trigger and Codex its
   * `model_auto_compact_token_limit`; this is the one that reads Settings.
   */
  async compactIfPastThreshold(session: LiveSession, ok: boolean): Promise<void> {
    // A compaction is a turn like any other; a pause holds it too.
    if (!ok || this.slots.pauseFor(session)) return;
    const settings = await this.store.settingsOrNull();
    const limit = this.compactThreshold(session, settings);
    if (!limit || (session.lastContextTokens ?? 0) < limit) return;
    // Already tried at this exact reading — see `autoCompactedAt`.
    if (session.autoCompactedAt === session.lastContextTokens) return;
    session.autoCompactedAt = session.lastContextTokens;
    const focus = normalizeCompactFocus(settings?.autoCompact?.instructions);
    if (session.harnessSession && !this.controlTurns(session)) {
      this.reportRefusal(session, "compact", session.harnessSession.compact(focus));
      return;
    }
    // Flushed now rather than scheduled: the caller is the turn end, which next
    // sees the runtime holding input and keeps the chat running for it.
    session.outbox.push({
      id: this.genId(),
      text: compactCommand(focus),
      control: true,
      command: { kind: "compact", focus },
      priority: "next",
    });
    this.flushOutbox(session);
  }

  /**
   * Clear the model's context via the SDK's native `/clear` command — starts the
   * next turn fresh. The persisted transcript (messages.jsonl) is intentionally
   * left intact; only the model's working context is reset. A notice records it.
   */
  clearContext(chatId: string): void {
    const session = this.mustGet(chatId);
    void this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId,
      ts: this.now(),
      sessionId: session.sessionId,
      level: "info",
      text: "Cleared the model's context (transcript kept).",
    });
    if (session.harnessSession && !this.controlTurns(session)) {
      // Codex has native compaction but no in-thread `/clear`: retire the native
      // thread and let the next user message create a fresh one. Dispatch's
      // transcript remains the durable conversation record.
      this.retireNativeSession(session);
      return;
    }
    // In-band where the runtime has it: the CLI keeps its process and every
    // MCP server it holds, where a retire-and-respawn would rebuild them all.
    session.outbox.push({
      id: this.genId(),
      text: "/clear",
      control: true,
      command: { kind: "clear" },
      priority: "next",
    });
    this.schedule(session);
  }

  /**
   * Retire the NATIVE session, keeping the Dispatch chat.
   *
   * The next user message spawns a fresh one, which is the only way a change
   * the provider cannot apply in place (a model on ACP) actually takes effect.
   * Dispatch's transcript is the durable conversation record, so nothing the
   * user can see is lost; what goes is the provider-side thread and the cost
   * baseline that belonged to it — measuring a fresh thread's `total_cost_usd`
   * against a dead one's total would understate its first turn.
   *
   * `clearContext` calls this too, so there is ONE implementation of "retire
   * the thread" rather than two copies that can drift.
   */
  retireNativeSession(session: LiveSession, why?: string): void {
    const live = session.harnessSession;
    if (!live) return;
    // DELIBERATELY NOT `switching = true`. That flag exists for `onDone` to
    // consume — it is what makes a stop during a harness/account switch settle
    // quietly instead of publishing a `done` attention item and a push. This
    // path never reaches `onDone`: the consumer only calls it while
    // `session.harnessSession === live` (see the stream loop), and the line
    // below clears that first. So the flag would never be read, would sit
    // `true` on a session object that outlives the turn, and would silently
    // swallow the NEXT genuine session-end notification for that chat.
    session.harnessSession = undefined;
    session.started = false;
    session.sessionId = undefined;
    this.usage.resetBaseline(session);
    session.managerGrant?.revoke();
    session.managerGrant = undefined;
    void live.dispose();
    // The retired runtime's in-flight manager waits go with it, as on `stop`.
    session.abortController?.abort();
    void this.patchChat(session.chatId, {
      sessionId: undefined,
      costBaselineUsd: undefined,
      tokenBaseline: undefined,
    });
    // Said out loud, because a silently restarted session looks like a chat
    // that forgot what it was doing. `clearContext` emits its own notice before
    // calling here, so it passes no reason and gets no second one.
    if (why) {
      void this.emit(session, {
        kind: "notice",
        id: this.genId(),
        chatId: session.chatId,
        ts: this.now(),
        level: "info",
        text: `Restarted the agent (${why}) — this provider cannot change it on a live session.`,
      });
    }
    this.onTurnEnd(session);
  }
}
