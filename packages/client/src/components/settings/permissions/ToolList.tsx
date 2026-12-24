/** A list of tools a person can read: what each does first, its raw name second. */
import { useState } from "react";
import { Plus, X } from "lucide-react";
import { describeToolEntry, exactToolNameFault } from "@dispatch/shared";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { ToolPicker } from "./ToolPicker.js";
import { coveredBy, groupTools } from "./toolOptions.js";

export function ToolList({
  tools,
  onChange,
  exact,
  busy,
  empty,
  addLabel,
  removeTip,
}: {
  tools: readonly string[];
  /** Told what changed, not the new list: the caller may need to apply it to a fresher one. */
  onChange?: (change: { add: string[] } | { remove: string }) => void;
  /** Only exact names do anything on this list (blocked, only-these). */
  exact?: boolean;
  busy?: boolean;
  empty: string;
  addLabel: string;
  removeTip: (label: string) => string;
}) {
  const [picking, setPicking] = useState(false);
  const groups = groupTools(tools.map((entry) => ({ entry, ...describeToolEntry(entry) })));
  return (
    <div className="space-y-1.5">
      {groups.length === 0 ? (
        <p className="rounded-md border border-dashed border-line-soft px-2.5 py-2 text-xs text-muted">{empty}</p>
      ) : (
        <div className="overflow-hidden rounded-md border border-line-soft">
          {groups.map(({ group, items }) => (
            <section key={group} className="border-t border-line-soft first:border-t-0">
              <h4 className="bg-panel-2/50 px-2.5 py-1 text-2xs font-medium text-faint">{group}</h4>
              <ul className="divide-y divide-line-soft">
                {items.map(({ entry, label }) => {
                  const fault = exact ? exactToolNameFault(entry) : null;
                  const cover = exact ? undefined : coveredBy(entry, tools);
                  return (
                    <li key={entry} className="flex items-center gap-2 px-2.5 py-1">
                      <div className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-2">
                        <div className="shrink-0 text-xs text-primary">{label}</div>
                        {label !== entry && <div className="min-w-0 truncate cm-mono !text-2xs text-faint">{entry}</div>}
                        {fault && <div className="text-2xs text-warn">Blocks nothing: needs an exact tool name.</div>}
                        {cover && <div className="shrink-0 text-2xs text-faint">covered by {cover}</div>}
                      </div>
                      {onChange && (
                        <IconButton type="button" tip={removeTip(label)} disabled={busy} onClick={() => onChange({ remove: entry })}>
                          <X />
                        </IconButton>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      {onChange &&
        (picking ? (
          <ToolPicker exact={exact} exclude={tools} onPick={(add) => onChange({ add })} onClose={() => setPicking(false)} />
        ) : (
          <Button type="button" leftIcon={<Plus />} disabled={busy} onClick={() => setPicking(true)}>
            {addLabel}
          </Button>
        ))}
    </div>
  );
}

/** A {@link ToolList} change applied to a list. */
export function applyToolChange(tools: readonly string[], change: { add: string[] } | { remove: string }): string[] {
  return "remove" in change ? tools.filter((t) => t !== change.remove) : [...new Set([...tools, ...change.add])];
}
