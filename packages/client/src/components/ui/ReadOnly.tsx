/**
 * What a read-only (viewer) account sees in place of a control it may not use.
 *
 * The server refuses every one of these actions anyway (`viewer-policy.ts`).
 * Hiding them is not the protection — it is so a viewer is not offered a
 * button whose only possible outcome is a 403 toast, and so the reason is
 * stated once, in the same words everywhere, instead of discovered by trial.
 */
import type { ReactNode } from "react";
import { Eye } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { useReadOnly } from "../../stores/auth.js";

export const READ_ONLY_HINT = "Read-only access — you can view, but not change anything.";

export function ReadOnlyHint({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <p
      role="note"
      className={cn("flex items-center gap-1.5 text-xs text-muted [&_svg]:size-3.5 [&_svg]:shrink-0", className)}
    >
      <Eye aria-hidden />
      <span>{children ?? READ_ONLY_HINT}</span>
    </p>
  );
}

/**
 * Disable every native control inside, for a viewer. A `<fieldset disabled>`
 * rather than a prop threaded through each control: it reaches inputs, selects
 * and buttons that know nothing about roles, including ones added later. It has
 * no box of its own (`display: contents`), so a cluster of action buttons in a
 * row whose layout must not move — a panel header, a card's trailing actions —
 * stays put. The disabled state is DOM semantics, not layout, so it still
 * reaches every control inside.
 */
export function ReadOnlyDisabled({ children }: { children: ReactNode }) {
  const readOnly = useReadOnly();
  if (!readOnly) return <>{children}</>;
  return (
    <fieldset disabled aria-disabled title={READ_ONLY_HINT} className="contents">
      {children}
    </fieldset>
  );
}
