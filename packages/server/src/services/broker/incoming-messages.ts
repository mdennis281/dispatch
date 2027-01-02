/**
 * A message on its way to a chat's runtime: whether it waits for the turn, what is refused, the transcript row it
 * leaves, and what the model is given with it that nobody typed. Getting a turn started for it is the scheduler's job.
 */
import type { ChatMessage, ChatStatus, MessagePart, SendMode } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import type { MemoryService } from "../memory.js";
import type { ContextControl } from "./context-control.js";
import type { LiveSession, MessagePriority, SendOptions, SurfacedMemory } from "./live-session.js";
import { channelReminder, peerReminder, splitAttachments } from "./message-text.js";
import type { OpenCards } from "./open-cards.js";
import type { SessionBrokerOptions } from "./options.js";
import type { PostureSetters } from "./posture-setters.js";
import type { PostureLookup } from "./posture.js";
import type { SlotRules } from "./slot-rules.js";
import type { TranscriptMedia } from "./transcript-media.js";
import type { UsageLedger } from "./usage-ledger.js";

export interface IncomingMessagesDeps {
  store: Pick<Store, "patchChat" | "chatOrNull">;
  slots: Pick<SlotRules, "isTurnLive">;
  posture: Pick<PostureLookup, "refreshInheritedPosture">;
  setters: Pick<PostureSetters, "applyEffort">;
  context: Pick<ContextControl, "refreshContextLimit">;
  cards: Pick<OpenCards, "declinePendingQuestions">;
  media: Pick<TranscriptMedia, "describeAttachedFiles">;
  usage: Pick<UsageLedger, "recordUse">;
  memory: () => Pick<MemoryService, "surfaceFor"> | undefined;
  agentContext: () => SessionBrokerOptions["agentContext"];
  genId: () => string;
  now: () => number;
  /** The live session, or a throw naming the chat. */
  mustGet: (chatId: string) => LiveSession;
  /** Write a transcript row, on the session's write chain. */
  emit: (session: LiveSession, message: ChatMessage) => Promise<void>;
  setStatus: (session: LiveSession, status: ChatStatus) => void;
  /** Stop the running turn. `keepWaiting`: leave what the runtime still holds. */
  interrupt: (chatId: string, keepWaiting: boolean) => Promise<boolean>;
  /** Throws unless the chat's provider can run it. */
  assertProviderAvailable: (session: LiveSession) => Promise<void>;
  /** Take back the "your turn" item, if one is up. */
  resolveIdleAttention: (session: LiveSession) => void;
  /** Get the outbox to the runtime: into the turn that runs, or by starting one when a slot allows. */
  schedule: (session: LiveSession) => void;
}

export class IncomingMessages {
  private readonly store: IncomingMessagesDeps["store"];
  private readonly slots: IncomingMessagesDeps["slots"];
  private readonly posture: IncomingMessagesDeps["posture"];
  private readonly setters: IncomingMessagesDeps["setters"];
  private readonly context: IncomingMessagesDeps["context"];
  private readonly cards: IncomingMessagesDeps["cards"];
  private readonly media: IncomingMessagesDeps["media"];
  private readonly usage: IncomingMessagesDeps["usage"];
  private readonly memoryNow: IncomingMessagesDeps["memory"];
  private readonly agentContextNow: IncomingMessagesDeps["agentContext"];
  private readonly genId: IncomingMessagesDeps["genId"];
  private readonly now: IncomingMessagesDeps["now"];
  private readonly mustGet: IncomingMessagesDeps["mustGet"];
  private readonly emit: IncomingMessagesDeps["emit"];
  private readonly setStatus: IncomingMessagesDeps["setStatus"];
  private readonly interrupt: IncomingMessagesDeps["interrupt"];
  private readonly assertProviderAvailable: IncomingMessagesDeps["assertProviderAvailable"];
  private readonly resolveIdleAttention: IncomingMessagesDeps["resolveIdleAttention"];
  private readonly schedule: IncomingMessagesDeps["schedule"];

