import { useEffect } from "react";

/** What one Escape press should do to a full-window page. */
export type EscapeOutcome = "ignore" | "blur" | "leave";

export function escapeOutcome(press: {
  /** Handled already, or a held key repeating after the press that was. */
  handled: boolean;
  /** A dialog, a sheet or a hover card was open when the key went down. */
  dialogOpen: boolean;
  /** The caret is in a text field, a select or an editor. */
  inField: boolean;
}): EscapeOutcome {
  if (press.handled || press.dialogOpen) return "ignore";
  // Leaving from inside a field would throw away what was typed in the forms
  // that keep their text to themselves (a new skill, a house rule). The first
  // press leaves the field, the second leaves the page.
  return press.inField ? "blur" : "leave";
}

const inField = (el: Element | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/**
 * Leave the page on Escape, unless something on it wanted the key.
 *
 * Whether something is open over the page is read in the CAPTURE phase. `Modal`
 * and `HoverCard` close themselves without marking the event, so by the time the
 * press bubbles up to `window` one can already be gone, and a single Escape
 * would close it and the page behind it.
 */
export function useLeaveOnEscape(leave: () => void): void {
  useEffect(() => {
    let dialogOpen = false;
    const onCapture = (e: KeyboardEvent) => {
      if (e.key === "Escape") dialogOpen = isDialogOpen();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const active = document.activeElement;
      const outcome = escapeOutcome({
        handled: e.defaultPrevented || e.repeat || e.isComposing,
        dialogOpen,
        inField: inField(active),
      });
      if (outcome === "blur") (active as HTMLElement).blur();
      else if (outcome === "leave") leave();
    };
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [leave]);
}

/** A closed `Drawer` stays mounted with `aria-modal` on it, marked `inert`. */
function isDialogOpen(): boolean {
  return document.querySelector('[aria-modal="true"]:not([inert]), [data-hover-card]') !== null;
}
