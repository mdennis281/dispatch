/**
 * `request_exemption` — ask the human to lift one command guard for this chat,
 * and the consent card that asks them. The guards themselves live in
 * services/workflow.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  WorkflowExemptionScopeSchema,
  describeExemptionScope,
  type WorkflowExemption,
  type WorkflowExemptionLifetime,
  type WorkflowExemptionScope,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerAskQuestion } from "./human-tools.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/* ------------------------------------------------- guard-exemption consent */

/**
 * The three answers the exemption card offers.
 *
 * Exported constants rather than inline strings because the card BUILDS them and
 * the broker READS them back out of the human's answer — a typo that made those
 * two disagree would silently turn every "yes" into a denial, which is the one
 * failure mode a consent surface can't be allowed to have quietly.
 */
export const EXEMPTION_ANSWERS: Record<WorkflowExemptionLifetime | "no", string> = {
  once: "Just this once",
  session: "Rest of this chat",
  no: "No — keep the guard",
};

/**
 * The card the human reads before a guard stops applying to a chat.
 *
 * A QUESTION card, not the binary approve/deny one `approve_pr`'s override uses,
 * for one reason: the lifetime is part of the decision and only the human is in
 * a position to make it. "Just this once" and "rest of this chat" answer
 * different situations — a one-off vs. a sanctioned path that is down for the
 * session — and an agent allowed to propose which it needed would always propose
 * the generous one. Both ride the same permission channel, so this is still the
 * same Attention Queue entry, notifier webhook and teardown-denies-pending
 * behaviour as any tool prompt.
 *
 * Pure and separate from the tool so the wording is directly testable. The card
 * states the COMMAND and the agent's stated reason verbatim: "lift a guard?"
 * with neither of those is a rubber stamp with extra steps.
 */
export function exemptionConsentQuestion(input: {
  scope: WorkflowExemptionScope;
  command?: string;
  reason: string;
}): ManagerAskQuestion {
  const lines = [
    `The agent is blocked by Dispatch's workflow guard on ${describeExemptionScope(input.scope)}. ` +
      `Lift it for THIS CHAT only?`,
  ];
  // `all` is the one grant that covers guards nobody discussed, so it says so in
  // its own sentence rather than hiding inside a scope label.
  if (input.scope === "all") {
    lines.push(
      "⚠️ This is EVERY workflow guard at once — trunk commits, trunk pushes, hand " +
        "merges and hand-opened PRs all stop being refused in this chat.",
    );
  }
  if (input.command) lines.push(`It wants to run: ${clip(input.command, 300)}`);
  lines.push(`Its reason: ${clip(input.reason, 500)}`);
  lines.push(
    "Nothing outside this chat changes, and the grant dies with this session.",
  );
  return {
    header: "Lift a guard?",
    question: lines.join("\n\n"),
    options: [
      {
        label: EXEMPTION_ANSWERS.once,
        description:
          "Lifts it for the single next command that trips this guard, then it's gone.",
      },
      {
        label: EXEMPTION_ANSWERS.session,
        description:
          "Stays lifted until this session ends. Shown as a chip on the chat header, " +
          "where you can revoke it.",
      },
      {
        label: EXEMPTION_ANSWERS.no,
        description: "The refusal stands, and the agent is told not to re-ask.",
      },
    ],
  };
}

/**
 * Map the human's answer back to a lifetime, or null for "not granted".
 *
 * Anything that isn't one of the two YES labels is a NO — including the free-form
 * answer the question card always offers. That direction is deliberate: a human
 * who typed prose instead of picking an option has not agreed to a specific
 * scope, and reading their words as consent is exactly the inference that
 * produced the unreviewed merge `confirmOverride` exists to prevent. Their text
 * still reaches the agent as the reason it was refused.
 */
export function readExemptionAnswer(answer: string | undefined): WorkflowExemptionLifetime | null {
  // The card appends any note the human typed as `<label> — additional
  // instructions: …` (see `answerText`), so an exact-match read would turn
  // "Rest of this chat, but only for PR #93" into a silent DENIAL. Match the
  // chosen label instead. Safe because the three labels share no prefix.
  const picked = (answer ?? "").split(" — additional instructions:")[0]?.trim();
  if (picked === EXEMPTION_ANSWERS.once) return "once";
  if (picked === EXEMPTION_ANSWERS.session) return "session";
  return null;
}

/** Single-line clip for text quoted onto a consent card. */
function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The guard-exemption surface for this session (omitted → no
 * `request_exemption` tool).
 *
 * One call, and it is the ASK — there is deliberately no "grant" method the tool
 * could reach on its own, for the same structural reason `approve_pr`'s
 * `allowNoReview` stopped deciding anything: an escape hatch whose entire
 * justification is "the situation warrants it" cannot be certified by the one
 * party who is not a witness to that. The agent supplies the scope, the command
 * and the reason; the human supplies the answer AND the lifetime.
 *
 * A refusal, a timeout, and no-live-session-to-ask-through all come back the
 * same way: not granted. Fail closed — the guard stands.
 */
