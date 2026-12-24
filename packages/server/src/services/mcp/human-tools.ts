/**
 * The tools that put something in front of the HUMAN and wait: a question
 * (`ask_user`), a finished change (`request_human_review`) and a browser to
 * drive (`request_browser_takeover`), with the card text each one raises.
 *
 * The broker builds the cards from the question builders here, so what the human
 * reads and how their answer is read back stay in one file.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  HTTP_URL_RE,
  HUMAN_REVIEW_ANSWERS,
  HUMAN_REVIEW_MAX_ARTIFACTS,
  HUMAN_REVIEW_MAX_SCREENSHOTS,
  HUMAN_REVIEW_SUMMARY_MAX,
  HUMAN_REVIEW_TITLE_MAX,
  type HumanReviewPayload,
  BROWSER_MCP_SERVERS,
  BROWSER_TAKEOVER_ANSWERS,
  BROWSER_TAKEOVER_REASON_MAX,
  type BrowserMcpServer,
  type BrowserPreviewStatus,
  type BrowserTakeoverOutcome,
  type BrowserTakeoverPayload,
  type HumanReviewVerdict,
  ASK_USER_TIMEOUT_CAP_SECONDS,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool, extraSignal, combinedSignal } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/** One structured question the manager MCP can put in front of the human. */
