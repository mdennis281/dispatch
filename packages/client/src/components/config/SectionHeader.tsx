/**
 * The heading every project-settings pane opens with: icon, label, an optional
 * count, header-right actions, and the section's `explainer` from the registry.
 *
 * Shared because six panes used to bypass ConfigSectionPane's own header and
 * hand-roll an h3 plus a paragraph of their own — so the registry's explainer
 * for Personas, Secrets, Issues, Scheduled chats, Agent context and Retention
 * was never shown, and each of those pages said something different from the
 * palette and the rail about what it was.
 */
import type { ReactNode } from "react";
import { Chip } from "../ui/Chip.js";
import { Spinner } from "../ui/Spinner.js";
import type { SectionDef } from "./sections.js";

export function SectionHeader({
  section,
  count,
  loading,
  actions,
}: {
  section: SectionDef;
  /** Omitted for sections that aren't a list. */
  count?: number;
  loading?: boolean;
  /** Right-aligned controls (Create with AI, New schedule, Poll now…). */
  actions?: ReactNode;
}) {
  const Icon = section.icon;
  return (
    <div>
      <div className="flex items-center gap-2 [&_svg]:size-4">
        <Icon className="shrink-0 text-accent" />
        <h3 className="text-base font-semibold text-primary">{section.label}</h3>
        {count != null && (
          <Chip tone={count ? "accent" : "muted"} mono>
            {count}
          </Chip>
        )}
        {loading && <Spinner size={12} />}
        {actions && <div className="ml-auto flex items-center gap-1.5">{actions}</div>}
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted">{section.explainer}</p>
    </div>
  );
}
