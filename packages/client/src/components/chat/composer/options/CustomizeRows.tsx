import { Check, Eye } from "lucide-react";
import {
  allControls,
  hiddenCount,
  useComposerPrefs,
  type ComposerVisibility,
} from "../../../../lib/composerPrefs.js";
import { MenuItem } from "../../../ui/Popover.js";

/** Which controls the toolbar TRIES to show — nested under the options menu. */
export function CustomizeRows({
  visible,
  evicted,
  dense,
}: {
  visible: ComposerVisibility;
  /** How many of the shown controls did not fit. */
  evicted: number;
  dense: boolean;
}) {
  const toggleControl = useComposerPrefs((s) => s.toggle);
  const showAllControls = useComposerPrefs((s) => s.showAll);
  const hidden = hiddenCount(visible);
  return (
    <div className="flex flex-col">
      <div className="px-2 py-1 text-2xs uppercase tracking-wide text-faint">Show in composer</div>
      {allControls().map((c) => (
        <MenuItem
          key={c.id}
          dense={dense}
          icon={(visible[c.id] ?? true) ? <Check className="text-accent" /> : <span className="size-3" />}
          hint={c.hint}
          onClick={() => toggleControl(c.id)}
        >
          <span className={(visible[c.id] ?? true) ? "text-primary" : "text-muted"}>{c.label}</span>
        </MenuItem>
      ))}
      {hidden > 0 && (
        <>
          <div className="my-1 h-px bg-line" />
          <MenuItem icon={<Eye />} dense={dense} onClick={showAllControls}>
            Show all
          </MenuItem>
        </>
      )}
      {/* Wanting a control and not seeing it is the one confusing outcome of an
          automatic layout, so the menu says so rather than leaving you to
          wonder whether the toggle took. */}
      {evicted > 0 && (
        <div className="px-2 py-1.5 text-2xs leading-snug text-faint">
          {evicted} shown {evicted === 1 ? "control doesn't" : "controls don't"} fit this width and
          {evicted === 1 ? " is" : " are"} only in this menu. Widen the window or hide another.
        </div>
      )}
    </div>
  );
}
