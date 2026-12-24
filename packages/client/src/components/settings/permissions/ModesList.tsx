/** Every mode with what it permits in one line, opening the one editor. */
import { useEffect, useState } from "react";
import { ChevronRight, Lock, Plus } from "lucide-react";
import { isEditableHome, type ModeCatalogEntry } from "@dispatch/shared";
import { cn } from "../../../lib/cn.js";
import { reloadModes, usePermissions } from "../../../stores/permissions.js";
import { InlineError } from "../../sidebar/Modal.js";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { RowButton } from "../../ui/RowButton.js";
import { ModeEditor, type EditorTarget } from "./ModeEditor.js";
import { isDefaultMode, modeInUse, modeKey, modeSections, modeSummary, modeTitle } from "./modesModel.js";

export function ModesList() {
  const { modes, defaultModeId, error, focus, load, taken } = usePermissions();
  const [target, setTarget] = useState<EditorTarget | null>(null);
  // Every visit: an agent or a hand edit may have changed a mode since the last.
  useEffect(() => void load(), [load]);

  useEffect(() => {
    if (focus?.kind !== "mode" || !modes) return;
    const { modeId, projectId } = focus;
    const entry = projectId ? modes.find((e) => e.mode.id === modeId && e.mode.projectId === projectId) : modeInUse(modes, modeId);
    if (entry) setTarget({ entry });
    taken();
  }, [focus, modes, taken]);

  if (error && !modes) return <InlineError message={error} />;
  if (!modes) return <p className="text-xs text-faint">Loading…</p>;

  const row = (e: ModeCatalogEntry) => (
    <li key={modeKey(e)}>
      <RowButton onClick={() => setTarget({ entry: e })} className="flex w-full items-center gap-2 px-2.5 py-2 hover:bg-hover">
        <span className={cn("min-w-0 flex-1", e.shadowed && "opacity-60")}>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-sm font-medium text-primary">{modeTitle(e)}</span>
            {isDefaultMode(e, defaultModeId) && <Chip tone="info">new chats start here</Chip>}
            {e.shadowed && <Chip tone="warn">not used</Chip>}
          </span>
          <span className="block text-xs leading-snug text-muted">{modeSummary(e.mode)}</span>
        </span>
        <span className="shrink-0 text-faint [&_svg]:size-3.5">
          {isEditableHome(e.home) ? <ChevronRight aria-hidden /> : <Lock aria-label="Can't be edited" />}
        </span>
      </RowButton>
    </li>
  );

  return (
    <div className="space-y-3">
      {modeSections(modes).map((s) => (
        <section key={s.title}>
          <h4 className="pb-1 text-2xs font-medium text-faint">{s.title}</h4>
          <ul className="divide-y divide-line-soft overflow-hidden rounded-md border border-line-soft">{s.entries.map(row)}</ul>
        </section>
      ))}
      <Button type="button" leftIcon={<Plus />} onClick={() => setTarget({ copyOf: null })}>
        New mode
      </Button>
      {target && (
        <ModeEditor
          // A copy opened from a mode is a new form, not that mode's edits.
          key={"entry" in target ? modeKey(target.entry) : `new:${target.copyOf ? modeKey(target.copyOf) : ""}`}
          target={target}
          onClose={() => setTarget(null)}
          onCopy={(copyOf) => setTarget({ copyOf })}
          onSaved={reloadModes}
        />
      )}
    </div>
  );
}
