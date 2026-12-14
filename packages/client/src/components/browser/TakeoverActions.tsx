import { useState } from "react";
import { create } from "zustand";
import { Check, Undo2 } from "lucide-react";
import { BROWSER_TAKEOVER_ANSWERS, type BrowserTakeoverOutcome } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { cn } from "../../lib/cn.js";
import { actions } from "../../lib/actions.js";
import { takeoverAnswer } from "../../lib/browserTakeover.js";

/**
 * Takeover cards answered from THIS tab, shared by the chat card and the
 * viewer's strip. Both can be on screen at once (the pane sits beside the
 * transcript), and a latch per component would let one press in each send a
 * second answer, which the server rejects with a red toast.
 */
const useSent = create<{ sent: Record<string, BrowserTakeoverOutcome> }>(() => ({ sent: {} }));

/**
 * The two ways to end a `request_browser_takeover` card, each with an optional
 * note. Rendered on the chat card AND in the viewer's request strip: on a
 * phone the viewer is a full-screen sheet over the transcript, and a human who
 * just logged in should not have to close it and scroll back to hand back.
 */
export function TakeoverActions({
  chatId,
  requestId,
  compact = false,
}: {
  chatId: string;
  requestId: string;
  /** The viewer strip: one line, smaller controls. */
  compact?: boolean;
}) {
  const [note, setNote] = useState("");
  const sent = useSent((s) => s.sent[requestId]);
  const busy = sent !== undefined;

  const resolve = (outcome: BrowserTakeoverOutcome) => {
    if (busy) return;
    useSent.setState((s) => ({ sent: { ...s.sent, [requestId]: outcome } }));
    actions.answerQuestion(chatId, requestId, takeoverAnswer(outcome, note));
  };

  const input = (
    <input
      value={note}
      onChange={(e) => setNote(e.target.value)}
      disabled={busy}
      aria-label="Note for the agent"
      placeholder="Note for the agent (optional)"
      className={cn(
        "min-w-0 rounded-md border border-line bg-panel-2 px-2 text-primary",
        "placeholder:text-faint focus:border-line-strong focus:outline-none",
        compact ? "h-7 flex-1 basis-40 text-xs" : "h-8 w-full text-sm",
      )}
    />
  );
  const buttons = (
    <>
      <Button
        variant="primary"
        size={compact ? "sm" : "md"}
        leftIcon={<Check />}
        disabled={busy}
        onClick={() => resolve("done")}
      >
        {sent === "done" ? "Handing back…" : BROWSER_TAKEOVER_ANSWERS.done}
      </Button>
      <Button
        variant="default"
        size={compact ? "sm" : "md"}
        leftIcon={<Undo2 />}
        disabled={busy}
        onClick={() => resolve("cant")}
      >
        {sent === "cant" ? "Sending…" : BROWSER_TAKEOVER_ANSWERS.cant}
      </Button>
    </>
  );

  if (compact) {
    // The pair wraps as ONE unit: split, "I can't do this" ended up alone on a
    // second line under "Done", reading as a separate, lesser control.
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {input}
        <div className="flex shrink-0 items-center gap-1.5">{buttons}</div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {input}
      {/* On a phone the two don't fit one line beside each other's labels;
          growing them makes the wrap a deliberate two-row layout. */}
      <div className="flex flex-wrap items-center gap-2 max-sm:[&>button]:grow">{buttons}</div>
    </div>
  );
}
