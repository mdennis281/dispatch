/**
 * A section's settings, group by group — the body of a settings page AND of
 * each section in a search result, so a setting looks the same in both.
 */
import { SectionLabel } from "../../ui/Panel.js";
import { cn } from "../../../lib/cn.js";
import { SettingRow } from "./SettingRow.js";
import type { SettingDef, SettingGroup, SettingsEnv } from "./types.js";

export const isVisible = (def: SettingDef, env: SettingsEnv) => !def.visible || def.visible(env);

/** The groups with their invisible settings removed, and any group left empty dropped. */
export function visibleGroups(groups: SettingGroup[], env: SettingsEnv): SettingGroup[] {
  return groups.flatMap((g) => {
    const settings = g.settings.filter((s) => isVisible(s, env));
    return settings.length ? [{ ...g, settings }] : [];
  });
}

export function SettingGroups({
  groups,
  compact = false,
}: {
  /** Already filtered for visibility (see `visibleGroups`). */
  groups: SettingGroup[];
  /** Search results: skip the group descriptions, which repeat once per hit. */
  compact?: boolean;
}) {
  return (
    <div className="space-y-4">
      {groups.map((g, i) => (
        <div key={g.title ?? `group-${i}`} className={cn(i > 0 && !compact && "border-t border-line-soft pt-3")}>
          {g.title && <SectionLabel className="px-0 pb-0.5">{g.title}</SectionLabel>}
          {g.description && !compact && (
            <p className="text-2xs leading-snug text-faint">{g.description}</p>
          )}
          <div className="divide-y divide-line-soft">
            {g.settings.map((s) => (
              <SettingRow key={s.id} def={s} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