  constructor(deps: IncomingMessagesDeps) {
    this.store = deps.store;
    this.slots = deps.slots;
    this.posture = deps.posture;
    this.setters = deps.setters;
    this.context = deps.context;
    this.cards = deps.cards;
    this.media = deps.media;
    this.usage = deps.usage;
    this.memoryNow = deps.memory;
    this.agentContextNow = deps.agentContext;
    this.genId = deps.genId;
    this.now = deps.now;
    this.mustGet = deps.mustGet;
    this.emit = deps.emit;
    this.setStatus = deps.setStatus;
    this.interrupt = deps.interrupt;
    this.assertProviderAvailable = deps.assertProviderAvailable;
    this.resolveIdleAttention = deps.resolveIdleAttention;
    this.schedule = deps.schedule;
  }

  private get memory(): ReturnType<IncomingMessagesDeps["memory"]> {
    return this.memoryNow();
  }
  private get agentContext(): ReturnType<IncomingMessagesDeps["agentContext"]> {
    return this.agentContextNow();
  }

  /**
   * Send a user message. Starts a turn if the session is idle (subject to the
   * active-session cap → `queued`); injects as steering if a turn is running.
   */
  async sendMessage(
    chatId: string,
    text: string,
    opts: SendOptions | MessagePriority = {},
  ): Promise<void> {
    const session = this.mustGet(chatId);
    // What a mid-turn send DOES, decided before anything is prepared. A parked
    // message must not decline this turn's question cards, must not reset the PR
    // dot and must not be composed against a posture the turn it eventually joins
    // has moved on from — so the request is stashed and every line below is
    // re-run at flush. See `LiveSession.pendingSends`.
    const sendMode: SendMode = (typeof opts === "string" ? undefined : opts.sendMode) ?? "steer";
    if (sendMode !== "steer" && this.slots.isTurnLive(session)) {
      session.pendingSends.push({
        text,
        // The mode is dropped: the flush re-enters this method once the turn has
        // settled, and carrying it through would park the message a second time,
        // forever.
        opts: { ...(typeof opts === "string" ? { priority: opts } : opts), sendMode: undefined },
      });
      // Cutting in is queueing plus a stop — the flush hangs off settlement
      // either way. So an interrupt the provider can't honour (no streaming input,
      // a turn that ended in the same tick) degrades to a queue, and so does one of
      // a turn still starting: a stop there drops messages nobody asked to drop.
      if (sendMode === "interrupt" && session.harnessSession && !session.opening) await this.interrupt(chatId, true);
      // Re-publish so the composer's "N waiting" chip appears now rather than at
      // this session's next status change of its own — same reason `schedule`
      // re-publishes for the steering chip.
      this.setStatus(session, session.status);
      return;
    }
    // Refused BEFORE the user row is written. A send that starts a turn on a
    // provider that cannot run it would otherwise land in the transcript as a
    // message nobody answered, sit in the outbox, and fail at turn start — and
    // the composer would already have cleared the draft. A send that steers a
    // LIVE turn is let through: the provider is evidently running it.
    if (!this.slots.isTurnLive(session)) await this.assertProviderAvailable(session);
    // A fast Send after selecting a persona must wait for the idle runtime to retire.
    if (session.personaChange) await session.personaChange.catch(() => {});
    // A model switch or Settings edit moved this chat's compact threshold.
    await this.context.refreshContextLimit(session);
    // Before the user row is written, not only in `buildOptions`: the row below
    // is stamped `effort: session.effort`, and on an unpinned chat's FIRST turn
    // of a session that was still `create()`'s placeholder — so the transcript
    // said `medium` while the session started at the app's `high`. Cheap: it
    // returns at once when every field is pinned.
    await this.posture.refreshInheritedPosture(session);
    const o: SendOptions = typeof opts === "string" ? { priority: opts } : opts;
    if (o.effort) this.setters.applyEffort(session, o.effort);

    // A fresh user message supersedes any completed PR watch: the green "PR done"
    // dot resets so the chat reads as active again (the imminent turn flips it to
    // the pulsing running state). Persisted alongside the live flag so the reset
    // survives a reload too — otherwise a chat you'd already resumed past its
    // merge would go back to reading "PR done" the next time it rehydrated.
    session.prWatchSettled = false;
    const userMessageAt = this.now();
    session.writeChain = session.writeChain.catch(() => {}).then(async () => {
      try {
        await this.store.patchChat(chatId, { lastUserMessageAt: userMessageAt });
      } catch {
        /* best-effort: worst case the dot reads stale until the next write */
      }
    });

    // A message sent while a question is pending is an implicit decline: unblock
    // the AskUserQuestion(s) so this message can be consumed as the real reply.
    if (!o.keepPendingQuestions) {
      this.cards.declinePendingQuestions(
        session,
        "The user dismissed this question and replied with a message instead.",
      );
    }

    const steering = this.slots.isTurnLive(session);
    const id = this.genId();

    // Auto-surface the durable memories most relevant to THIS turn: a
    // <system-reminder> prepended to the SDK message, and a collapsed `context`
    // part on the transcript row so what was injected is auditable rather than
    // invisible. Once-per-session per memory, best-effort — a lookup failure
    // must never block the turn.
    //
    // Resolved BEFORE the row is emitted, because a row can't be patched after
    // the fact (transcripts are append-only). That costs the row a local memory
    // search's worth of latency; the alternative is a transcript that silently
    // omits context the model was given, which is the exact opacity this whole
    // parts mechanism exists to remove.
    const memory = await this.surfaceMemory(session, text);
    // Resolved BEFORE the row too, for the same reason: both ride to the model
    // invisibly, and the row is the only place the human can ever see them.
    const { images: pictures, files } = splitAttachments(o.images);
    const fileContext = files.length
      ? await this.media.describeAttachedFiles(chatId, files)
      : undefined;
    // Cleared when the runtime has it, not here: a Stop can still drop this message.
    const moveContext = (await this.store.chatOrNull(chatId))?.terminalMoved;
    const peerContext = o.peer
      ? peerReminder(o.peer)
      : o.channel
        ? channelReminder(o.channel)
        : undefined;
    // A peer/channel turn keeps its text part even when empty (an image-only
    // send): the sender card is drawn per text part, and with none the row lost
    // its "from another chat" header the moment it gained a context part.
    const given = o.parts ?? (peerContext ? [{ kind: "text" as const, text }] : undefined);
    const parts = this.messageParts(text, given, memory, [
      ...(peerContext
        ? [{ label: o.peer ? "Sender attribution — another chat" : "Sender attribution — integration", text: peerContext }]
        : []),
      ...(fileContext ? [{ label: "Attachment paths", text: fileContext }] : []),
      ...(moveContext ? [{ label: "Terminal location changed", text: moveContext }] : []),
    ]);

    await this.emit(session, {
      kind: "user",
      id,
      chatId,
      ts: this.now(),
      turn: session.turn,
      sessionId: session.sessionId,
      text,
      images: o.images,
      effort: session.effort,
      steering: steering || undefined,
      // Only ever stamped for a turn the human did NOT type. Ordinary sends stay
      // unstamped: absence already means human on every row ever written, and
      // backfilling `"human"` would be a wide diff for no behaviour.
      ...(o.peer ? { origin: "peer" as const, peer: o.peer } : {}),
      ...(o.channel ? { origin: "channel" as const, channel: o.channel } : {}),
      ...(parts ? { parts } : {}),
      ...(o.clientId ? { clientId: o.clientId } : {}),
    });

    // A persona change can begin during memory, transcript, or image preparation.
    // Wait again at the last async boundary: queueing into a retiring input loses
    // the message even though its user row has already been persisted.
    while (session.personaChange) await session.personaChange.catch(() => {});
    this.resolveIdleAttention(session);
    session.outbox.push({
      id,
      text,
      images: pictures.length ? pictures : undefined,
      fileContext,
      memoryContext: memory?.block,
      peerContext,
      moveContext,
      peer: o.peer,
      channel: o.channel,
      parts: o.parts,
      priority: o.priority ?? "next",
    });
    this.schedule(session);
    // AFTER schedule: the message is in the runtime's input by now, so a wait
    // that ends on this notification returns to a turn that already has the
    // message queued behind the tool result — never to one still waiting on it.
    if (steering) this.notifySteer(session);
  }

