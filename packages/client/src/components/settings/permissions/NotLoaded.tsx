import { InlineError } from "../../sidebar/Modal.js";

/** In place of a section with nothing to show yet, and saying so when it never will. */
export function NotLoaded({ error }: { error: string | null }) {
  return error ? <InlineError message={error} /> : <p className="text-xs text-faint">Loading…</p>;
}
