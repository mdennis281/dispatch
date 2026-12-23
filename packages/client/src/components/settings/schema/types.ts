/**
 * The setting type system: every control on the app settings page is ONE of
 * these, declared once and rendered by `SettingRow`.
 *
 * Settings used to be hand-written JSX per section, so the only thing a search
 * could match was the section's own label and a paragraph of keywords someone
 * remembered to keep in step with the page. Searching "effort" found the Chat
 * section and left you to hunt for the box; searching "reviewer effort" found
 * nothing, because the words lived in two sections' keyword strings. A
 * declared setting carries its own label, description and keywords, so the
 * search can land on the control itself — and render it, live, beside the
 * matching controls from every other section.
 *
 * The simple kinds (boolean, number, text, textarea, select, segmented) are
 * fully standard: a definition supplies metadata plus a `useControl` hook that
 * binds a value, and the row draws the label, description, hint and control
 * the same way everywhere. Anything richer — a token list, a chord recorder,
 * a per-model slider grid — is `custom`: it still has a label, description and
 * keywords (so it is still searchable and still headed like its neighbours),
 * and brings its own body.
 */
import type { ComponentType, ReactNode } from "react";
import type { AppSettings, HarnessInfo } from "../../../lib/api.js";
import type { Segment } from "../../ui/SegmentedControl.js";
import type { SelectOption } from "../../ui/Select.js";
import type { AppSettingsSection } from "../../../stores/view.js";
import type { SubscriptionStatus, TerminalBackendInfo } from "@dispatch/shared";

/* ------------------------------------------------------------ the binding */

/**
 * What a setting's `useControl` hook returns: the value, how to change it, and
 * whatever about it is live right now. `null` means "not loaded yet" (the
 * server draft hasn't arrived) — the row renders its label with a placeholder
 * rather than a control that would edit nothing.
 */
export interface ControlState<T> {
  value: T;
  set: (v: T) => void;
  /** Shown but inert — dimmed, because a master switch above it is off. */
  disabled?: boolean;
  /** Small print right of the label: units, what a blank box means. */
  hint?: string;
  /** A live consequence under the description — a warning, a worked example. */
  note?: ReactNode;
  /** The current value is invalid, and why. */
  error?: string | null;
}

/**
 * Where a setting's value lives, because it decides whether the Save bar
 * applies — and "I changed it and Save did nothing" is the question this
 * badge exists to pre-empt.
 *
 *   - `draft`   — server-side `AppSettings`; saves with the bar (the default).
 *   - `browser` — this browser's localStorage; applies on click, this device only.
 *   - `instant` — its own endpoint; applies on click, for every device.
 */
export type SettingScope = "draft" | "browser" | "instant";

/**
 * What `visible` predicates read. Built once per render by `useSettingsEnv`,
 * NOT a hook per setting: the search has to know which settings exist before
 * it renders any of them, or a section would be listed as a hit and then show
 * nothing under its heading.
 */
export interface SettingsEnv {
  draft: AppSettings | null;
  /** Providers registered with the server right now. */
  harnesses: HarnessInfo[];
  /** Whether the provider is registered — false until the list has loaded. */
  providerRegistered: (id: string) => boolean;
  accounts: SubscriptionStatus[];
  terminalBackends: readonly TerminalBackendInfo[];
}

interface SettingMeta {
  /** Stable, dotted: `<section>.<thing>`. Also the DOM anchor a search result scrolls to. */
  id: string;
  label: string;
  /** One or two sentences. Searched, and shown under the label. */
  description?: string;
  /** Words someone would type looking for this that the label and description don't contain. */
  keywords?: string;
  scope?: SettingScope;
  /**
   * Whether a viewer (read-only account) may change it. Defaults to true for
   * `browser` scope and false otherwise: the server refuses a viewer every
   * write (viewer-policy.ts), and what lives in this browser never reaches it.
   */
  viewerEditable?: boolean;
  /** Whether this setting exists here at all (its provider isn't installed, its parent is off). */
  visible?: (env: SettingsEnv) => boolean;
}

/* -------------------------------------------------------------- the kinds */

