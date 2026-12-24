/**
 * A plugin's approval requests: one decision on a permission card that only the
 * owner can answer. The card sits on the same list as every other open card, and
 * every path but {@link PluginApprovals.answerPluginApproval} refuses it.
 */
import {
  PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS,
  PLUGIN_APPROVAL_LIMITS,
  PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS,
  PLUGIN_APPROVAL_TOOL,
  pluginApprovalNotice,
  type PermissionRequest,
  type PluginApprovalCard,
  type PluginApprovalDecision,
} from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import { MAIN_ACTOR } from "../metrics-activity.js";
import {
  PLUGIN_APPROVAL_OWNER_ONLY,
  type PendingPermission,
  type PendingPluginApproval,
  type PermissionActor,
} from "./cards.js";
import type { LiveSession } from "./live-session.js";
import type { CardHost } from "./open-cards.js";
import type { SlotRules } from "./slot-rules.js";

export interface PluginApprovalsDeps extends CardHost {
  store: Pick<Store, "appendApprovalAudit">;
  slots: Pick<SlotRules, "isTurnLive">;
}

export class PluginApprovals {
  private readonly bus: PluginApprovalsDeps["bus"];
  private readonly sessions: PluginApprovalsDeps["sessions"];
  private readonly acquireSlot: PluginApprovalsDeps["acquireSlot"];
  private readonly setStatus: PluginApprovalsDeps["setStatus"];
  private readonly emit: PluginApprovalsDeps["emit"];
  private readonly genId: () => string;
  private readonly now: () => number;
  private readonly store: PluginApprovalsDeps["store"];
  private readonly slots: PluginApprovalsDeps["slots"];

  constructor(deps: PluginApprovalsDeps) {
    this.bus = deps.bus;
    this.sessions = deps.sessions;
    this.acquireSlot = deps.acquireSlot;
    this.setStatus = deps.setStatus;
    this.emit = deps.emit;
    this.genId = deps.genId;
    this.now = deps.now;
    this.store = deps.store;
    this.slots = deps.slots;
  }

