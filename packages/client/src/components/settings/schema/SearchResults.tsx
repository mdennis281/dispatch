/**
 * The detail pane while a settings search is live: every matching setting,
 * grouped under the section it lives in, each one the real control.
 *
 * Real controls rather than a list of links, because the search's job is
 * "change the thing", not "find out which page the thing is on" — and the
 * rows are the same `SettingRow`s the section renders, so editing one here is
 * editing it there (the draft, the dirty dot and the Save bar all agree).
 * Each section heading still opens that section, landing on its first hit,
 * for the times the neighbours matter.
 */
import type { ComponentType } from "react";
import { ArrowRight } from "lucide-react";
import { ReadOnlyHint } from "../../ui/ReadOnly.js";
import { RowButton } from "../../ui/RowButton.js";
import { useReadOnly } from "../../../stores/auth.js";
import { SettingGroups } from "./SettingGroups.js";
import { viewerEditable } from "./SettingRow.js";
import type { SectionHit } from "./search.js";
import type { SettingDef } from "./types.js";

export interface ResultSection {
  icon: ComponentType<{ className?: string }>;
  label: string;
}

export function SearchResults<Id extends string>({
  query,
  hits,
  sectionOf,
  open,
}: {
  query: string;
  hits: SectionHit<Id, SettingDef>[];
  sectionOf: (id: Id) => ResultSection | undefined;
  open: (id: Id, focus?: string) => void;
}) {
  const readOnly = useReadOnly();
  if (!hits.length) {
    return (
      <p className="py-10 text-center text-sm text-faint">
        No settings match “{query.trim()}”.
      </p>
    );
  }
  const total = hits.reduce((n, h) => n + h.count, 0);
  const locked =
    readOnly && hits.some((h) => h.groups.some((g) => g.settings.some((s) => !viewerEditable(s))));
  return (
    <div className="space-y-5" data-testid="settings-search-results">
      <p className="text-xs text-faint">
        {total} {total === 1 ? "setting" : "settings"} in {hits.length}{" "}
        {hits.length === 1 ? "section" : "sections"}
      </p>
      {locked && <ReadOnlyHint className="rounded-md border border-line-soft bg-inset px-3 py-2" />}
      {hits.map((h) => {
        const section = sectionOf(h.id);
        if (!section) return null;
        const Icon = section.icon;
        return (
          <section key={h.id} aria-label={section.label}>
            <RowButton
              onClick={() => open(h.id, h.first.id)}
              className="group mb-1 flex w-full items-center gap-2 rounded-md py-1 [&_svg]:size-4"
            >
              <Icon className="shrink-0 text-accent" />
              <span className="text-sm font-semibold text-primary">{section.label}</span>
              <span className="ml-auto flex items-center gap-1 text-2xs text-faint transition-colors group-hover:text-accent [&_svg]:size-3">
                Open section <ArrowRight />
              </span>
            </RowButton>
            <div className="rounded-lg border border-line bg-surface px-3 py-1">
              <SettingGroups groups={h.groups} compact />
            </div>
          </section>
        );
      })}
    </div>
  );
}
