import { useState } from "react";
import { create } from "zustand";
import { Check, Undo2 } from "lucide-react";
import { BROWSER_TAKEOVER_ANSWERS, type BrowserTakeoverOutcome } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { actions } from "../../lib/actions.js";
import { takeoverAnswer } from "../../lib/browserTakeover.js";
import { ReadOnlyDisabled } from "../ui/ReadOnly.js";

/**
 * Takeover cards answered from THIS tab, shared by the chat card and the
 * viewer's strip. Both can be on screen at once (the pane sits beside the
 * transcript), and a latch per component would let one press in each send a
 * second answer, which the server rejects with a red toast.
 */
const useSent = create<{ sent: Record<string, BrowserTakeoverOutcome> }>(() => ({ sent: {} }));

/** Answer one `request_browser_takeover` card, at most once from this tab. */
export function useTakeoverAnswer(chatId: string, requestId: string) {
  const sent = useSent((s) => s.sent[requestId]);
  const busy = sent !== undefined;
  const resolve = (outcome: BrowserTakeoverOutcome, note: string) => {
    if (busy) return;
    useSent.setState((s) => ({ sent: { ...s.sent, [requestId]: outcome } }));
    actions.answerQuestion(chatId, requestId, takeoverAnswer(outcome, note));
  };
  return { sent, busy, resolve };
}

/** "Done — hand back" and "I can't do this", in that order. */
export function TakeoverButtons({
  sent,
  busy,
  onResolve,
  size = "md",
}: {
  sent: BrowserTakeoverOutcome | undefined;
  busy: boolean;
  onResolve: (outcome: BrowserTakeoverOutcome) => void;
  size?: "sm" | "md";
}) {
  return (
    <>
      <Button variant="primary" size={size} leftIcon={<Check />} disabled={busy} onClick={() => onResolve("done")}>
        {sent === "done" ? "Handing back…" : BROWSER_TAKEOVER_ANSWERS.done}
      </Button>
      <Button variant="default" size={size} leftIcon={<Undo2 />} disabled={busy} onClick={() => onResolve("cant")}>
        {sent === "cant" ? "Sending…" : BROWSER_TAKEOVER_ANSWERS.cant}
      </Button>
    </>
  );
}

/**
 * The two ways to end a `request_browser_takeover` card, with an optional
 * note — as the chat card lays them out. The viewer has its own, quieter
 * arrangement of the same pieces (`RequestStrip` in ViewerStrip.tsx): on a
 * phone the viewer is a full-screen sheet over the transcript, and a human who
 * just logged in should not have to close it and scroll back to hand back.
 */
export function TakeoverActions({ chatId, requestId }: { chatId: string; requestId: string }) {
  const [note, setNote] = useState("");
  const { sent, busy, resolve } = useTakeoverAnswer(chatId, requestId);
  return (
    <ReadOnlyDisabled>
    <div className="flex flex-col gap-2">
      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        disabled={busy}
        aria-label="Note for the agent"
        placeholder="Note for the agent (optional)"
        className="h-8 w-full min-w-0 rounded-md border border-line bg-panel-2 px-2 text-sm text-primary placeholder:text-faint focus:border-line-strong focus:outline-none"
      />
      {/* On a phone the two don't fit one line beside each other's labels;
          growing them makes the wrap a deliberate two-row layout. */}
      <div className="flex flex-wrap items-center gap-2 max-sm:[&>button]:grow">
        <TakeoverButtons sent={sent} busy={busy} onResolve={(o) => resolve(o, note)} />
      </div>
    </div>
    </ReadOnlyDisabled>
  );
}