export interface ManagerAskQuestion {
  header: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/** The human's response to a manager-originated question card. */
export type ManagerAskResult =
  | { status: "answered"; answers: Record<string, string> }
  | { status: "declined"; message?: string }
  | { status: "timed_out"; message: string }
  | { status: "unavailable"; message: string };


/** What an agent puts in front of the human with `request_human_review`. */
export interface ManagerHumanReviewRequest {
  title: string;
  summary: string;
  /** Screenshot paths (or http(s) image URLs) exactly as the agent passed them. */
  screenshots: string[];
  /** Artifact ids in this chat, as the agent passed them; pinned to a version by the broker. */
  artifacts?: string[];
  previewUrl?: string;
  prUrl?: string;
}

/** The human's verdict on a review card. */
export type ManagerHumanReviewResult =
  | { status: "reviewed"; verdict: HumanReviewVerdict; comment?: string }
  | { status: "dismissed"; message?: string }
  /** The card was never raised — a screenshot the agent named can't be shown. */
  | { status: "invalid"; message: string }
  | { status: "unavailable"; message: string };

/** How a `request_browser_takeover` card ended. */
export type ManagerBrowserTakeoverResult =
  | { status: "resolved"; outcome: BrowserTakeoverOutcome; note?: string }
  /** Withdrawn without an outcome: a stopped turn, an ended session, the human typing instead. */
  | { status: "dismissed"; message?: string }
  | { status: "unavailable"; message: string };

/**
 * What `request_browser_takeover` needs to know about this session's browsers
 * (omitted → the tool is not offered).
 */
export interface ManagerMcpBrowserTakeover {
  /**
   * The bundled browser servers attached to this session whose browser the
   * human could be handed: Dispatch's own, switched on, with a preview port,
   * running on this machine. Never empty when the binding is present.
   */
  servers: BrowserMcpServer[];
  /** This chat's live preview probe — `GET /api/chats/:id/browser`. */
  status(): Promise<BrowserPreviewStatus>;
}

/**
 * The plain question a review card is built on.
 *
 * The review card itself reads the `review` payload beside this and ignores the
 * text, so the text is written for the OTHER reader: a client from before the
 * review card existed, which renders it as an ordinary question. That card must
 * still be answerable — same three verdicts as options, the summary and links
 * in the body — or an out-of-date PWA would strand the agent on a card with
 * nothing to press. It is also the key the answer comes back under.
 */
export function humanReviewQuestion(review: HumanReviewPayload): ManagerAskQuestion {
  const lines = [review.title, review.summary];
  const links = [
    review.previewUrl ? `Preview: ${review.previewUrl}` : null,
    review.prUrl ? `Pull request: ${review.prUrl}` : null,
    review.screenshots.length
      ? `${review.screenshots.length} screenshot${review.screenshots.length === 1 ? "" : "s"} attached.`
      : null,
    ...review.artifacts.map((a) => `Artifact: ${a.title} (v${a.version})`),
  ].filter((line): line is string => line !== null);
  if (links.length) lines.push(links.join("\n"));
  return {
    header: "Review",
    question: lines.join("\n\n"),
    options: [
      {
        label: HUMAN_REVIEW_ANSWERS.approve,
        description: "Good to go — the agent finishes and lands it the normal way.",
      },
      {
        label: HUMAN_REVIEW_ANSWERS.iterate,
        description: "Not yet — the agent works through your comments and asks again.",
      },
      {
        label: HUMAN_REVIEW_ANSWERS.stop,
        description: "Drop it — the agent stops and makes no further changes.",
      },
    ],
  };
}

/**
 * What a review verdict tells the agent to do.
 *
 * One function for both routes a verdict can take: the tool result of a live
 * `request_human_review` call, and the message a late verdict is delivered as
 * once that call has already failed on the agent's side. Two wordings would
 * let "approve" mean slightly different things depending on how fast the human
 * was.
 */
export function humanReviewVerdictText(verdict: HumanReviewVerdict, comment?: string): string {
  const said = comment ? ` Their comment: "${comment}"` : "";
  if (verdict === "approve") {
    return (
      "The human APPROVED this change." +
      said +
      "\nCarry on and land it the normal way. This approves the change itself; it waives " +
      "nothing else — CI and any required code review still apply."
    );
  }
  if (verdict === "iterate") {
    return (
      "The human wants you to KEEP ITERATING — this is not approved yet." +
      (said || " They left no comment, so tighten what you flagged as uncertain.") +
      "\nMake the changes, verify them, then call request_human_review again with fresh " +
      "evidence. Don't merge before an approval."
    );
  }
  return (
    "The human said STOP WORK on this change." +
    said +
    "\nMake no further changes, don't merge, and don't open anything new for it. " +
    "Say briefly where you left it, and end your turn."
  );
}

/**
 * The plain question a takeover card is built on. Written for a client that
 * predates the takeover card and renders an ordinary question: it must still
 * say what to do and offer both outcomes, or the agent is stranded on a card
 * nobody can answer. Also the key the answer comes back under.
 */
export function browserTakeoverQuestion(takeover: BrowserTakeoverPayload): ManagerAskQuestion {
  const lines = [
    takeover.reason,
    `Open the agent's ${takeover.server} browser from the chat header ("Take over"), turn on ` +
      "control, do it, then pick one below.",
  ];
  if (takeover.page) lines.push(`It is on: ${takeover.page.title || takeover.page.url} (${takeover.page.url})`);
  return {
    header: "Browser",
    question: lines.join("\n\n"),
    options: [
      {
        label: BROWSER_TAKEOVER_ANSWERS.done,
        description: "Finished — the agent carries on from the page as you left it.",
      },
      {
        label: BROWSER_TAKEOVER_ANSWERS.cant,
        description: "You couldn't (or won't) do it — the agent finds another way or stops.",
      },
    ],
  };
}

/**
 * What a takeover outcome tells the agent. One function for the live tool
 * result and for the message a late answer travels as, so "done" means the
 * same thing however fast the human was.
 */
export function browserTakeoverOutcomeText(outcome: BrowserTakeoverOutcome, note?: string): string {
  const said = note ? ` Their note: "${note}"` : "";
  if (outcome === "done") {
    return (
      "The human finished in your browser and handed it back." +
      said +
      "\nThe page may have changed while they were driving (navigated, logged in, opened or " +
      "closed tabs, filled fields). Re-read it — browser_snapshot (playwright) or take_snapshot " +
      "(chrome-devtools), and list the tabs if a new one may have opened — before your next " +
      "action. Element refs from before the handover are stale."
    );
  }
  return (
    "The human could NOT do it and handed the browser back." +
    (said || " They left no note.") +
    "\nDon't ask again for the same step unless they tell you to. Find another way, or say what " +
    "is blocked and end your turn. The page may still have changed, so re-read it before acting."
  );
}

/**
 * Why `request_browser_takeover` cannot put a card up, worded for the agent to
 * fix — or null when there is exactly one live local browser to hand over (or
 * the agent named which). Pure, so the refusals are testable without a broker.
 */
export function pickTakeoverServer(
  offered: readonly BrowserMcpServer[],
  status: BrowserPreviewStatus,
  wanted?: BrowserMcpServer,
): { server: BrowserMcpServer; page?: { title: string; url: string } } | { refusal: string } {
  const open = (s: BrowserMcpServer) =>
    s === "playwright" ? "browser_navigate (playwright)" : "new_page / navigate_page (chrome-devtools)";
  if (wanted && !offered.includes(wanted)) {
    return {
      refusal:
        `${wanted}'s browser has no live preview in this session, so it can't be handed to the ` +
        `human (the project turned browser.preview off, or that engine has no CDP port). ` +
        `Use ${offered.join(" or ")} for the step that needs them.`,
    };
  }
  const rows = status.servers.filter((s) => offered.includes(s.server) && (!wanted || s.server === wanted));
  const live = rows.filter((s) => s.state === "live");
  if (live.length === 0) {
    if (rows.some((s) => s.state === "remote")) {
      return {
        refusal:
          "Your browser runs on another machine (MCP placement), where Dispatch's live preview " +
          "can't reach it, so there is nothing to hand the human. Ask them with ask_user instead.",
      };
    }
    const which = wanted ? [wanted] : offered;
    return {
      refusal:
        `No browser is open for the human to take over${wanted ? ` on ${wanted}` : ""}. Open the ` +
        `page they need first — ${which.map(open).join(", or ")} — then call this again.`,
    };
  }
  if (live.length > 1) {
    return {
      refusal:
        "Both bundled browsers are open, so it's ambiguous which one the human should drive. " +
        'Call again with server: "playwright" or "chrome-devtools" — the one on the page that needs them.',
    };
  }
  const pick = live[0]!;
  // Only when unambiguous: naming one of several tabs could send the human to
  // the wrong page, and the card works without it.
  const only = pick.targets.length === 1 ? pick.targets[0]! : undefined;
  return { server: pick.server, ...(only ? { page: { title: only.title, url: only.url } } : {}) };
}

export function createHumanTools(ctx: ManagerMcpContext) {
  const askUser = tool(
    "ask_user",
    "Ask the human one to three structured questions and wait for their answer. " +
      "Use this when a choice materially changes the work and cannot be inferred. " +
      "Each question can be single-select (radio) or multi-select (checkbox); the UI " +
      "also offers a free-form answer. An optional inactivity timeout resets while the human " +
      "types or selects options. A decline is a final answer, not a reason to retry.",
    {
      questions: z
        .array(
          z.object({
            header: z
              .string()
              .min(1)
              .max(24)
              .describe("Short label shown above the question."),
            question: z.string().min(1).describe("The question shown to the human."),
            multiSelect: z
              .boolean()
              .optional()
              .describe("True for checkboxes; false or omitted for radio buttons."),
            options: z
              .array(
                z.object({
                  label: z.string().min(1).describe("Short choice label."),
                  description: z
                    .string()
                    .optional()
                    .describe("One sentence explaining the choice or tradeoff."),
                }),
              )
              .min(2)
              .max(5)
              .describe("Two to five choices. Dispatch also adds a free-form option."),
          }),
        )
        .min(1)
        .max(3)
        .describe("One to three questions presented in one card."),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(ASK_USER_TIMEOUT_CAP_SECONDS)
        .optional()
        .describe(
          "Optional inactivity timeout in seconds. Typing or selecting an option resets it.",
        ),
    },
    async ({ questions, timeoutSeconds }, extra): Promise<CallToolResult> => {
      const result = await ctx.broker.askUser(
        ctx.chatId,
        questions,
        timeoutSeconds,
        combinedSignal(extraSignal(extra), ctx.signal),
      );
      if (result.status === "unavailable") {
        return textResult(
          `The question could not be shown to the human. ${result.message}\n` +
            JSON.stringify(result),
        );
      }
      if (result.status === "declined") {
        return textResult(
          `The human declined to answer.${result.message ? ` ${result.message}` : ""}\n` +
            JSON.stringify(result),
        );
      }
      if (result.status === "timed_out") {
        return textResult(`The question timed out without an answer. ${result.message}\n${JSON.stringify(result)}`);
      }
      return textResult(`The human answered:\n${JSON.stringify(result.answers, null, 2)}`);
    },
  );

  const requestHumanReview = tool(
    "request_human_review",
    "Put your change in front of the human and WAIT for their verdict: Approve, Keep iterating, or " +
      "Stop work — each can carry a comment. Use it when you aren't confident the change is right " +
      "(anything visual especially), or when the human asked to see it before it merges — instead " +
      "of merging, and instead of ending your turn with a link they may never open. SHOW, don't " +
      "tell: attach screenshots, the URL of a running dev server (start one with run_subapp), " +
      "and/or artifacts you published with artifact_create. The human skims this card, so the summary is capped at " +
      `${HUMAN_REVIEW_SUMMARY_MAX} characters: what changed and what you're unsure about, nothing ` +
      "else. Act on the verdict you get back. If this call errors or times out before they " +
      "answer, that is NOT a verdict: don't merge, say you're waiting on their review and end " +
      "your turn. Their verdict still reaches you as a message when they give it.",
    {
      title: z
        .string()
        .min(1)
        .max(HUMAN_REVIEW_TITLE_MAX)
        .describe("Headline of what to review, e.g. 'Review card for human sign-off'."),
      summary: z
        .string()
        .min(1)
        .max(HUMAN_REVIEW_SUMMARY_MAX)
        .describe(
          `At most ${HUMAN_REVIEW_SUMMARY_MAX} characters — two or three sentences. What changed ` +
            "and what you want a second opinion on. No changelog: the evidence carries the detail.",
        ),
      screenshots: z
        .array(z.string().min(1))
        .max(HUMAN_REVIEW_MAX_SCREENSHOTS)
        .optional()
        .describe(
          "Absolute paths to screenshot files on this machine (PNG/JPEG/WebP — e.g. what " +
            "browser_take_screenshot saved), or http(s) image URLs. Shown on the card. For " +
            "anything that MOVES — a flow, an animation, a before/after — attach a short " +
            "WebM or MP4 clip (≤32 MB); it plays inline, muted and looping. Never convert a " +
            "recording to GIF for this: a GIF is 10–50× the bytes and loads far slower.",
        ),
      previewUrl: z
        .string()
        .regex(HTTP_URL_RE)
        .optional()
        .describe("A running dev server the human can click through — the URL run_subapp gave you."),
      artifacts: z
        .array(z.string().min(1))
        .max(HUMAN_REVIEW_MAX_ARTIFACTS)
        .optional()
        .describe(
          "Ids of artifacts in THIS chat (what artifact_create returned) for the human to open " +
            "from the card. Each is pinned to its current version, so publish the final edit " +
            "BEFORE asking — a later artifact_update is not what they approved.",
        ),
      prUrl: z
        .string()
        .regex(HTTP_URL_RE)
        .optional()
        .describe("The pull request, when there is one."),
    },
    async (args, extra): Promise<CallToolResult> => {
      const screenshots = args.screenshots ?? [];
      const artifacts = args.artifacts ?? [];
      if (!screenshots.length && !artifacts.length && !args.previewUrl && !args.prUrl) {
        // A summary alone asks the human to take your word for it — which is the
        // thing this card exists to avoid. That's a question, and has a tool.
        return textResult(
          "request_human_review needs something to look at: screenshots, artifacts, a " +
            "previewUrl of a running dev server, or at least the prUrl. For a question that needs no evidence, " +
            "use ask_user.",
          true,
        );
      }
      const result = await ctx.broker.requestHumanReview(
        ctx.chatId,
        {
          title: args.title,
          summary: args.summary,
          screenshots,
          artifacts,
          previewUrl: args.previewUrl,
          prUrl: args.prUrl,
        },
        combinedSignal(extraSignal(extra), ctx.signal),
      );
      if (result.status === "invalid") {
        return textResult(`The review card was not shown. ${result.message}`, true);
      }
      if (result.status === "unavailable") {
        return textResult(
          `The review could not be shown to the human. ${result.message}\n${JSON.stringify(result)}`,
        );
      }
      if (result.status === "dismissed") {
        // Not a verdict, so not an approval. The usual cause is the human typing
        // into the composer instead — and that message is what to act on.
        return textResult(
          "The human dismissed the review without a verdict" +
            `${result.message ? ` (${result.message})` : ""}. This is NOT an approval — don't ` +
            "merge on it. Follow whatever they said instead.\n" +
            JSON.stringify(result),
        );
      }
      return textResult(
        `${humanReviewVerdictText(result.verdict, result.comment)}\n` +
          JSON.stringify({ verdict: result.verdict, comment: result.comment ?? null }),
      );
    },
  );

  const requestBrowserTakeover = tool(
    "request_browser_takeover",
    "Ask the human to take over YOUR browser (the bundled playwright / chrome-devtools one) for a " +
      "step only a person can do — log in, solve a captcha, approve a 2FA prompt, pick something " +
      "by eye — and WAIT until they hand it back. They drive it from Dispatch's live preview, " +
      "which shows the page your browser is on, so open the page they need BEFORE calling. " +
      "Returns their outcome — done, or couldn't do it — plus any note. The page may have " +
      "changed while they were driving: re-read it (browser_snapshot / take_snapshot) before " +
      "your next action; element refs from before are stale. Not for things you can do " +
      "yourself, and not for questions (ask_user). Fails at once, putting nothing in front of " +
      "the human, when there is no open browser to hand over. If the call errors or times out " +
      "before they answer, that is NOT a handback: say you're waiting on them and end your " +
      "turn; their answer still reaches you as a message.",
    {
      reason: z
        .string()
        .min(1)
        .max(BROWSER_TAKEOVER_REASON_MAX)
        .describe(
          "Written for the HUMAN, shown on the card and over the live browser: what to do and " +
            "when to hand back, e.g. 'Log in to the staging dashboard with your account, then " +
            `hand back.' At most ${BROWSER_TAKEOVER_REASON_MAX} characters.`,
        ),
      server: z
        .enum(BROWSER_MCP_SERVERS)
        .optional()
        .describe(
          "Which browser: the server whose tools opened the page. Needed only when both are open.",
        ),
    },
    async (args, extra): Promise<CallToolResult> => {
      const takeover = ctx.browserTakeover;
      const ask = ctx.broker.requestBrowserTakeover?.bind(ctx.broker);
      if (!takeover || !ask) {
        return textResult("This session has no browser with a live preview to hand over.", true);
      }
      let status: BrowserPreviewStatus;
      try {
        status = await takeover.status();
      } catch (err) {
        return textResult(
          `Could not check your browser's preview, so no card was shown: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
      const picked = pickTakeoverServer(takeover.servers, status, args.server);
      if ("refusal" in picked) return textResult(picked.refusal, true);
      const result = await ask(
        ctx.chatId,
        { reason: args.reason, server: picked.server, ...(picked.page ? { page: picked.page } : {}) },
        combinedSignal(extraSignal(extra), ctx.signal),
      );
      if (result.status === "unavailable") {
        return textResult(`The takeover card could not be shown. ${result.message}`, true);
      }
      if (result.status === "dismissed") {
        return textResult(
          "The takeover card was withdrawn without the human handing the browser back" +
            `${result.message ? ` (${result.message})` : ""}. Don't assume the step was done. ` +
            "Follow whatever they said instead, and re-read the page before acting on it.\n" +
            JSON.stringify(result),
        );
      }
      return textResult(
        `${browserTakeoverOutcomeText(result.outcome, result.note)}\n` +
          JSON.stringify({ outcome: result.outcome, server: picked.server, note: result.note ?? null }),
      );
    },
  );

  return { askUser, requestHumanReview, requestBrowserTakeover };
}
