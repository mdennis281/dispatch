/**
 * The one tool guard every provider gets, and the human-approved exemptions
 * that lift part of it for one chat. Owns `session.exemptions`, the record of
 * which thread issued each tool call (`session.threadOfTool`), and the tracker
 * of where each thread is working (`session.cwdTracker`).
 */
import {
  composeToolGuards,
  describeExemptionScope,
  resolveIssuePolicy,
  type WorkflowExemption,
  type WorkflowExemptionScope,
  type WorkflowViolation,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { HarnessToolGuard } from "../../harness/types.js";
import { logger } from "../../log.js";
import { AgentCwdTracker } from "../agent-cwd.js";
import { exemptionConsentQuestion, readExemptionAnswer } from "../mcp/exemption-tool.js";
import type { ManagerAskQuestion, ManagerAskResult } from "../mcp/human-tools.js";
import {
  createModePolicyGuard,
  createBackgroundShellGuard,
  createWorktreeGuard,
  createIssueCreateGuard,
} from "../shell-guard.js";
import { createWorkflowGuard } from "../workflow-guard.js";
import { truncate } from "./cards.js";
import type { LiveSession } from "./live-session.js";
import type { SessionServices } from "./options.js";

const log = logger("broker");

/** Thread key for the MAIN loop in the per-thread effort maps (subagents key by run id). */
const MAIN_THREAD = "__main__";

/** Widest thread-effort map we keep per session (FIFO-trimmed; see `noteToolThread`). */
const THREAD_MAP_CAP = 2_000;

type GuardServices = Pick<SessionServices, "terminals" | "worktrees" | "issues" | "projectConfig">;

export interface ToolGuardsDeps {
  bus: Pick<EventBus, "publish">;
  /** The live sessions, looked up by id. */
  sessions: { get(chatId: string): LiveSession | undefined };
  /** What the guards are gated on. */
  services: () => GuardServices;
  /** Put questions on one card and wait for the human. */
  askQuestions: (chatId: string, questions: ManagerAskQuestion[]) => Promise<ManagerAskResult>;
  genId: () => string;
  now: () => number;
}

export class ToolGuards {
  private readonly bus: ToolGuardsDeps["bus"];
  private readonly sessions: ToolGuardsDeps["sessions"];
  private readonly services: ToolGuardsDeps["services"];
  private readonly askQuestions: ToolGuardsDeps["askQuestions"];
  private readonly genId: ToolGuardsDeps["genId"];
  private readonly now: ToolGuardsDeps["now"];

  constructor(deps: ToolGuardsDeps) {
    this.bus = deps.bus;
    this.sessions = deps.sessions;
    this.services = deps.services;
    this.askQuestions = deps.askQuestions;
    this.genId = deps.genId;
    this.now = deps.now;
  }

  // Asked for on every call rather than captured: a guard is composed once per
  // session, and has to follow a service that is provided after that.
  private get terminals(): GuardServices["terminals"] {
    return this.services().terminals;
  }
  private get worktrees(): GuardServices["worktrees"] {
    return this.services().worktrees;
  }
  private get issues(): GuardServices["issues"] {
    return this.services().issues;
  }
  private get projectConfig(): GuardServices["projectConfig"] {
    return this.services().projectConfig;
  }

  /* -------------------------------------------------------- exemptions */

  /**
   * This chat's live guard exemptions (empty when it has none, or isn't live).
   *
   * A COPY, not the session's own array: every grant, use and revoke goes
   * through a method that also burns one-shots, publishes the new list and
   * writes the notice, so a caller holding the real array could drop a guard
   * with none of that happening — and the chip would still be showing the
   * exemption it had just silently deleted.
   */
  listExemptions(chatId: string): WorkflowExemption[] {
    return [...(this.sessions.get(chatId)?.exemptions ?? [])];
  }

  /**
   * Ask the human to lift a workflow guard for ONE chat, and record the grant if
   * they say yes (see `mcp__dispatch-confirm__request_exemption`).
   *
   * On the QUESTION card rather than the binary approve/deny one `approve_pr`'s
   * override uses, because the LIFETIME is part of the decision and a two-button
   * card has no room for it. The alternative is that the lifetime is decided by
   * the agent (which would always propose the generous one) or by a constant
   * (which would be wrong about half the time — "just this once" and "the
   * sanctioned path is down all session" are both real, and only the human knows
   * which they're in). Everything else is the same channel: same Attention entry,
   * same notifier webhooks, same deny-all-pending teardown, so a stopped session
   * can't strand the question.
   *
   * Fails CLOSED in every direction: a decline, a timeout, a free-form answer
   * that matches no option, or no live session to ask through all leave the
   * guard standing.
   */
  async requestExemption(
    chatId: string,
    input: { scope: WorkflowExemptionScope; command?: string; reason: string },
  ): Promise<
    { granted: true; exemption: WorkflowExemption } | { granted: false; message?: string }
  > {
    const session = this.sessions.get(chatId);
    if (!session) return { granted: false, message: "no live session to ask through" };

    const question = exemptionConsentQuestion(input);
    const result = await this.askQuestions(chatId, [question]);
    if (result.status !== "answered") return { granted: false, message: result.message };
    const lifetime = readExemptionAnswer(result.answers[question.question]);
    if (!lifetime) {
      // They typed prose instead of picking a scope. That is not consent to any
      // particular one — hand their words back as the refusal's reason.
      return { granted: false, message: result.answers[question.question] };
    }

    const exemption: WorkflowExemption = {
      id: this.genId(),
      scope: input.scope,
      lifetime,
      reason: input.reason,
      command: input.command,
      grantedAt: this.now(),
      uses: 0,
    };
    // A new grant REPLACES any narrower one it subsumes, so the chip and the
    // matcher never carry two overlapping rows saying different things.
    session.exemptions = [
      ...session.exemptions.filter(
        (e) => !(input.scope === "all" || e.scope === input.scope),
      ),
      exemption,
    ];
    this.publishExemptions(session);
    this.bus.publish({
      type: "notice",
      chatId,
      level: "warn",
      text:
        `Guard lifted for this chat: ${describeExemptionScope(exemption.scope)} ` +
        `(${lifetime === "once" ? "one command" : "rest of the session"}).`,
    });
    return { granted: true, exemption };
  }

  /** Drop a grant early — the header chip's revoke. False when it's already gone. */
  revokeExemption(chatId: string, exemptionId: string): boolean {
    const session = this.sessions.get(chatId);
    if (!session) return false;
    const found = session.exemptions.find((e) => e.id === exemptionId);
    if (!found) return false;
    session.exemptions = session.exemptions.filter((e) => e.id !== exemptionId);
    this.publishExemptions(session);
    this.bus.publish({
      type: "notice",
      chatId,
      level: "info",
      text: `Guard restored: ${describeExemptionScope(found.scope)} is refused again.`,
    });
    return true;
  }

  /**
   * A grant just let a blocked command through: burn it if it was one-shot, and
   * SAY SO. The notice is the record of what the exemption actually bought —
   * without it the only evidence a guard stood down is the absence of a refusal,
   * which is precisely the thing nobody notices.
   */
  private consumeExemption(
    session: LiveSession,
    exemption: WorkflowExemption,
    violation: WorkflowViolation,
    command: string,
  ): void {
    const used = { ...exemption, uses: exemption.uses + 1 };
    session.exemptions =
      exemption.lifetime === "once"
        ? session.exemptions.filter((e) => e.id !== exemption.id)
        : session.exemptions.map((e) => (e.id === exemption.id ? used : e));
    this.publishExemptions(session);
    this.bus.publish({
      type: "notice",
      chatId: session.chatId,
      level: "warn",
      text:
        `Exemption used (${violation.kind}): ${truncate(command, 120)}` +
        (exemption.lifetime === "once" ? " — that was the one shot; the guard is back." : ""),
    });
  }

  /** Push the FULL list, never a delta — see {@link ChatExemptionsEventSchema}. */
  private publishExemptions(session: LiveSession): void {
    this.bus.publish({
      type: "chat-exemptions",
      chatId: session.chatId,
      exemptions: [...session.exemptions],
    });
  }

  /* --------------------------------------------------------- the guard */

  /**
   * THE tool guard: every Dispatch guard, composed into the one
   * {@link HarnessToolGuard} that every provider gets.
   *
   * Before #424 there were two. The direct Claude path installed six separate
   * PreToolUse hooks; every other provider got a hand-copied subset in
   * `HarnessSessionSpec.toolGuard` — the mode policy and a workflow guard that
   * never read `session.exemptions`. So on Codex and goose a granted exemption
   * changed nothing, and the background-shell, shell-worktree, issue-create
   * and subagent-cwd guards did not exist. One function, one list, and a guard
   * added here reaches every runtime.
   *
   * ORDER MATTERS — {@link composeToolGuards} stops at the first refusal. The
   * mode policy leads because it is the most categorical: a tool the mode
   * forbids is forbidden whatever the command says. The workflow guard comes
   * LAST because it is the one that spends exemptions, and a one-shot grant
   * must only ever be spent on a call that will actually run.
   *
   * Everything is read through closures so a live `setMode`, a workflow edit
   * or a grant that lands mid-turn applies to the very next call.
   *
   * A refusal is NOT noticed from in here: the adapter reports each one as
   * `guard-blocked`, which the broker persists as "Blocked: …" — noticing it
   * here as well showed every refusal twice. Warnings — a `warn`-rung
   * violation, an exemption spent, a subagent that has drifted — are not
   * refusals, and are published here.
   */
  buildToolGuard(session: LiveSession): HarnessToolGuard {
    const modeName = () => session.modeName ?? session.modeId;
    return composeToolGuards(
      [
        createModePolicyGuard({
          policy: () => ({
            allowedTools: session.allowedTools,
            disallowedTools: session.deniedTools,
          }),
          mode: () => ({ name: modeName(), id: session.modeId }),
        }),
        this.agentCwdGuard(session),
        // Only where there IS somewhere to redirect to: no TerminalService, no
        // tracked alternative, no guard. See services/shell-guard.ts.
        createBackgroundShellGuard({
          enabled: () => Boolean(this.terminals),
        }),
        // Gated on the same service the `worktree` tool is bound from, so the
        // refusal always has a tool to name.
        createWorktreeGuard({
          enabled: () => Boolean(this.worktrees),
        }),
        // Gated on the same service `issue_create` is bound from, for the same
        // reason.
        createIssueCreateGuard({
          applies: async (repo) => {
            const projectId = session.projectId;
            if (!this.issues || !projectId) return false;
            if (!resolveIssuePolicy(this.projectConfig?.getConfig?.(projectId)?.issues).enabled) {
              return false;
            }
            if (!repo) return true;
            const own = await this.issues.sourceFor(projectId).catch(() => null);
            // Unknown source = cannot tell it is elsewhere; let it through
            // rather than strand an upstream report with nowhere to go.
            return own?.source.repo.toLowerCase() === repo;
          },
        }),
        createWorkflowGuard({
          context: () =>
            session.workflow
              ? {
                  workflow: session.workflow,
                  trunk: session.trunk ?? "main",
                  inWorktree: Boolean(session.inWorktree),
                  branch: session.branch ?? null,
                  folder: session.startCwd,
                }
              : null,
          terminalAt: (input) =>
            this.terminals?.whereIs({
              chatId: session.chatId,
              projectId: session.projectId,
              name: String(input.name ?? ""),
              location: typeof input.location === "string" ? input.location : undefined,
            }),
          onViolation: (violation, isBlock) => {
            if (isBlock) return;
            this.bus.publish({
              type: "notice",
              chatId: session.chatId,
              level: "info",
              text: `Workflow warning: ${violation.reason}`,
            });
          },
          // Read fresh per call, not captured: the agent asks for an exemption
          // the moment it is refused and retries in the SAME turn, so a list
          // snapshotted at turn start would never contain the grant that was
          // the whole point of asking.
          exemptions: () => session.exemptions,
          onExempted: (exemption, violation, command) =>
            this.consumeExemption(session, exemption, violation, command),
        }),
      ],
      (err) => log.warn("a tool guard threw", { chatId: session.chatId, err }),
    );
  }

  /**
   * Keep a subagent writing in the worktree it started in.
   *
   * WHY (2026-08-07). Five background subagents shared one session; the main
   * loop called `EnterWorktree` to go commit one of their branches, and because
   * `cwd` is session-scoped in the SDK — not per-thread — the others went with
   * it. Two edits landed on the wrong branch and were nearly committed by a
   * `git add -A`. The full account, and why refusing is the strongest thing
   * available on this side, is in `agent-cwd.ts`.
   *
   * Needs the call's real cwd; a runtime that does not report one (goose's
   * permission requests) is simply not tracked rather than tracked wrongly
   * from the chat's starting directory.
   */
  private agentCwdGuard(session: LiveSession): HarnessToolGuard {
    const tracker = this.ensureCwdTracker(session);
    return async (toolName, input, ctx) => {
      if (!ctx.cwd) return null;
      // A subagent's run is the spawning tool_use id. The adapter may name it
      // outright; otherwise recover it from the call's own id, which
      // `noteToolThread` stamped when the call's row went out. When that lookup
      // misses (a hook that beat its own row, an id we trimmed) fall back to
      // the agent id itself — still one key per thread, just one the spawn map
      // can't reach, so the call is tracked rather than dropped.
      const sub = ctx.agentId ?? ctx.parentToolUseId;
      const thread = sub
        ? ctx.parentToolUseId ??
          (ctx.toolUseId ? session.threadOfTool.get(ctx.toolUseId) : undefined) ??
          `agent:${sub}`
        : MAIN_THREAD;
      const refusal = await tracker.observe({ thread, toolName, cwd: ctx.cwd, input });
      return refusal?.reason ?? null;
    };
  }

  /**
   * The per-session cwd tracker, created once and kept (background subagents
   * outlive the turn that spawned them). `parentOf` is `threadOfTool` read in
   * the other direction: a child run's id IS the `Agent` tool_use id its spawner
   * issued, so looking that id up yields the spawning run.
   */
  private ensureCwdTracker(session: LiveSession): AgentCwdTracker {
    session.cwdTracker ??= new AgentCwdTracker({
      mainThread: MAIN_THREAD,
      parentOf: (thread) => session.threadOfTool.get(thread),
      onDisplaced: (loc) => {
        this.bus.publish({
          type: "notice",
          chatId: session.chatId,
          level: "warn",
          text:
            `A subagent's working directory moved: it started in ${loc.pinned} and is ` +
            `now in ${loc.current}. Check which branch its work is landing on before ` +
            `you commit.`,
        });
      },
    });
    return session.cwdTracker;
  }

  /** Remember which thread issued a tool call, FIFO-trimmed for long sessions. */
  noteToolThread(
    session: LiveSession,
    toolUseId: string,
    parentToolUseId: string | null,
  ): void {
    session.threadOfTool.set(toolUseId, parentToolUseId ?? MAIN_THREAD);
    if (session.threadOfTool.size > THREAD_MAP_CAP) {
      const oldest = session.threadOfTool.keys().next();
      if (!oldest.done) session.threadOfTool.delete(oldest.value);
    }
  }
}
