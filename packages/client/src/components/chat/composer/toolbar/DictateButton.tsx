import { Mic } from "lucide-react";
import { cn } from "../../../../lib/cn.js";
import { PTT_LABEL, type Dictation } from "../../../../lib/useDictation.js";
import { IconButton } from "../../../ui/IconButton.js";

/**
 * Dictation. One control, two gestures: tap to latch the mic on, or press and hold to
 * talk only while held (as does holding the push-to-talk key anywhere).
 * `onPointerDown` rather than `onClick` is what makes the hold gesture possible at
 * all — and it starts capturing on the way down, so holding doesn't clip the first
 * word.
 *
 * This is also why Dictate is the LAST control the row gives up when it runs out of
 * width: press-and-hold cannot survive a menu that closes on selection, so the menu's
 * copy of it is a plain toggle and the gesture only exists here.
 */
export function DictateButton({ dictation, phone }: { dictation: Dictation; phone: boolean }) {
  return (
    <IconButton
      size={phone ? "md" : "sm"}
      tip={
        dictation.unavailable
          ? "Dictation unavailable"
          : dictation.listening
            ? "Stop dictating (or release)"
            : `Dictate — tap to toggle, hold to talk (${PTT_LABEL})`
      }
      aria-pressed={dictation.listening}
      disabled={!!dictation.unavailable}
      active={dictation.listening}
      onPointerDown={(e) => {
        // Keep the caret in the message box; a focus jump to the button
        // would land the dictated text nowhere.
        e.preventDefault();
        dictation.pressStart();
      }}
      onPointerUp={dictation.pressEnd}
      onPointerCancel={dictation.pressEnd}
      onPointerLeave={dictation.pressEnd}
      className={cn(dictation.listening && "text-danger")}
    >
      <Mic className={cn(dictation.listening && "animate-pulse")} />
    </IconButton>
  );
}
