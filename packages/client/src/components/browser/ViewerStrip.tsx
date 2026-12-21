/**
 * The one strip a browser viewer may show between its toolbar and the page —
 * which one is decided by `viewerStrip` (lib/browserPreview). There used to be
 * two stacked strips plus a thick ring, ~190px of chrome in three warm colours
 * saying "you have control" four ways; the human called it "genuinely nasty".
 * Now the button and a 1px outline carry control, and a strip appears only
 * when it has something to say.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { Hand, MessageSquarePlus, TriangleAlert } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { Button } from "../ui/Button.js";
import { TakeoverButtons, useTakeoverAnswer } from "./TakeoverActions.js";
import { ReadOnlyDisabled } from "../ui/ReadOnly.js";

/**
 * The agent called `request_browser_takeover`. The reason is clamped to two
 * lines (expandable), the two resolutions sit on the same row as it when
 * there is room, and the note stays out of the way until asked for.
 */
export function RequestStrip({ chatId, reason, requestId }: { chatId: string; reason: string; requestId?: string }) {
  const textRef = useRef<HTMLParagraphElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);

  // Measured, not guessed from length: whether two lines hold the reason
  // depends on the pane's width, which the human can change at any time.
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || expanded) return;
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [reason, expanded]);

  return (
    <div
      role="region"
      aria-label="The agent's request"
      // Neutral ground with an accent edge, not an accent wash: on the dark
      // theme the amber ghost fill reads as muddy brown, and the request is
      // already marked by the hand, the label and the primary button.
      className="shrink-0 border-b border-line bg-panel px-3 py-1.5 text-xs shadow-[inset_2px_0_0_var(--color-accent)]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 grow basis-64 items-start gap-2">
          <Hand aria-hidden className="mt-[3px] size-3.5 shrink-0 text-accent-hi" />
          <p ref={textRef} className={cn("min-w-0 flex-1 leading-5 text-primary", !expanded && "line-clamp-2")}>
            <span className="font-medium text-accent-hi">The agent asks: </span>
            {reason}
          </p>
          {(clamped || expanded) && (
            <Button
              variant="link"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="-my-0.5 shrink-0"
            >
              {expanded ? "Less" : "More"}
            </Button>
          )}
        </div>
        {requestId && <RequestActions chatId={chatId} requestId={requestId} />}
      </div>
    </div>
  );
}

function RequestActions({ chatId, requestId }: { chatId: string; requestId: string }) {
  const { sent, busy, resolve } = useTakeoverAnswer(chatId, requestId);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  return (
    <ReadOnlyDisabled>
    <>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<MessageSquarePlus />}
          aria-expanded={noteOpen}
          disabled={busy}
          onClick={() => setNoteOpen((v) => !v)}
          className={cn(note.trim() && "text-accent-hi")}
        >
          {note.trim() ? "Edit note" : "Add note"}
        </Button>
        <TakeoverButtons size="sm" sent={sent} busy={busy} onResolve={(o) => resolve(o, note)} />
      </div>
      {noteOpen && (
        <input
          autoFocus
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // Close the note, not the sheet the viewer sits in.
              e.preventDefault();
              setNoteOpen(false);
            }
          }}
          disabled={busy}
          aria-label="Note for the agent"
          placeholder="Note for the agent — sent with your answer"
          className="h-7 w-full min-w-0 basis-full rounded-md border border-line bg-surface px-2 text-xs text-primary placeholder:text-faint focus:border-accent-line focus:outline-none"
        />
      )}
    </>
    </ReadOnlyDisabled>
  );
}

/**
 * The human has control AND the agent is mid-turn without having asked —
 * the one case where both really are driving, and the only use of the warn
 * colour in the viewer.
 */
export function BothDrivingStrip() {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-warn/30 bg-warn-ghost px-3 py-1 text-xs leading-5 text-warn"
    >
      <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0">The agent is working too — its actions and yours can collide.</span>
    </div>
  );
}
