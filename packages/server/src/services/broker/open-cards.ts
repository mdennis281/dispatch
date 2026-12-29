/**
 * The cards a chat is waiting on: opening one, answering it, and what everyone
 * is told when it closes. A runtime's own prompts and the cards Dispatch raises
 * itself both live here. A plugin's approval card is on the same list, but only
 * {@link PluginApprovals} can close one.
 */
import {
  notesWithImages,
  readSshKeyRequest,
  withQuestionNotes,
  type AgentActivity,
  type ChatMessage,
  type ChatStatus,
  type ImageRef,
  type PermissionDecision,
  type PermissionRequest,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { HarnessQuestion, HarnessQuestionAnswer } from "../../harness/types.js";
import { MAIN_ACTOR } from "../metrics-activity.js";
import {
  answersOf,
  buildQuestionAnswer,
  managerCardTool,
  pickStr,
  questionSummary,
  questionTimeoutMessage,
  SELF_GATED_TOOLS,
  type ManagerCardCall,
  type ManagerCardTool,
  type PendingPermission,
  type PermissionActor,
  type PermissionResolution,
  type PermissionResult,
} from "./cards.js";
import type { LiveSession } from "./live-session.js";
import type { PostureLookup } from "./posture.js";
import type { TranscriptMedia } from "./transcript-media.js";

/** What opening and closing a card needs from the broker. */
export interface CardHost {
  bus: Pick<EventBus, "publish">;
  /** Every live session, by chat id. */
  sessions: ReadonlyMap<string, LiveSession>;
  /** Wait for a slot: the chat gave its own up when the card opened. */
  acquireSlot: (chatId: string, opts: { human?: boolean }) => Promise<void>;
  setStatus: (session: LiveSession, status: ChatStatus, activity?: AgentActivity) => void;
  /** Write a row to the chat's transcript and tell the client. */
  emit: (session: LiveSession, message: ChatMessage) => Promise<void>;
  genId: () => string;
  now: () => number;
}

/** What a card on the list says, whoever raised it. */
export interface OpenCard {
  request: PermissionRequest;
  attentionId: string;
  kind: "question" | "permission";
  /** The Attention Queue's line. */
  summary: string;
  /** The chat's status line while it waits. */
  label: string;
}

/**
 * Put a card in front of the human: the chat's status, the card, the queue entry,
 * in that order. Register the pending entry, its timer and its cancellation
 * FIRST — a caller that disappears during delivery must find something to resolve.
 */
export function publishCard(
  host: Pick<CardHost, "bus" | "setStatus" | "now">,
  session: LiveSession,
  { request, attentionId, kind, summary, label }: OpenCard,
): void {
  host.setStatus(session, "awaiting-input", { state: "awaiting", label, toolName: request.toolName });
  host.bus.publish({ type: "permission-request", chatId: session.chatId, request });
  host.bus.publish({
    type: "attention-add",
    item: {
      id: attentionId,
      chatId: session.chatId,
      kind,
      summary,
      projectId: session.projectId || undefined,
      permissionRequestId: request.id,
      createdAt: host.now(),
    },
  });
}

export interface OpenCardsDeps extends CardHost {
  media: Pick<TranscriptMedia, "resolveHarnessImages">;
  posture: Pick<PostureLookup, "rememberAutoAllow">;
}

export class OpenCards {
  private readonly host: Pick<CardHost, "bus" | "setStatus" | "now">;
  private readonly bus: OpenCardsDeps["bus"];
  private readonly sessions: OpenCardsDeps["sessions"];
  private readonly acquireSlot: OpenCardsDeps["acquireSlot"];
  private readonly setStatus: OpenCardsDeps["setStatus"];
  private readonly emit: OpenCardsDeps["emit"];
  private readonly genId: () => string;
  private readonly now: () => number;
  private readonly media: OpenCardsDeps["media"];
  private readonly posture: OpenCardsDeps["posture"];

  constructor(deps: OpenCardsDeps) {
    this.host = deps;
    this.bus = deps.bus;
    this.sessions = deps.sessions;
    this.acquireSlot = deps.acquireSlot;
    this.setStatus = deps.setStatus;
    this.emit = deps.emit;
    this.genId = deps.genId;
    this.now = deps.now;
    this.media = deps.media;
    this.posture = deps.posture;
  }

  /* ----------------------------------------------------------- opening */

  registerHarnessPermission(
    session: LiveSession,
    requestId: string,
    toolName: string,
    input: Record<string, unknown>,
    opts: { title?: string; displayName?: string; description?: string },
    questions?: HarnessQuestion[],
    /** The actor being blocked — a subagent's prompt is that run's wait. */
    runId: string = MAIN_ACTOR,
  ): void {
    // The waiting_human span opens HERE, beside the pending entry it belongs to,
    // rather than at the call sites — because there is another registration
    // path (`handlePermission`, for the cards the broker holds itself) and
    // pairing the span with the registration is the only shape in which a
    // future one can't quietly go untimed.
    session.activity.blocked(runId, requestId, "waiting_human", toolName, this.now());
    const card = this.toolCard(session, requestId, toolName, input, opts);

    session.pendingPermissions.set(requestId, {
      harnessSession: session.harnessSession,
      questions,
      toolName,
      input,
      request: card.request,
      attentionId: card.attentionId,
    });
    publishCard(this.host, session, card);
  }

  /** The card a tool call gets, whether the harness holds it or the broker does. */
  private toolCard(
    session: LiveSession,
    requestId: string,
    toolName: string,
    input: Record<string, unknown>,
    opts: { title?: string; displayName?: string; description?: string },
  ): OpenCard {
    // AskUserQuestion rides the permission channel but is a *question*, not a
    // scary permission gate — categorize it so the triage list shows the
    // question tone/label and the dedicated `question` branch is reachable.
    const isQuestion = toolName === "AskUserQuestion";
    const summary = isQuestion ? questionSummary(input) : (opts.title ?? `Permission: ${toolName}`);
    return {
      request: {
        id: requestId,
        chatId: session.chatId,
        toolName,
        input,
        displayName: opts.displayName,
        title: opts.title,
        description: opts.description,
        createdAt: this.now(),
      },
      attentionId: `att-perm-${requestId}`,
      kind: isQuestion ? "question" : "permission",
      summary,
      label: isQuestion ? summary : (opts.title ?? `Allow ${toolName}?`),
    };
  }

  handlePermission(
    session: LiveSession,
    toolName: string,
    input: Record<string, unknown>,
    opts: {
      title?: string;
      displayName?: string;
      description?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      call?: ManagerCardCall;
    },
  ): Promise<PermissionResult> {
    // A SELF-GATED tool asks for itself, in its own words, with its own card —
    // `spawn_chat` cannot create anything until `consentToSpawn` returns approved.
    // Prompting at this layer too would ask the human twice for one decision in
    // ask-y modes, and a deny HERE would skip the handler entirely, taking with it
    // the "declined — don't retry" answer the tool exists to give. So the generic
    // gate steps aside and the specific one stands. This is not a hole: the tool's
    // own gate is unconditional, and unlike this one it also holds under
    // bypassPermissions, where `canUseTool` is never consulted at all.
    if (SELF_GATED_TOOLS.has(toolName)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    const requestId = this.genId();
    const card = this.toolCard(session, requestId, toolName, input, opts);

    // Attributed to the main loop: `canUseTool` is handed a tool name and its
    // input and nothing else, so this path has no parent run id to offer. A
    // subagent's prompt therefore reads as the chat waiting, which is true of
    // the chat even when it isn't the whole truth about the run.
    session.activity.blocked(MAIN_ACTOR, requestId, "waiting_human", toolName, this.now());

    return new Promise<PermissionResult>((resolve) => {
      const pending: PendingPermission = {
        resolve,
        toolName,
        input,
        request: card.request,
        attentionId: card.attentionId,
        timeoutMs: opts.timeoutMs,
        call: opts.call,
      };
      session.pendingPermissions.set(requestId, pending);
      if (opts.signal) {
        const abort = (): void => {
          this.resolvePermission(requestId, {
            decision: "deny",
            message: "Question caller disconnected before an answer was submitted.",
          });
        };
        pending.abortListener = () => opts.signal?.removeEventListener("abort", abort);
        if (opts.signal.aborted) {
          abort();
          return;
        }
        opts.signal.addEventListener("abort", abort, { once: true });
      }
      this.armQuestionTimeout(session, requestId, pending);
      // Register cancellation and the resolver BEFORE publishing the card. A
      // caller that disappears during delivery now resolves and removes it,
      // instead of leaving a clickable question nobody is listening to.
      publishCard(this.host, session, card);
    });
  }

  /** Start (or restart) the inactivity clock owned by one pending question. */
  private armQuestionTimeout(
    session: LiveSession,
    requestId: string,
    pending: PendingPermission,
  ): void {
    if (!pending.timeoutMs) return;
    if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
    pending.timeoutTimer = setTimeout(() => {
      this.resolvePermission(requestId, {
        decision: "deny",
        message: questionTimeoutMessage(pending.timeoutMs!),
      });
    }, pending.timeoutMs);
  }

  /**
   * Every still-open permission request across all live sessions. A permission
   * card is synthesized client-side from the transient `permission-request`
   * event and is only persisted once resolved, so a (re)connecting client
   * re-materializes its open cards from this snapshot — otherwise a reconnect
   * mid-tool leaves a badge whose card is gone and the tool unanswerable.
   */
  pendingPermissionSnapshot(): PermissionRequest[] {
    const out: PermissionRequest[] = [];
    for (const session of this.sessions.values()) {
      for (const p of session.pendingPermissions.values()) out.push(p.request);
    }
    return out;
  }

  /** The ids of this chat's open cards, oldest first. */
  openIds(session: LiveSession): string[] {
    return [...session.pendingPermissions.keys()];
  }

  /* --------------------------------------------------------- answering */

  /** Answer a permission request; resolves the blocked `canUseTool` promise. */
  resolvePermission(
    requestId: string,
    resolution: PermissionResolution,
    /**
     * `human: true` when a PERSON produced this resolution — the permission
     * card, a question answered or declined in the UI. The other callers of
     * this resolver (an inactivity timeout, a caller that went away, a new
     * message retiring stale questions) are not a person, and must not buy the
     * chat the human tier when it re-acquires its slot.
     */
    opts: {
      human?: boolean;
      /** Images the human attached to their answer, recorded on the row. */
      images?: ImageRef[];
    } = {},
  ): boolean {
    for (const session of this.sessions.values()) {
      const pending = session.pendingPermissions.get(requestId);
      if (!pending) continue;
      // A plugin approval is answered ONLY through `answerPluginApproval`, which
      // checks who is answering. This resolver takes no actor, and is also what
      // timeouts and teardowns call — so it must never be able to grant one.
      if (pending.pluginApproval) return false;
      session.pendingPermissions.delete(requestId);
      if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
      pending.abortListener?.();

      // The answer is handed over only once the chat has a slot again — it gave
      // its own up when the card opened. Asked BEFORE the human-wait span is
      // released: with nothing else open on the actor, releasing first would
      // open a `generating` span and read as occupied, and the gate would wave
      // the chat through. A human answer goes first (tier 0); a timeout or a
      // retired question is an ordinary resume.
      const admitted = this.acquireSlot(session.chatId, { human: opts.human === true });
      session.activity.unblocked(requestId, this.now());
      const answer = () => {
        if (pending.harnessSession) {
          pending.harnessSession.resolvePermission(requestId, resolution);
        } else {
          const result: PermissionResult =
            resolution.decision === "allow"
              ? { behavior: "allow", updatedInput: resolution.updatedInput ?? pending.input }
              : { behavior: "deny", message: resolution.message ?? "Denied by user." };
          pending.resolve?.(result);
        }
      };
      void admitted.then(answer, answer);
      if (resolution.decision === "allow" && resolution.remember) {
        void this.posture.rememberAutoAllow(pending.toolName);
      }

      this.recordResolvedPermission(
        session,
        requestId,
        pending,
        resolution.decision,
        resolution.message,
        answersOf(resolution.updatedInput),
        opts.images,
      );
      return true;
    }
    return false;
  }

  private recordResolvedPermission(
    session: LiveSession,
    requestId: string,
    pending: PendingPermission,
    decision: PermissionDecision,
    message?: string,
    /**
     * The `answers` map (question text → chosen value) an AskUserQuestion was
     * resolved with. Merged onto the PERSISTED input so the transcript card can
     * show each answer under the question it belongs to. `message` is a single
     * ` · `-joined line built for a one-line summary — the answers themselves
     * can contain that separator, so it can't be split back apart.
     */
    answers?: Record<string, string>,
    images?: ImageRef[],
  ): void {
      void this.emit(session, {
        kind: "permission",
        id: this.genId(),
        chatId: session.chatId,
        ts: this.now(),
        sessionId: session.sessionId,
        requestId,
        toolName: pending.toolName,
        input: answers ? { ...pending.input, answers } : pending.input,
        decision,
        displayName: pending.request.displayName,
        title: pending.request.title,
        description: pending.request.description,
        message,
        ...(images?.length ? { images } : {}),
      });
      this.bus.publish({
        type: "permission-resolved",
        chatId: session.chatId,
        requestId,
        decision,
      });
      this.bus.publish({
        type: "attention-resolve",
        id: pending.attentionId,
        chatId: session.chatId,
      });

      if (session.pendingPermissions.size === 0 && session.status === "awaiting-input") {
        this.setStatus(session, "running", {
          state: decision === "allow" ? "tool" : "responding",
        });
      }
  }

  /**
   * Why `actor` may not ANSWER this pending card, or undefined when it may.
   * Today one card is restricted: an SSH key grant, which hands a credential
   * to a chat. Only the owner — signed in, or the one local person on an
   * install without sign-in — may approve one, matching Settings → SSH keys,
   * where every grant is owner-only. No actor means a remote caller (an
   * integration token, a plugin): refused. Declining is never restricted; it
   * grants nothing.
   *
   * `answerQuestion` enforces this itself, so a caller that forgets to ask
   * still can't approve; callers ask first only to report WHY.
   */
  answerRefusal(requestId: string, actor?: PermissionActor): string | undefined {
    for (const session of this.sessions.values()) {
      const pending = session.pendingPermissions.get(requestId);
      if (!pending || !readSshKeyRequest(pending.input)) continue;
      if (!actor) return "An SSH key grant can only be approved by a person in Dispatch. Decline it, or answer it in the app.";
      if (!actor.owner) return "Only the owner can grant an SSH key. Ask them to answer this card, or decline it.";
    }
    return undefined;
  }

  /**
   * Answer an AskUserQuestion prompt. AskUserQuestion arrives over the same
   * `canUseTool` channel as a permission, but the answer must ride back as the
   * tool's ALLOW result with an `answers` map merged onto the original input
   * (see {@link buildQuestionAnswer}) — otherwise the CLI tool reports the
   * question as unanswered and the model can't act on the choice. Returns false
   * if no pending request matches `requestId`.
   */
  answerQuestion(
    requestId: string,
    given: {
      optionId?: string;
      answer?: string;
      notes?: string;
      images?: ImageRef[];
      answers?: {
        questionIndex: number;
        optionId?: string;
        answer?: string;
        notes?: string;
        images?: ImageRef[];
      }[];
    },
    /** Who is answering — the SPA's socket only. Absent for every remote caller. */
    actor?: PermissionActor,
  ): boolean {
    for (const session of this.sessions.values()) {
      const pending = session.pendingPermissions.get(requestId);
      if (!pending) continue;
      // `answer-question` would otherwise ALLOW whatever card the id names.
      if (pending.pluginApproval) return false;
      // A credential grant needs the owner, whichever path the answer took.
      if (this.answerRefusal(requestId, actor)) return false;
      // Images pasted into the notes become absolute paths INSIDE the notes:
      // both delivery paths below carry notes into the one answer string the
      // model sees, and nothing else on that string survives the trip.
      const fold = <T extends { notes?: string; images?: ImageRef[] }>(a: T): T => ({
        ...a,
        notes: notesWithImages(
          pickStr(a.notes),
          (this.media.resolveHarnessImages(session.chatId, a.images) ?? []).map((img) => img.path),
        ),
      });
      const answer = { ...fold(given), answers: given.answers?.map(fold) };
      const images = [given.images ?? [], ...(given.answers ?? []).map((a) => a.images ?? [])].flat();
      if (pending.harnessSession && pending.questions) {
        const submitted = answer.answers?.length
          ? answer.answers
          : [{ questionIndex: 0, optionId: answer.optionId, answer: answer.answer, notes: answer.notes }];
        const answers: HarnessQuestionAnswer[] = submitted.flatMap((item) => {
          const question = pending.questions?.[item.questionIndex];
          const selected = item.answer ?? item.optionId;
          const values =
            question?.multiSelect && item.answer
              ? item.answer.split(",").map((value) => value.trim()).filter(Boolean)
              : selected
                ? [selected]
                : [];
          return question && values.length
            ? [{ questionId: question.id, selected: values, notes: item.notes }]
            : [];
        });
        session.pendingPermissions.delete(requestId);
        // Same gate as `resolvePermission`: the answer waits for a slot.
        const admitted = this.acquireSlot(session.chatId, { human: true });
        const harness = pending.harnessSession;
        const deliver = () => harness.resolveQuestion(requestId, answers);
        void admitted.then(deliver, deliver);
        // The harness owns the wire shape, but the transcript row still needs
        // the per-question answers — keyed exactly as the non-harness path keys
        // them, by question text, so the card looks them up the same way.
        const byQuestion: Record<string, string> = {};
        // The one-line summary the card and the attention list show: each
        // value with its notes, and
        // the question's header in front only when there were several. The
        // bare `answer.answer` this used to record is empty for a multi-question
        // answer and drops the notes on a single one.
        const summary: string[] = [];
        for (const a of answers) {
          const q = pending.questions?.find((x) => x.id === a.questionId);
          const value = withQuestionNotes(a.selected.join(", "), a.notes);
          if (q?.question) byQuestion[q.question] = value;
          summary.push(q?.header && answers.length > 1 ? `${q.header}: ${value}` : value);
        }
        this.recordResolvedPermission(
          session,
          requestId,
          pending,
          "allow",
          summary.length ? summary.join(" · ") : answer.answer,
          Object.keys(byQuestion).length ? byQuestion : undefined,
          images,
        );
        return true;
      }
      const { updatedInput, message } = buildQuestionAnswer(pending.input, answer);
      return this.resolvePermission(
        requestId,
        {
          decision: "allow",
          updatedInput,
          message: message ?? answer.answer,
        },
        { human: true, images },
      );
    }
    return false;
  }

  /** Reset a manager ask_user inactivity timeout after a card interaction. */
  touchQuestion(chatId: string, requestId: string): boolean {
    const session = this.sessions.get(chatId);
    const pending = session?.pendingPermissions.get(requestId);
    if (!session || !pending || pending.toolName !== "AskUserQuestion") return false;
    this.armQuestionTimeout(session, requestId, pending);
    return true;
  }

  /**
   * Decline an AskUserQuestion without answering. Resolves the pending request
   * as a DENY so the CLI tool reports it declined and the model continues on its
   * own judgement, rather than acting on a fabricated selection. Returns false if
   * no pending request matches `requestId`.
   */
  declineQuestion(requestId: string, message?: string): boolean {
    for (const session of this.sessions.values()) {
      const pending = session.pendingPermissions.get(requestId);
      if (!pending) continue;
      if (pending.pluginApproval) return false;
      return this.resolvePermission(
        requestId,
        { decision: "deny", message: message ?? "The user declined to answer this question." },
        { human: true },
      );
    }
    return false;
  }

  /**
   * Implicitly decline every pending AskUserQuestion on this session. A new user
   * message is itself a form of declining: the blocked question(s) must resolve
   * for the turn to consume the message, and answering-by-message would be a lie.
   * Non-question permission gates are left untouched.
   */
  declinePendingQuestions(session: LiveSession, message: string): void {
    for (const [requestId, p] of session.pendingPermissions) {
      if (p.toolName !== "AskUserQuestion") continue;
      this.resolvePermission(requestId, { decision: "deny", message });
    }
  }

  /* ------------------------------------- calls that gave up on a card */

  /** A tool call started. If it is one that waits on a card, remember it until it ends. */
  noteCall(session: LiveSession, toolUseId: string, toolName: string): void {
    const cardTool = managerCardTool(toolName);
    if (cardTool) session.cardCalls.set(toolUseId, cardTool);
  }

  /** A tool call ended. If it was waiting on a card and failed, see {@link abandonCards}. */
  noteCallEnd(session: LiveSession, toolUseId: string, ok: boolean): void {
    const cardTool = session.cardCalls.get(toolUseId);
    session.cardCalls.delete(toolUseId);
    if (cardTool && !ok) this.abandonCards(session, cardTool);
  }

  /**
   * After a call of this kind FAILED: mark its card abandoned, but only when
   * it is unambiguous which card that is (see {@link ManagerCardCall}).
   *
   * The bridge never learns a card's tool-use id, so this reasons from what is
   * still in flight. Most failures never opened a card: a bad screenshot path,
   * a schema error. If another call of the same tool is still running, the
   * open card may be ITS card. Flagging it would send the human's answer twice,
   * the second copy claiming the call had failed. So nothing is marked. Once no
   * call of the tool is in flight, every card of it still open belongs to a call
   * that already got its result, so they are all abandoned. That also covers two
   * parallel reviews that both hit the deadline.
   *
   * The card is left up on purpose. The human may be mid-answer, and the
   * answer is still worth having; it just has to travel as a message.
   */
  private abandonCards(session: LiveSession, tool: ManagerCardTool): void {
    for (const inFlight of session.cardCalls.values()) {
      if (inFlight === tool) return;
    }
    for (const pending of session.pendingPermissions.values()) {
      if (pending.call?.tool === tool) pending.call.abandoned = true;
    }
  }

  /**
   * At turn end: every card call still in flight belongs to a turn nobody is
   * reading any more, so its card is abandoned even though the call never
   * failed.
   *
   * This is the second way a card's call goes away without the bridge hearing
   * about it (the first is the deadline in {@link ManagerCardCall}). Codex's
   * `exec` cell backgrounds a `tools/call` that runs past ~30s and hands the
   * model "Script running with cell ID N" instead of a result; the model can
   * `wait` on the cell, but it gives up after a few rounds and ends the turn
   * with the card still up. When the human answered 12 minutes later
   * (2026-09-21, PR #599's review card), the call SUCCEEDED — Codex completed
   * the item `ok:true`, so {@link abandonCards} never ran — into a finished turn,
   * and the next turn's model still believed it was waiting for a verdict.
   *
   * The in-flight ids are dropped here so that late success, when it does
   * arrive, is not mistaken for a live call by the tool-result handler.
   */
  abandonOrphanedCards(session: LiveSession): void {
    if (!session.cardCalls.size) return;
    const orphaned = new Set(session.cardCalls.values());
    session.cardCalls.clear();
    for (const pending of session.pendingPermissions.values()) {
      if (pending.call && orphaned.has(pending.call.tool)) pending.call.abandoned = true;
    }
  }

  /* ---------------------------------------------------------- teardown */

  /**
   * Deny + clear every pending permission on a teardown path (stop/fork/error/
   * interrupt). Unlike the normal `resolvePermission`, these are forced, so we
   * also publish the `permission-resolved` + `attention-resolve` UI events that
   * unstick the client's permission card and clear the global Attention Queue.
   */
  drainPendingPermissions(session: LiveSession, message: string): void {
    for (const [requestId, p] of session.pendingPermissions) {
      if (p.pluginApproval) {
        // The session the card was shown through is going away, and with it the
        // card. That is nobody's "no" — the plugin hears `cancelled`.
        p.pluginApproval.close("cancelled", { teardown: true });
        continue;
      }
      if (p.timeoutTimer) clearTimeout(p.timeoutTimer);
      p.abortListener?.();
      session.activity.unblocked(requestId, this.now());
      if (p.harnessSession) {
        p.harnessSession.resolvePermission(requestId, { decision: "deny", message });
      } else {
        p.resolve?.({ behavior: "deny", message });
      }
      this.bus.publish({
        type: "permission-resolved",
        chatId: session.chatId,
        requestId,
        decision: "deny",
      });
      this.bus.publish({
        type: "attention-resolve",
        id: p.attentionId,
        chatId: session.chatId,
      });
    }
    session.pendingPermissions.clear();
  }
}
