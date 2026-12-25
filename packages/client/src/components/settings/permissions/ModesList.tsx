/** Every mode with what it permits in one line, opening the one editor. */
import { useEffect, useState } from "react";
import { ChevronRight, Lock, Plus } from "lucide-react";
import { isEditableHome, modeInEffect, type ModeCatalogEntry } from "@dispatch/shared";
import { cn } from "../../../lib/cn.js";
import { useReadOnly } from "../../../stores/auth.js";
import { reloadModes, usePermissionsData } from "../../../stores/permissions.js";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { RowButton } from "../../ui/RowButton.js";
import { ModeEditor, type EditorTarget } from "./ModeEditor.js";
import { NotLoaded } from "./NotLoaded.js";
import { isDefaultMode, modeKey, modeSections, modeSummary, modeTitle, unrestrictedNote } from "./modesModel.js";

export function ModesList() {
  const { modes, defaultModeId, error, loading, focus, taken } = usePermissionsData();
  const [target, setTarget] = useState<EditorTarget | null>(null);
  const viewer = useReadOnly();

  useEffect(() => {
    if (focus?.kind === "new") setTarget({ newIn: focus.projectId });
    // Not from the last visit's list, which can lack the mode or hold its old rules.
    else if (focus?.kind !== "mode" || !modes || loading) return;
    else {
      const entry = modeInEffect(modes, focus.modeId, focus.projectId);
      if (entry) setTarget({ entry });
    }
    taken();
  }, [focus, modes, loading, taken]);

  if (!modes) return <NotLoaded error={error} />;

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
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:justify-between sm:gap-4">
        <p className="text-xs leading-relaxed text-secondary">
          {viewer
            ? "Open a mode to see what it can use, and when it asks."
            : `${unrestrictedNote(modes) ?? "Open a mode to change what it can use."} Or make a new one with only the tools and MCP servers you choose.`}
        </p>
        {!viewer && (
          <Button type="button" variant="primary" leftIcon={<Plus />} className="shrink-0" onClick={() => setTarget({ newIn: undefined })}>
            New mode
          </Button>
        )}
      </div>
      {modeSections(modes).map((s) => (
        <section key={s.title}>
          <h4 className="pb-1 text-2xs font-medium text-faint">{s.title}</h4>
          <ul className="divide-y divide-line-soft overflow-hidden rounded-md border border-line-soft">{s.entries.map(row)}</ul>
        </section>
      ))}
      {target && (
        <ModeEditor
          // A copy opened from a mode is a new form, not that mode's edits.
          key={"entry" in target ? modeKey(target.entry) : `new:${"copyOf" in target ? modeKey(target.copyOf) : ""}`}
          target={target}
          onClose={() => setTarget(null)}
          onCopy={(copyOf) => setTarget({ copyOf })}
          onSaved={reloadModes}
        />
      )}
    </div>
  );
}