export interface BooleanSetting extends SettingMeta {
  kind: "boolean";
  useControl: () => ControlState<boolean> | null;
  /** The switch's own text. Defaults to On / Off. */
  onLabel?: string;
  offLabel?: string;
}

export interface NumberSetting extends SettingMeta {
  kind: "number";
  /** `undefined` is the blank box — which always means "the default", never zero. */
  useControl: () => (ControlState<number | undefined> & { placeholder?: string }) | null;
}

export interface TextSetting extends SettingMeta {
  kind: "text";
  useControl: () => (ControlState<string> & { placeholder?: string }) | null;
  inputType?: "text" | "time" | "url";
  mono?: boolean;
}

export interface TextAreaSetting extends SettingMeta {
  kind: "textarea";
  useControl: () => (ControlState<string> & { placeholder?: string }) | null;
  rows?: number;
  maxLength?: number;
}

export interface SelectSetting extends SettingMeta {
  kind: "select";
  useControl: () => (ControlState<string> & { options: SelectOption<string>[] }) | null;
  /** Popover width, px. */
  width?: number;
}

export interface SegmentedSetting extends SettingMeta {
  kind: "segmented";
  useControl: () => (ControlState<string> & { segments: Segment<string>[] }) | null;
}

/**
 * Anything that isn't one value in one control. `layout`:
 *   - `row`   — label and description left, the component right (a pair of buttons).
 *   - `block` — label and description above, the component full width below (a list).
 *   - `bare`  — the component draws its own heading (a card that IS a heading
 *               plus controls); the row only supplies the anchor and spacing.
 */
export interface CustomSetting extends SettingMeta {
  kind: "custom";
  Component: ComponentType;
  layout?: "row" | "block" | "bare";
  /** The row's live small print — the parts of `ControlState` that aren't a value. */
  useAnnotations?: () => Pick<ControlState<unknown>, "disabled" | "hint" | "note" | "error">;
}

export type SettingDef =
  | BooleanSetting
  | NumberSetting
  | TextSetting
  | TextAreaSetting
  | SelectSetting
  | SegmentedSetting
  | CustomSetting;

export type SettingKind = SettingDef["kind"];

/* ---------------------------------------------------------- the structure */

/** A run of settings under one sub-heading inside a section. */
export interface SettingGroup {
  /** Omitted for a section's opening run, which the section heading already names. */
  title?: string;
  description?: string;
  settings: SettingDef[];
}

/** One section's settings, in the order the page shows them. */
export interface SectionSettings {
  section: AppSettingsSection;
  groups: SettingGroup[];
}

/* ------------------------------------------------------------ constructors */

/**
 * Typed constructors, so a definition reads as what it is (`select({...})`) and
 * a `select<Effort>` can keep its narrow value type at the definition site
 * while the registry holds them all as one union.
 */
export const boolean = (d: Omit<BooleanSetting, "kind">): BooleanSetting => ({ kind: "boolean", ...d });
export const number = (d: Omit<NumberSetting, "kind">): NumberSetting => ({ kind: "number", ...d });
export const text = (d: Omit<TextSetting, "kind">): TextSetting => ({ kind: "text", ...d });
export const textarea = (d: Omit<TextAreaSetting, "kind">): TextAreaSetting => ({ kind: "textarea", ...d });
export const custom = (d: Omit<CustomSetting, "kind">): CustomSetting => ({ kind: "custom", ...d });

export function select<T extends string>(
  d: Omit<SelectSetting, "kind" | "useControl"> & {
    useControl: () => (ControlState<T> & { options: SelectOption<T>[] }) | null;
  },
): SelectSetting {
  return { kind: "select", ...(d as unknown as Omit<SelectSetting, "kind">) };
}

export function segmented<T extends string>(
  d: Omit<SegmentedSetting, "kind" | "useControl"> & {
    useControl: () => (ControlState<T> & { segments: Segment<T>[] }) | null;
  },
): SegmentedSetting {
  return { kind: "segmented", ...(d as unknown as Omit<SegmentedSetting, "kind">) };
}

export const group = (title: string | undefined, settings: SettingDef[], description?: string): SettingGroup => ({
  ...(title ? { title } : {}),
  ...(description ? { description } : {}),
  settings,
});
