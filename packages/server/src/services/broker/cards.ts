/**
 * The cards a session puts in front of a human: the pending-card records, which
 * manager tools raise their own card, and how an answer is read back off one.
 */
import { mediaKind } from "../media-types.js";
import {
  type PluginApprovalCard,
  type PluginApprovalDecision,
  parseMcpToolName,
  withQuestionNotes,
  readHumanReview,
  readBrowserTakeover,
  isManagerServer,
  managerToolQualifiedName,
  type ManagerToolName,
} from "@dispatch/shared";
import type { PermissionDecision, PermissionRequest } from "@dispatch/shared";
import { SSH_SELF_GATED_TOOLS } from "../ssh-keys/service.js";
import type { HarnessQuestion, HarnessSession } from "../../harness/types.js";

/**
 * Cap for a VIDEO on the review card. A screenshot's 8 MB cap is generous for
 * a PNG and useless for a clip: a 20-second 1080p WebM lands around 3–6 MB and
 * a longer walkthrough clears 8 without being long. Still bounded, because the
 * card reads the whole file into memory and the client downloads it whole
 * before the first frame (see `AssetMedia`).
 */
export const MAX_REVIEW_VIDEO_BYTES = 32 * 1024 * 1024;

/** What the review card will draw: a still or a clip, never a download chip. */
export function isReviewMedia(mimeType: string): boolean {
  const kind = mediaKind(mimeType);
  return kind === "image" || kind === "video";
}

/** Host answer to a `permission-request`. */
export interface PermissionResolution {
  decision: PermissionDecision; // "allow" | "deny"
  /** Replace the tool input on allow. */
  updatedInput?: Record<string, unknown>;
  /** Deny reason / allow note. */
  message?: string;
  /**
   * "Always allow": on an ALLOW, also add the tool to the app's prompt-free
   * list so no chat asks about it again. Ignored on a deny.
   */
  remember?: boolean;
}

/**
 * Best-effort one-line summary of an AskUserQuestion payload for the triage
 * list. The tool input isn't schema-guaranteed, so probe the common shapes
 * (`{ questions: [{ question }] }` or a flat `{ question | prompt | header }`).
 */
