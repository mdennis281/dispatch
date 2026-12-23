/**
 * One setting, drawn the same way wherever it appears — its own section or a
 * search result. The row owns the label, description, hint, scope badge and
 * error; the kind decides only the control.
 *
 * Two shapes, chosen by kind: a ROW (label left, control right) for anything
 * whose control is narrow — a switch, a select, a number — and a STACK (label
 * above, control full width) for anything that needs the width: free text, a
 * list, a custom block. A number box beside its label and a URL field under
 * its label are both the right answer; one layout for both is wrong for one.
 */
import type { ReactNode } from "react";
import { TextArea, TextInput } from "../../sidebar/Modal.js";
import { SegmentedControl } from "../../ui/SegmentedControl.js";
import { Select } from "../../ui/Select.js";
import { Switch } from "../../ui/Switch.js";
import { cn } from "../../../lib/cn.js";
import { numberField } from "../../../lib/format.js";
import { ReadOnlyDisabled } from "../../ui/ReadOnly.js";
import { useReadOnly } from "../../../stores/auth.js";
import type { CustomSetting, SettingDef, SettingScope } from "./types.js";

/** The DOM anchor a search result scrolls to. */
export const settingAnchor = (id: string) => `setting-${id.replace(/[^\w-]/g, "-")}`;

const SCOPE_BADGE: Partial<Record<SettingScope, { label: string; tip: string }>> = {
  browser: { label: "this browser", tip: "Saved in this browser only, and applies immediately." },
  instant: { label: "applies now", tip: "Saved as soon as you change it, for every device." },
};

export function SettingRow({ def }: { def: SettingDef }) {
  const readOnly = useReadOnly();
  const row = def.kind === "custom" ? <CustomRow def={def} /> : <TypedRow def={def} />;
  // Per row, not per section: one section can mix the two (Browser storage's
  // survey is this device's; its cache budgets are the server's), and a search
  // result mixes sections. The one "read-only" hint is the page's, not each row's.
  return readOnly && !viewerEditable(def) ? <ReadOnlyDisabled>{row}</ReadOnlyDisabled> : row;
}

export const viewerEditable = (def: SettingDef) => def.viewerEditable ?? def.scope === "browser";

const noAnnotations = (): ReturnType<NonNullable<CustomSetting["useAnnotations"]>> => ({});

function CustomRow({ def }: { def: CustomSetting }) {
  const { Component, layout = "block" } = def;
  // Stable per row for the same reason as TypedRow's `useControl`.
  const a = (def.useAnnotations ?? noAnnotations)();
  if (layout === "bare") {
    return (
      <div
        id={settingAnchor(def.id)}
        data-setting-id={def.id}
        className={cn("cm-setting py-2.5 transition-opacity", a.disabled && "pointer-events-none opacity-45")}
      >
        <Component />
      </div>
    );
  }
  return (
    <Frame def={def} stacked={layout === "block"} {...a}>
      <Component />
    </Frame>
  );
}

function TypedRow({ def }: { def: Exclude<SettingDef, { kind: "custom" }> }) {
  // One hook call per row, always the same one: a row is keyed by its setting
  // id, so `def` — and therefore which hook this is — never changes under it.
  const c = def.useControl();
  const stacked = def.kind === "text" || def.kind === "textarea";
  return (
    <Frame def={def} stacked={stacked} hint={c?.hint} note={c?.note} error={c?.error} disabled={c?.disabled}>
      {!c ? <span className="text-xs text-faint">Loading…</span> : <Control def={def} c={c as never} />}
    </Frame>
  );
}

function Control({ def, c }: { def: Exclude<SettingDef, { kind: "custom" }>; c: NonNullable<ReturnType<typeof def.useControl>> }) {
  switch (def.kind) {
    case "boolean": {
      const b = c as { value: boolean; set: (v: boolean) => void; disabled?: boolean };
      return (
        <Switch
          checked={b.value}
          onChange={b.set}
          disabled={b.disabled}
          ariaLabel={def.label}
          label={b.value ? (def.onLabel ?? "On") : (def.offLabel ?? "Off")}
        />
      );
    }
    case "number": {
      const n = c as { value: number | undefined; set: (v: number | undefined) => void; placeholder?: string; error?: string | null };
      return (
        <div className="w-32">
          <TextInput
            mono
            inputMode="numeric"
            aria-label={def.label}
            aria-invalid={n.error ? true : undefined}
            value={n.value != null ? String(n.value) : ""}
            onChange={(e) => n.set(numberField(e.target.value))}
            placeholder={n.placeholder}
          />
        </div>
      );
    }
    case "text": {
      const t = c as { value: string; set: (v: string) => void; placeholder?: string };
      return (
        <TextInput
          mono={def.mono}
          type={def.inputType ?? "text"}
          aria-label={def.label}
          value={t.value}
          onChange={(e) => t.set(e.target.value)}
          placeholder={t.placeholder}
          spellCheck={def.mono ? false : undefined}
        />
      );
    }
    case "textarea": {
      const t = c as { value: string; set: (v: string) => void; placeholder?: string };
      return (
        <TextArea
          rows={def.rows ?? 3}
          maxLength={def.maxLength}
          aria-label={def.label}
          value={t.value}
          onChange={(e) => t.set(e.target.value)}
          placeholder={t.placeholder}
        />
      );
    }
    case "select": {
      const s = c as NonNullable<ReturnType<typeof def.useControl>>;
      return (
        <Select
          width={def.width ?? 240}
          align="end"
          value={s.value}
          onChange={s.set}
          options={s.options}
        />
      );
    }
    case "segmented": {
      const s = c as NonNullable<ReturnType<typeof def.useControl>>;
      return <SegmentedControl size="md" value={s.value} onChange={s.set} segments={s.segments} />;
    }
  }
}

function Frame({
  def,
  stacked,
  hint,
  note,
  error,
  disabled,
  children,
}: {
  def: SettingDef;
  stacked: boolean;
  hint?: string;
  note?: ReactNode;
  error?: string | null;
  disabled?: boolean;
  children: ReactNode;
}) {
  const badge = def.scope ? SCOPE_BADGE[def.scope] : undefined;
  const text = (
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-sm font-medium text-primary">{def.label}</span>
        {badge && (
          <span title={badge.tip} className="text-2xs text-faint">
            {badge.label}
          </span>
        )}
        {hint && <span className="ml-auto text-2xs text-faint">{hint}</span>}
      </div>
      {def.description && <p className="mt-0.5 text-xs leading-snug text-muted">{def.description}</p>}
      {note && <div className="mt-1 text-xs leading-snug text-muted">{note}</div>}
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
  return (
    <div
      id={settingAnchor(def.id)}
      data-setting-id={def.id}
      className={cn(
        "cm-setting py-2.5 transition-opacity",
        stacked ? "space-y-2" : "flex flex-wrap items-center justify-between gap-x-4 gap-y-2",
        // Inert rather than hidden: the row says what it would do once its
        // parent switch is on, which is how you find out that it has one.
        disabled && "pointer-events-none opacity-45",
      )}
    >
      {text}
      <div className={stacked ? "min-w-0" : "shrink-0"}>{children}</div>
    </div>
  );
}