export interface ManagerMcpExemptions {
  request(input: {
    scope: WorkflowExemptionScope;
    /** The command the agent intends to run, verbatim. Shown on the card. */
    command?: string;
    reason: string;
  }): Promise<
    | { granted: true; exemption: WorkflowExemption }
    | { granted: false; message?: string }
  >;
  /** Grants currently live on this chat — so the tool can report "already have one". */
  list(): readonly WorkflowExemption[];
}

export function createExemptionTools(ctx: ManagerMcpContext) {
  const requestExemption = tool(
    "request_exemption",
    "ASK THE HUMAN to lift one of Dispatch's command guards for THIS CHAT ONLY — the " +
      "escape hatch for when the sanctioned path a guard redirects you to is genuinely " +
      "BROKEN and you are stuck between a tool that won't work and a refusal. This is a " +
      "request, not a decision: the call blocks while a card sits in front of the human, " +
      "THEY choose whether it covers one command or the rest of this chat, and a refusal " +
      "is final — do not re-ask, and do not try to route around the guard another way. " +
      "Nothing outside this chat is affected and the grant dies with the session, so it " +
      "is never a substitute for fixing the underlying problem. Name the specific guard " +
      "you tripped (the refusal message tells you which); `all` is for the rare case " +
      "where a compound command trips more than one.",
    {
      guard: WorkflowExemptionScopeSchema.describe(
        "Which guard to lift. Use the exact kind named in the refusal you got; `all` " +
          "lifts every workflow guard and is much harder to justify.",
      ),
      reason: z
        .string()
        .min(1)
        .describe(
          "Why the sanctioned path cannot be used right now — what you tried and how it " +
            "failed. This is the whole basis for the human's decision; 'it's faster' is not one.",
        ),
      command: z
        .string()
        .optional()
        .describe("The exact command you intend to run. Shown on the card."),
    },
    async (args): Promise<CallToolResult> => {
      const exemptions = ctx.exemptions;
      if (!exemptions) {
        return textResult(
          "There is no guard to lift in this session — request_exemption isn't available here.",
          true,
        );
      }
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!reason) {
        return textResult(
          "request_exemption requires a reason — it is the only thing the human has to " +
            "decide on.",
          true,
        );
      }
      const scope = args.guard;
      const command =
        typeof args.command === "string" ? args.command.trim() || undefined : undefined;

      // Already covered → don't spend a card on a question that's been answered.
      // An agent that re-asks after being granted reads to the human as one that
      // didn't notice the first yes, and each extra card makes the next one
      // cheaper to wave through.
      const existing = exemptions.list().find((e) => e.scope === "all" || e.scope === scope);
      if (existing) {
        return textResult(
          `Already exempt: the human granted ${describeExemptionScope(existing.scope)} ` +
            `(${existing.lifetime === "once" ? "one command only" : "for this chat"}). ` +
            "Just run your command.\n" +
            JSON.stringify({ granted: true, scope: existing.scope, lifetime: existing.lifetime }),
        );
      }

      let verdict: Awaited<ReturnType<ManagerMcpExemptions["request"]>>;
      try {
        verdict = await exemptions.request({ scope, command, reason });
      } catch (e) {
        // Fail CLOSED, exactly as the approve_pr override does: a question that
        // couldn't be asked is not a yes.
        verdict = { granted: false, message: e instanceof Error ? e.message : String(e) };
      }

      if (!verdict.granted) {
        // Not an error: a refusal is a legitimate answer, and flagging it as one
        // pushes the model into retrying the thing it was just told not to do.
        return textResult(
          `Not granted — the guard on ${describeExemptionScope(scope)} stands.` +
            `${verdict.message ? ` They said: ${verdict.message}` : ""}\n` +
            "This is their call, not yours: don't re-ask and don't work around the guard. " +
            "Report that you're blocked, say what you'd need, and stop.\n" +
            JSON.stringify({ granted: false, scope }),
        );
      }

      const { exemption } = verdict;
      const span =
        exemption.lifetime === "once"
          ? "for the NEXT command that trips it only — one shot, so get it right"
          : "for the rest of this session";
      return textResult(
        `Granted: ${describeExemptionScope(exemption.scope)} is lifted for this chat, ` +
          `${span}. It's visible on the chat header and can be revoked there. Use it for ` +
          "what you asked for and nothing else.\n" +
          JSON.stringify({
            granted: true,
            scope: exemption.scope,
            lifetime: exemption.lifetime,
          }),
      );
    },
  );

  return { requestExemption };
}
