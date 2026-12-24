/**
 * Two pages of the options menu, as functions to CALL rather than components to render.
 *
 * The menu swaps its pages in place, and the first row of these two is the same kind of
 * element as the first row of the menu's root. Called, they are part of the menu's own
 * output, so React keeps that row's DOM node across the swap and the keyboard stays on it:
 * opening Attach leaves the focus on "Attach files…". As components they would be a
 * different type from the root, the node would be replaced, and the focus dropped.
 */
import { Check, File as FileIcon, Paperclip, RotateCcw } from "lucide-react";
import { EffortChip } from "../../../agents/runVisuals.js";
import { EffortGauge } from "../../../ui/EffortGauge.js";
import { MenuItem } from "../../../ui/Popover.js";
import type { ChatConfig } from "../useChatConfig.js";

/** The effort list. */
export function effortRows({
  config: { effort, effectiveEffort, effortOptions, effortInherit, setEffort },
  close,
  dense,
}: {
  config: ChatConfig;
  close: () => void;
  dense: boolean;
}) {
  return (
    <div className="flex flex-col">
      <MenuItem
        icon={<RotateCcw />}
        hint={effortInherit.hint}
        dense={dense}
        active={effortInherit.active}
        onClick={() => {
          effortInherit.onSelect();
          close();
        }}
      >
        <span className="flex items-center gap-2">
          {effortInherit.label}
          {effortInherit.active && <Check className="size-3 text-accent" />}
        </span>
      </MenuItem>
      <div className="my-1 h-px bg-line" />
      {effortOptions.map((o) => (
        <MenuItem
          key={o.value}
          dense={dense}
          icon={<EffortGauge effort={o.value} />}
          hint={o.hint}
          active={o.value === effort && !effortInherit.active}
          onClick={() => {
            setEffort(o.value);
            close();
          }}
        >
          <span className="flex items-center gap-2">
            {o.label}
            {o.value === effort && !effortInherit.active && <Check className="size-3 text-accent" />}
          </span>
        </MenuItem>
      ))}
      {/* The same "what actually ran" disclosure the wide toolbar makes inline. */}
      {effectiveEffort && effectiveEffort !== effort && (
        <div className="px-3 py-2">
          <EffortChip effort={effectiveEffort} label="running at" />
        </div>
      )}
    </div>
  );
}

/** Attach's two actions — split because the OS dialog can't return a path. */
export function attachRows({
  onUpload,
  onInsertPath,
  close,
  dense,
}: {
  /** Open the OS file dialog. */
  onUpload: () => void;
  /** Open the server-backed path picker. */
  onInsertPath: () => void;
  close: () => void;
  dense: boolean;
}) {
  return (
    <div className="flex flex-col">
      <MenuItem
        dense={dense}
        icon={<Paperclip />}
        hint="upload"
        onClick={() => {
          onUpload();
          close();
        }}
      >
        Attach files…
      </MenuItem>
      <MenuItem
        dense={dense}
        icon={<FileIcon />}
        hint="as text"
        onClick={() => {
          // Close FIRST: the menu is a Popover that traps focus, and the picker
          // autofocuses its search box the frame it mounts.
          close();
          onInsertPath();
        }}
      >
        Insert file path…
      </MenuItem>
    </div>
  );
}