  /**
   * Wake every blocking wait this session has open. Listeners are snapshotted
   * first because a woken wait disposes its own registration synchronously.
   */
  private notifySteer(session: LiveSession): void {
    for (const listener of [...session.steerListeners]) {
      try {
        listener();
      } catch {
        /* a wait's listener must not break the send that woke it */
      }
    }
  }

  /**
   * Rank this project's durable memories against a turn's text and return an
   * invisible `<system-reminder>` block for the SDK message when relevant,
   * not-yet-surfaced ones clear the bar. Records only the memories given IN FULL
   * (`names`) so each body pushes at most once per session; the pointer-tier ones
   * (`pointed`) stay eligible, so a memory first seen as a one-liner can still
   * arrive whole on a later turn that matches it strongly. Best-effort: any
   * failure (or no memory service / no project) yields undefined and the turn
   * proceeds normally.
   */
  private async surfaceMemory(
    session: LiveSession,
    text: string,
  ): Promise<SurfacedMemory | undefined> {
    if (!this.memory || !session.projectId || !text.trim()) return undefined;
    try {
      // Resolved per turn, not per session: a budget raised mid-conversation
      // should apply to the next message, not to the next chat you open.
      const ctx = await this.agentContext?.(session.projectId);
      const surfaced = await this.memory.surfaceFor(session.projectId, text, {
        exclude: session.surfacedMemories,
        limit: ctx?.memory.surfaceLimit.effective,
        fullLimit: ctx?.memory.fullLimit.effective,
        charBudget: ctx?.memory.charBudget.effective,
      });
      if (!surfaced) return undefined;
      // Two tiers, recorded distinctly: `surfaced` got its full body into the
      // turn, `pointed` got only its name. Collapsing them would make a memory
      // that is merely ADJACENT to the work look as used as one that was read.
      for (const name of surfaced.names) {
        this.usage.recordUse(session, { category: "memory", identifier: name, detail: "surfaced" });
      }
      for (const name of surfaced.pointed) {
        this.usage.recordUse(session, { category: "memory", identifier: name, detail: "pointed" });
      }
      for (const name of surfaced.names) session.surfacedMemories.add(name);
      return surfaced;
    } catch {
      return undefined;
    }
  }