  /**
   * A PLUGIN's approval request (`ctx.approvals.request`): one decision on the
   * permission card a tool call gets — same Attention Queue entry, same push,
   * same `awaiting-input` status — labelled with the plugin's name.
   *
   * It guards things like "run this as root on the Mac", so it is not
   * {@link CardRequests.requestApproval}: that one resolves through `resolvePermission`,
   * which any caller holding the request id can reach. This card can be
   * answered by exactly one path, {@link answerPluginApproval}, and only for an
   * owner. Every other resolver refuses it, and every way it can end without a
   * person (timeout, the plugin's `signal`, the session ending, the plugin going
   * down) resolves to something other than `approved`.
   *
   * Rejects when no card can be shown — bad input, or no live session to ask
   * through — so a caller can never mistake "nobody was asked" for an answer.
   */
  requestPluginApproval(
    chatId: string,
    origin: { pluginId: string; pluginName: string },
    req: {
      title: string;
      detail?: string;
      command?: string;
      cwd?: string;
      machine?: string;
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ decision: PluginApprovalDecision; by?: string; at: number }> {
    const title = typeof req.title === "string" ? req.title.trim() : "";
    if (!title) return Promise.reject(new Error("approvals.request: title is required"));
    const fields = { title, detail: req.detail, command: req.command, cwd: req.cwd, machine: req.machine };
    for (const [key, max] of Object.entries(PLUGIN_APPROVAL_LIMITS)) {
      const v = fields[key as keyof typeof fields];
      if (v === undefined) continue;
      if (typeof v !== "string") return Promise.reject(new Error(`approvals.request: ${key} must be a string`));
      if (v.length > max) return Promise.reject(new Error(`approvals.request: ${key} is over ${max} characters`));
    }
    const timeoutSeconds = req.timeoutSeconds ?? PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS;
    if (
      typeof timeoutSeconds !== "number" ||
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds <= 0 ||
      timeoutSeconds > PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS
    ) {
      return Promise.reject(
        new Error(`approvals.request: timeoutSeconds must be above 0 and at most ${PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS}`),
      );
    }
    const session = this.sessions.get(chatId);
    if (!session) {
      return Promise.reject(new Error(`approvals.request: chat "${chatId}" has no live session to ask through`));
    }
    // Withdrawn before it was ever shown: no card, no row — nobody was asked.
    if (req.signal?.aborted) return Promise.resolve({ decision: "cancelled", at: this.now() });

    const requestId = this.genId();
    const requestedAt = this.now();
    const card: PluginApprovalCard = {
      pluginId: origin.pluginId,
      pluginName: origin.pluginName,
      title,
      ...(fields.detail ? { detail: fields.detail } : {}),
      ...(fields.command ? { command: fields.command } : {}),
      ...(fields.cwd ? { cwd: fields.cwd } : {}),
      ...(fields.machine ? { machine: fields.machine } : {}),
      expiresAt: requestedAt + timeoutSeconds * 1000,
    };
    const input = { pluginApproval: card };
    const request: PermissionRequest = {
      id: requestId,
      chatId,
      toolName: PLUGIN_APPROVAL_TOOL,
      input,
      displayName: origin.pluginName,
      title,
      ...(fields.detail ? { description: fields.detail } : {}),
      createdAt: requestedAt,
    };
    const attentionId = `att-perm-${requestId}`;
    const summary = `${origin.pluginName}: ${title}`;

    return new Promise((resolve) => {
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending: PendingPermission = { toolName: PLUGIN_APPROVAL_TOOL, input, request, attentionId };
      const approval: PendingPluginApproval = {
        pluginId: origin.pluginId,
        card,
        requestedAt,
        close: (decision, opts = {}) => {
          if (closed) return;
          closed = true;
          if (timer) clearTimeout(timer);
          req.signal?.removeEventListener("abort", onAbort);
          // Never a name on an ending nobody chose: the one place every ending
          // goes through, so no future caller can stamp one by mistake.
          const by = decision === "approved" || decision === "denied" ? opts.by : undefined;
          const at = this.now();
          session.pendingPermissions.delete(requestId);
          // The tool call waiting on the plugin resumes from here, so it takes
          // the slot gate every answered card does (see `resolvePermission`) —
          // and asks BEFORE the human-wait span is released. Releasing first
          // opens a `generating` span, the chat reads as occupied, and the gate
          // waves it through over the cap. A person's answer goes first (tier
          // 0); a timeout or withdrawal is an ordinary resume. A teardown has
          // no turn left to re-admit.
          const admitted = opts.teardown
            ? Promise.resolve()
            : this.acquireSlot(session.chatId, { human: decision === "approved" || decision === "denied" });
          session.activity.unblocked(requestId, at);
          this.recordPluginApproval(session, requestId, pending, approval, decision, by, at, opts.teardown === true);
          const result = { decision, ...(by ? { by } : {}), at };
          const go = () => resolve(result);
          void admitted.then(go, go);
        },
      };
      const onAbort = (): void => approval.close("cancelled");
      pending.pluginApproval = approval;
      session.pendingPermissions.set(requestId, pending);
      session.activity.blocked(MAIN_ACTOR, requestId, "waiting_human", PLUGIN_APPROVAL_TOOL, requestedAt);
      // Cancellation and the timer are armed BEFORE the card is published, as in
      // `handlePermission`: a plugin that aborts during delivery withdraws it.
      timer = setTimeout(() => approval.close("timeout"), timeoutSeconds * 1000);
      timer.unref?.();
      req.signal?.addEventListener("abort", onAbort, { once: true });
      this.setStatus(session, "awaiting-input", {
        state: "awaiting",
        label: summary,
        toolName: PLUGIN_APPROVAL_TOOL,
      });
      this.bus.publish({ type: "permission-request", chatId, request });
      this.bus.publish({
        type: "attention-add",
        item: {
          id: attentionId,
          chatId,
          kind: "permission",
          summary,
          projectId: session.projectId || undefined,
          permissionRequestId: requestId,
          createdAt: requestedAt,
        },
      });
    });
  }

  /** Whether `requestId` names an open plugin approval card. */
  isPluginApproval(requestId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.pendingPermissions.get(requestId)?.pluginApproval) return true;
    }
    return false;
  }

  /**
   * The ONE way a plugin approval is answered: the permission card's Allow or
   * Deny, from a session the socket layer vouched for as the owner's. An
   * integration token never gets a socket, `ctx.attention.answer` and the
   * integration answer routes refuse permission items before they get here, and
   * a socket that is not the owner's is refused below — denials included, since
   * "only the owner answers" is the rule and a non-owner's "no" is not theirs to
   * give either.
   */
  answerPluginApproval(
    requestId: string,
    decision: "allow" | "deny",
    actor: PermissionActor | undefined,
  ): { ok: true } | { ok: false; message: string } {
    for (const session of this.sessions.values()) {
      const approval = session.pendingPermissions.get(requestId)?.pluginApproval;
      if (!approval) continue;
      if (actor?.owner !== true) return { ok: false, message: PLUGIN_APPROVAL_OWNER_ONLY };
      approval.close(decision === "allow" ? "approved" : "denied", { by: actor.name });
      return { ok: true };
    }
    return { ok: false, message: "That approval request is no longer pending." };
  }

  /**
   * Withdraw every open approval a plugin raised — it is going down, and an
   * answer would resolve a promise nothing is reading. Returns how many.
   */
  cancelPluginApprovals(pluginId: string): number {
    const open: PendingPluginApproval[] = [];
    for (const session of this.sessions.values()) {
      for (const p of session.pendingPermissions.values()) {
        if (p.pluginApproval?.pluginId === pluginId) open.push(p.pluginApproval);
      }
    }
    for (const a of open) a.close("cancelled");
    return open.length;
  }

  /** The transcript, the client, the queue and the audit table learn how an approval ended. */
  private recordPluginApproval(
    session: LiveSession,
    requestId: string,
    pending: PendingPermission,
    approval: PendingPluginApproval,
    decision: PluginApprovalDecision,
    by: string | undefined,
    at: number,
    teardown: boolean,
  ): void {
    const allowed = decision === "approved";
    const text = pluginApprovalNotice(approval.card, decision, by);
    void this.emit(session, {
      kind: "permission",
      id: this.genId(),
      chatId: session.chatId,
      ts: at,
      sessionId: session.sessionId,
      requestId,
      toolName: PLUGIN_APPROVAL_TOOL,
      input: { ...pending.input, outcome: decision },
      decision: allowed ? "allow" : "deny",
      displayName: pending.request.displayName,
      title: pending.request.title,
      description: pending.request.description,
      message: text,
    });
    void this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId: session.chatId,
      ts: at,
      sessionId: session.sessionId,
      level: allowed ? "warn" : "info",
      text,
    });
    this.bus.publish({
      type: "permission-resolved",
      chatId: session.chatId,
      requestId,
      decision: allowed ? "allow" : "deny",
    });
    this.bus.publish({ type: "attention-resolve", id: pending.attentionId, chatId: session.chatId });
    void this.store
      .appendApprovalAudit({
        requestId,
        pluginId: approval.pluginId,
        chatId: session.chatId,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        title: approval.card.title,
        ...(approval.card.command ? { command: approval.card.command } : {}),
        ...(approval.card.cwd ? { cwd: approval.card.cwd } : {}),
        ...(approval.card.machine ? { machine: approval.card.machine } : {}),
        decision,
        ...(by ? { by } : {}),
        requestedAt: approval.requestedAt,
        decidedAt: at,
      })
      .catch((err: unknown) => {
        // The decision stands — the plugin has its answer and the transcript its
        // notice — but a missing audit row must not be silent.
        this.bus.publish({
          type: "error",
          chatId: session.chatId,
          message: "failed to record an approval in the audit table",
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    if (!teardown && session.pendingPermissions.size === 0 && session.status === "awaiting-input") {
      // The tool call waiting on the plugin carries on, so the turn is still
      // running — unless the card outlived its turn, and then there is none.
      if (this.slots.isTurnLive(session)) {
        this.setStatus(session, "running", { state: allowed ? "tool" : "responding" });
      } else {
        this.setStatus(session, "idle", { state: "idle" });
      }
    }
  }
}
