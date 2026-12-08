/**
 * A number box over a LAYERED value — the control half of a numeric
 * `LayeredField`.
 *
 * It shows the EFFECTIVE number whether or not this layer pins one, which is
 * the point: the box these replaced was blank until you pinned, with the
 * inherited value in a placeholder, so "what does this project actually get?"
 * meant reading grey text and knowing that grey meant inherited.
 *
 * Showing the effective value in an editable box has one trap: clearing it is
 * how you go back to inheriting, so the moment you backspace to type a new
 * number the inherited value would snap back into the field under your cursor.
 * So while focused it edits its own text, reporting each keystroke as a pin
 * (or, when empty, as "inherit"); on blur it goes back to showing whatever
 * that resolved to.
 */
import { useState } from "react";
import type { Layered } from "@dispatch/shared";
import { numberField } from "../../lib/format.js";
import { TextInput } from "../sidebar/Modal.js";
import { cn } from "../../lib/cn.js";
import { LayeredField } from "./LayeredField.js";

/**
 * A whole numeric override row: this box inside its `LayeredField`, wired so
 * the pin, the "inheriting N from …" line and the reset all describe the same
 * layer. AgentContextPane and ProjectRetentionPane each hand-built this pairing;
 * keeping it in one place is what stops one of them showing a source the other
 * resolves differently.
 */
export function LayeredNumberField({
  label,
  description,
  pin,
  beneath,
  show = String,
  onSet,
  disabled,
}: {
  label: string;
  description: string;
  /** This layer's value; `undefined` inherits. */
  pin: number | undefined;
  /** What it resolves to with no pin at this layer — the reset target. */
  beneath: Layered<number>;
  /** How the inherited value reads — `0` means something different on each field. */
  show?: (n: number) => string;
  onSet: (n: number | undefined) => void;
  disabled?: boolean;
}) {
  return (
    <LayeredField
      label={label}
      description={description}
      pinned={pin !== undefined}
      source={pin !== undefined ? "project" : beneath.source}
      inheritedLabel={show(beneath.effective)}
      inheritedSource={beneath.source}
      onReset={() => onSet(undefined)}
      disabled={disabled}
    >
      <LayeredNumberInput
        pin={pin}
        inherited={beneath.effective}
        onChange={onSet}
        ariaLabel={label}
        disabled={disabled}
      />
    </LayeredField>
  );
}

export function LayeredNumberInput({
  pin,
  inherited,
  onChange,
  ariaLabel,
  disabled,
  className,
}: {
  /** This layer's value; `undefined` inherits. */
  pin: number | undefined;
  /** What it resolves to with no pin here. */
  inherited: number;
  /** `undefined` = go back to inheriting. */
  onChange: (next: number | undefined) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const effective = pin ?? inherited;
  // Width on a wrapper and `!` on the colour: `controlCls` already carries
  // `w-full` and `text-primary`, and `cn` is plain clsx with no tailwind-merge,
  // so a competing class here would lose or win by stylesheet order.
  return (
    <div className={cn("w-24", className)}>
      <TextInput
        mono
        inputMode="numeric"
        aria-label={ariaLabel}
        disabled={disabled}
        className={cn("text-right", pin === undefined && editing === null && "!text-muted")}
        value={editing ?? String(effective)}
        // Emptied mid-edit, the box would otherwise go blank with no hint that
        // leaving it that way means "inherit this".
        placeholder={String(inherited)}
        onFocus={() => setEditing(String(effective))}
        onBlur={() => setEditing(null)}
        onChange={(e) => {
          setEditing(e.target.value);
          onChange(numberField(e.target.value));
        }}
      />
    </div>
  );
}