  /**
   * The authorship breakdown to persist on a user row, or undefined when there's
   * nothing to break down — a plain typed message with no injected context keeps
   * rendering exactly as it always has, and writes no extra bytes.
   *
   * Caller-supplied parts (a launched task's briefing) already satisfy
   * `composeMessageText(parts) === text`; the memory block is appended as a
   * `context` part, which composeMessageText would append to the text too. That
   * is deliberate: the block is NOT in `text` (it's prepended to the SDK message
   * separately, and only for the model), so it is marked `context` and the
   * renderer keeps it collapsed and out of the message body.
   */
  private messageParts(
    text: string,
    given: MessagePart[] | undefined,
    memory: SurfacedMemory | undefined,
    extra: { label: string; text: string }[] = [],
  ): MessagePart[] | undefined {
    if (!memory && !extra.length) return given;
    const parts: MessagePart[] = [
      ...(given ?? (text ? [{ kind: "text" as const, text }] : [])),
    ];
    // After the message, whatever order they reach the model in (attribution
    // and memory prefix it, the attachment note trails it — see `outboxText`):
    // the human's words lead the row, and the disclosures follow as one block.
    for (const e of extra) parts.push({ kind: "context", label: e.label, text: e.text });
    if (memory) {
      const count = memory.names.length + memory.pointed.length;
      const detail = memory.names.length ? `${memory.names.length} in full` : "names only";
      parts.push({
        kind: "context",
        label: `${count} project ${count === 1 ? "memory" : "memories"} surfaced — ${detail}`,
        text: memory.block,
      });
    }
    return parts;
  }
}
