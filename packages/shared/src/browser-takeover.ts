/**
 * BROWSER TAKEOVER — the contract between `request_browser_takeover` (the
 * agent asking the human to drive its browser for a moment: log in, solve a
 * captcha, pick something by eye), the broker that raises its card, and the
 * card plus live-preview viewer that answer it.
 *
 * Like a human review (see `human-review.ts`), a takeover rides the QUESTION
 * channel: an `AskUserQuestion` permission with a `takeover` payload beside its
 * `questions`. That channel already owns the Attention Queue entry, the
 * notifier webhooks, restore-on-reload (`/api/attention/permissions`) and the
 * teardown that resolves whatever a stopped, ended or errored session left
 * pending. The client keys the viewer's "the agent is asking you" prominence
 * off the same `permission-request` / `permission-resolved` pair, so the
 * prominence cannot outlive the card on any of those paths — the class of bug
 * #579's review found, where a stopped turn left viewers paused because the
 * call they waited on never returned.
 *
 * A client from before the takeover card renders an ordinary two-option
 * question, which still unblocks the agent.
 *
 * The request grants nothing. Taking control of the preview is open to any
 * viewer at any time (#580); the card only says why the agent wants it now.
 */
import * as z from "zod";
import { BROWSER_MCP_SERVERS } from "./project-config.js";
import { QUESTION_NOTES_SEPARATOR } from "./human-review.js";

/**
 * Cap on the agent's reason. It is read in the card, in the viewer's strip
 * and in an Attention Queue row, often on a phone over the page itself. Enforced
 * at the tool schema, so an over-long one is rejected and rewritten rather
 * than clipped mid-sentence.
 */
export const BROWSER_TAKEOVER_REASON_MAX = 300;

export const BROWSER_TAKEOVER_OUTCOMES = ["done", "cant"] as const;
export type BrowserTakeoverOutcome = (typeof BROWSER_TAKEOVER_OUTCOMES)[number];

/**
 * The option label each outcome travels as. Spelled here because both sides
 * use it: the server builds the options and reads the answer back, the card
 * and the viewer strip send it. A label that disagreed would turn every
 * "Done" into "couldn't do it".
 */
export const BROWSER_TAKEOVER_ANSWERS: Record<BrowserTakeoverOutcome, string> = {
  done: "Done — hand back",
  cant: "I can't do this",
};

/** The page the browser was on when the card went up, when that was unambiguous. */
export const BrowserTakeoverPageSchema = z.object({
  title: z.string(),
  url: z.string(),
});

/** The `takeover` payload riding a takeover card's input. */
export const BrowserTakeoverPayloadSchema = z.object({
  reason: z.string().min(1),
  /** The bundled server whose browser the human should drive. */
  server: z.enum(BROWSER_MCP_SERVERS),
  page: BrowserTakeoverPageSchema.optional(),
});
export type BrowserTakeoverPayload = z.infer<typeof BrowserTakeoverPayloadSchema>;

/**
 * The takeover payload on a permission row's input, or null when this is some
 * other question. Parsed, not cast: the row is re-read from disk for the life
 * of the chat, and a malformed one must fall back to the plain question card.
 */
export function readBrowserTakeover(input: Record<string, unknown>): BrowserTakeoverPayload | null {
  const parsed = BrowserTakeoverPayloadSchema.safeParse(input.takeover);
  return parsed.success ? parsed.data : null;
}

/**
 * The outcome and note inside an answer string, or null for no answer.
 *
 * Anything that is not one of the two labels reads as DONE with the whole
 * text as the note: the only way to produce one is an older client's
 * free-form answer, and a human who typed prose back has handed the browser
 * back with something to say. Saying "can't" on their behalf would make the
 * agent give up on a task that may well be finished.
 */
export function parseBrowserTakeoverAnswer(
  answer: string | undefined,
): { outcome: BrowserTakeoverOutcome; note?: string } | null {
  const text = (answer ?? "").trim();
  if (!text) return null;
  const cut = text.indexOf(QUESTION_NOTES_SEPARATOR);
  const label = (cut >= 0 ? text.slice(0, cut) : text).trim();
  const note = cut >= 0 ? text.slice(cut + QUESTION_NOTES_SEPARATOR.length).trim() : "";
  const outcome = BROWSER_TAKEOVER_OUTCOMES.find((o) => BROWSER_TAKEOVER_ANSWERS[o] === label);
  if (!outcome) return { outcome: "done", note: text };
  return note ? { outcome, note } : { outcome };
}
