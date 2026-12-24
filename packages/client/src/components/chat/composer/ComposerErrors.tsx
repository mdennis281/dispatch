import { X } from "lucide-react";
import type { Dictation } from "../../../lib/useDictation.js";
import { IconButton } from "../../ui/IconButton.js";
import type { PersonaPicker } from "../PersonaControl.js";

/** What went wrong, inside the box: one row per source, because they are unrelated. */
export function ComposerErrors({
  error,
  dictation,
  persona,
}: {
  /** A send, an upload or a pin that failed. */
  error: string | null;
  dictation: Dictation;
  persona: PersonaPicker;
}) {
  return (
    <>
      {error && (
        <div className="px-3 pt-2 text-xs text-danger" role="alert">
          {error}
        </div>
      )}

      {/* A failed mic is reported separately from `error` (send/upload
          failures): the two are unrelated, and one must not clear the other. */}
      {dictation.error && (
        <div
          className="flex items-start gap-2 px-3 pt-2 text-xs text-danger"
          role="alert"
        >
          <span className="min-w-0 flex-1">{dictation.error}</span>
          <button
            onClick={dictation.dismissError}
            aria-label="Dismiss"
            className="shrink-0 text-faint hover:text-danger [&_svg]:size-3"
          >
            <X />
          </button>
        </div>
      )}

      {/* Persona failures get their own slot for the same reason. */}
      {persona.error && (
        <div className="flex items-center gap-2 px-3 pt-2 text-xs text-danger" role="alert">
          <span className="min-w-0 flex-1">{persona.error}</span>
          <IconButton tip="Dismiss" onClick={persona.dismissError} className="shrink-0">
            <X />
          </IconButton>
        </div>
      )}
    </>
  );
}