export function questionSummary(input: Record<string, unknown>): string {
  // A review's question text opens with its title but runs on into the summary
  // and links, written for a client that can't draw the review card. The queue
  // row only has room for what is being asked, and "Review:" is that.
  const review = readHumanReview(input);
  if (review) return truncate(`Review: ${review.title}`, 80);
  const takeover = readBrowserTakeover(input);
  if (takeover) return truncate(`Take over the browser: ${takeover.reason}`, 80);
  const first =
    Array.isArray(input.questions) && input.questions.length
      ? (input.questions[0] as Record<string, unknown>)
      : input;
  const pick = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
  const text =
    pick(first.question) ??
    pick(first.prompt) ??
    pick(first.header) ??
    pick(first.title) ??
    pick(input.question);
  if (!text) return "Claude has a question";
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * Tools that run their OWN human gate and must therefore not be prompted for at
 * the `canUseTool` layer as well (see {@link SessionBroker.handlePermission}).
 */
export const SELF_GATED_TOOLS: ReadonlySet<string> = new Set(
  (
    [
      "ask_user",
      "spawn_chat",
      // Its gate is UNCONDITIONAL — every call puts the exemption card in front of
      // the human and waits — so a generic canUseTool prompt would just be a second
      // dialog asking a weaker version of the same question, and the reflex it
      // trains ("approve the tool call, then read the real one") is the last habit
      // this particular gate can afford. Unlike `approve_pr`'s conditional override,
      // there is no path through this tool that DOESN'T ask.
      "request_exemption",
      // Every call raises the review card and waits on it; a tool-call prompt in
      // front of that would ask "may the agent ask for your review?" first.
      "request_human_review",
      // Same: the whole call is the takeover card.
      "request_browser_takeover",
      // Same: the whole call is the grant (or create-and-grant) card.
      ...SSH_SELF_GATED_TOOLS,
    ] as const satisfies readonly ManagerToolName[]
  ).map(managerToolQualifiedName),
);

/** Shorten text for a prompt card, marking that it was cut. */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One answer within a (possibly multi-question) AskUserQuestion response. */
interface QuestionAnswerOpt {
  questionIndex?: number;
  optionId?: string;
  answer?: string;
  /** Extra instructions typed alongside the choice (see {@link withQuestionNotes}). */
  notes?: string;
}

export function pickStr(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** The `answers` map off a resolved AskUserQuestion input, if it carries one. */
export function answersOf(input: Record<string, unknown> | undefined): Record<string, string> | undefined {
  const raw = input?.answers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Resolve one answer's chosen value against its question's options. */
function resolveAnswerValue(
  question: Record<string, unknown> | undefined,
  input: Record<string, unknown>,
  opt: { optionId?: string; answer?: string },
): string | undefined {
  let value = pickStr(opt.answer);
  if (!value && opt.optionId) {
    const options =
      question && Array.isArray(question.options)
        ? question.options
        : Array.isArray(input.options)
          ? input.options
          : [];
    const match = options.find(
      (o): o is Record<string, unknown> =>
        !!o &&
        typeof o === "object" &&
        ((o as Record<string, unknown>).label === opt.optionId ||
          (o as Record<string, unknown>).id === opt.optionId),
    );
    value = pickStr(match?.label) ?? pickStr(opt.optionId);
  }
  return value;
}

function questionTextOf(
  question: Record<string, unknown> | undefined,
  input: Record<string, unknown>,
): string | undefined {
  return (
    pickStr(question?.question) ??
    pickStr(question?.prompt) ??
    pickStr(input.question) ??
    pickStr(question?.header)
  );
}

/**
 * Build the `updatedInput` that answers an AskUserQuestion tool call, plus a
 * human-readable summary for the persisted permission row.
 *
 * AskUserQuestion rides the `canUseTool` channel and the chosen answer is fed
 * back to the model as the tool's ALLOW result: the CLI tool reads
 * `input.answers` — a map of question text → chosen answer string — and, when
 * an entry is absent, hands the model "The user did not answer the questions."
 * (verified live against the bundled 0.3.199 CLI runtime). A single ask carries
 * one `questions[0]`; the model can also ask MANY at once (`questions[1..]`), so
 * we map EVERY answered question's text → its chosen value, keyed by index. The
 * client sends the human-readable label(s) as `answer` (comma-joined for
 * multi-select, or free text); `optionId` is a label fallback.
 */
export function buildQuestionAnswer(
  input: Record<string, unknown>,
  opts: {
    optionId?: string;
    answer?: string;
    notes?: string;
    answers?: QuestionAnswerOpt[];
  },
): { updatedInput: Record<string, unknown>; message?: string } {
  const questions = Array.isArray(input.questions)
    ? (input.questions as Record<string, unknown>[])
    : null;

  // Normalize to a list of per-question answers. The single-question shape
  // (optionId/answer, no index) targets questions[0].
  const list: QuestionAnswerOpt[] =
    opts.answers && opts.answers.length
      ? opts.answers
      : [
          {
            questionIndex: 0,
            optionId: opts.optionId,
            answer: opts.answer,
            notes: opts.notes,
          },
        ];

  const answers: Record<string, string> = {};
  const summary: string[] = [];
  for (const a of list) {
    const q = questions ? questions[a.questionIndex ?? 0] : undefined;
    const key = questionTextOf(q, input);
    const value = resolveAnswerValue(q, input, a);
    if (key && value) {
      const withNote = withQuestionNotes(value, a.notes);
      answers[key] = withNote;
      const header = pickStr(q?.header);
      summary.push(header && list.length > 1 ? `${header}: ${withNote}` : withNote);
    }
  }

  return {
    updatedInput: { ...input, answers },
    message: summary.length ? summary.join(" · ") : undefined,
  };
}

/**
 * How a prompt the BROKER holds is answered — a manager `ask_user` card, a
 * self-gated tool. A runtime's own prompts settle through
 * `HarnessSession.resolvePermission` instead and never see this.
 */
export type PermissionResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message: string };

export interface PendingPermission {
  resolve?: (r: PermissionResult) => void;
  /** Neutral adapter that owns this ask (Codex); absent for the Claude SDK. */
  harnessSession?: HarnessSession;
  questions?: HarnessQuestion[];
  toolName: string;
  input: Record<string, unknown>;
  request: PermissionRequest;
  attentionId: string;
  /** Manager ask_user inactivity window; native harness questions do not set one. */
  timeoutMs?: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  /** Removes the manager tool-call cancellation listener when the card settles. */
  abortListener?: () => void;
  /** The manager tool call waiting on this card, when one is. */
  call?: ManagerCardCall;
  /**
   * Set when a PLUGIN raised this card (`ctx.approvals.request`). Its presence
   * is what every resolve path checks — never the tool name, which is only a
   * label for the client — and it takes the card off every path but
   * {@link SessionBroker.answerPluginApproval}.
   */
  pluginApproval?: PendingPluginApproval;
}

/** A plugin approval's half of a pending card. See {@link SessionBroker.requestPluginApproval}. */
export interface PendingPluginApproval {
  pluginId: string;
  card: PluginApprovalCard;
  requestedAt: number;
  /** Ends it: rows, events, audit, the plugin's promise. Idempotent. */
  close(decision: PluginApprovalDecision, opts?: { by?: string; teardown?: boolean }): void;
}

/** Who sent an answer over the socket, as far as a plugin approval cares. */
export interface PermissionActor {
  /** True for the owner's signed-in session, and for any session on an install without sign-in. */
  owner: boolean;
  /** Their account name, when sign-in is on. */
  name?: string;
}

/** The sentence every refused non-owner answer gets. */
export const PLUGIN_APPROVAL_OWNER_ONLY =
  "Only the owner, signed in to Dispatch, can answer a plugin's approval request.";

/** The two manager tools whose whole call is a card the human answers. */
export type ManagerCardTool = "ask_user" | "request_human_review" | "request_browser_takeover";

/**
 * One manager tool call blocked on a card, and whether the agent has already
 * stopped waiting for it.
 *
 * `abandoned` exists because the agent's side can give up WITHOUT the bridge
 * hearing about it. Codex's MCP client times a call out by dropping it, with no
 * `notifications/cancelled` and no closed connection, so the abort path that
 * withdraws a card never fires. The card stays answerable and the answer
 * resolves a call nobody reads. That is exactly how a review verdict vanished
 * on 2026-09-12. The one signal Dispatch does get is the failed tool result the
 * harness reports for that call, which is what sets this flag — that, or the
 * turn ending with the call still in flight (see `abandonOrphanedCards`).
 */
export interface ManagerCardCall {
  tool: ManagerCardTool;
  abandoned: boolean;
}

/** The card tool a harness tool name refers to, if it is one of Dispatch's. */
export function managerCardTool(name: string): ManagerCardTool | undefined {
  const parsed = parseMcpToolName(name);
  if (!parsed || !isManagerServer(parsed.server)) return undefined;
  return parsed.tool === "ask_user" ||
    parsed.tool === "request_human_review" ||
    parsed.tool === "request_browser_takeover"
    ? parsed.tool
    : undefined;
}

export const questionTimeoutMessage = (timeoutMs: number): string =>
  `No answer was submitted within ${timeoutMs / 1_000} seconds of the last user activity.`;
