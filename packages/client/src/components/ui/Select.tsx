import { ChevronsUpDown, Check, RotateCcw } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { Popover, MenuItem } from "./Popover.js";
import { Tooltip } from "./Tooltip.js";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  hint?: string;
  /**
   * A heading to list this option under, drawn where the group changes — so
   * options sharing one must be contiguous. Ungrouped options above the first
   * heading stay headless.
   */
  group?: string;
}

/**
 * The "inherit" row of a select over a LAYERED value — one whose `value` may be
 * a pin the human set or the answer inherited from the project / app. Rendered
 * first, above the options, so the way back to inheriting is as reachable as
 * any pin: a layered control with no such row is a one-way door (see
 * `showInjectedContext`, which had exactly that bug).
 */
export interface SelectInherit {
  /** e.g. "Inherit · High" or "Use default · Plan". */
  label: string;
  /** Where the inherited value comes from, e.g. "from your app settings". */
  hint?: string;
  /** True when `value` IS the inherited one (no pin), so this row is the active one. */
  active: boolean;
  onSelect: () => void;
}

export interface SelectProps<T extends string> {
  options: SelectOption<T>[];
  value: T;
  onChange: (v: T) => void;
  /** Present for a layered value — see {@link SelectInherit}. */
  inherit?: SelectInherit;
  label?: string;
  leftIcon?: ReactNode;
  className?: string;
  align?: "start" | "end";
  width?: number;
  /**
   * How much room the trigger is allowed to take (the composer's toolbar picks
   * this by measurement — see lib/composerFit):
   *   `lg` the full chip — `label` prefix, value, chevron
   *   `md` icon + value only; the prefix and chevron are the first things a
   *        cramped row can afford to lose, because the value is the point
   *   `sm` icon only, with everything else in the hover tooltip
   * Defaults to `lg`, which is every Select outside the composer.
   */
  size?: "lg" | "md" | "sm";
  /** Extra height for touch — the composer's phone row, where 24px is unhittable. */
  touch?: boolean;
}

/** A compact dropdown-select styled as a subtle chip button. */
export function Select<T extends string>({
  options,
  value,
  onChange,
  label,
  leftIcon,
  className,
  align = "start",
  width = 180,
  size = "lg",
  touch = false,
  inherit,
}: SelectProps<T>) {
  const current = options.find((o) => o.value === value);
  // The source rides in the tooltip when the value is inherited, so a cramped
  // control still says "High · from your app settings" on hover.
  const tip = [label, current?.label ?? value, inherit?.active ? inherit.hint : undefined]
    .filter(Boolean)
    .join(" · ");
  const iconOnly = size === "sm";
  return (
    <Popover
      align={align}
      width={width}
      className="p-1"
      trigger={({ open, toggle }) => {
        const btn = (
          <button
            // Inside a <form> an untyped button is a submit button: opening the
            // integration-token "Expires" picker minted the token on the spot.
            type="button"
            onClick={toggle}
            aria-expanded={open}
            // Any size below `lg` has dropped the `label` prefix, so the button
            // reads as a bare value ("Medium") with nothing saying which knob it
            // is. The tooltip can't supply that — it's hover/focus chrome in a
            // portal, not an accessible name.
            aria-label={size === "lg" ? undefined : tip}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border border-line bg-panel-2 " +
                "text-sm font-medium text-secondary transition-colors hover:border-line-strong hover:text-primary " +
                "[&_svg]:size-3.5",
              touch ? "h-8" : "h-6",
              iconOnly ? "justify-center px-1.5" : "px-2",
              open && "border-line-strong text-primary",
              className,
            )}
          >
            {leftIcon && <span className="text-muted">{leftIcon}</span>}
            {!iconOnly && (
              <>
                {size === "lg" && label && <span className="text-faint">{label}</span>}
                {/* Only when there IS one: an empty span still takes a `gap-1.5`
                    slot, which is 6px of a row that shrank to save exactly that.
                    Most option sets (EFFORT_OPTIONS among them) carry no icons. */}
                {current?.icon && <span className="text-primary">{current.icon}</span>}
                <span className="truncate">{current?.label ?? value}</span>
                {size === "lg" && <ChevronsUpDown className="ml-auto text-faint" />}
              </>
            )}
            {iconOnly && !leftIcon && current?.icon && (
              <span className="text-primary">{current.icon}</span>
            )}
          </button>
        );
        // `md` keeps the tooltip too: it drops the "effort ·" prefix, so the
        // hover is the only thing left saying WHICH knob the value belongs to.
        return size === "lg" ? btn : <Tooltip label={tip}>{btn}</Tooltip>;
      }}
    >
      {(close) => (
        <div className="flex flex-col">
          {inherit && (
            <>
              <MenuItem
                icon={<RotateCcw />}
                hint={inherit.hint}
                active={inherit.active}
                onClick={() => {
                  inherit.onSelect();
                  close();
                }}
              >
                <span className="flex items-center gap-2">
                  {inherit.label}
                  {inherit.active && <Check className="size-3 text-accent" />}
                </span>
              </MenuItem>
              <div className="my-1 h-px bg-line" />
            </>
          )}
          {options.map((o, i) => (
            <Fragment key={o.value}>
              {o.group && o.group !== options[i - 1]?.group && (
                <div role="presentation" className="px-2 pb-0.5 pt-1.5 text-2xs font-medium text-faint">
                  {o.group}
                </div>
              )}
              <MenuItem
                icon={o.icon}
                hint={o.hint}
                // With an inherit row, only a PIN is "active": the inherited value
                // is marked on its own row, so the list never shows two checks.
                active={o.value === value && !inherit?.active}
                onClick={() => {
                  onChange(o.value);
                  close();
                }}
              >
                <span className="flex items-center gap-2">
                  {o.label}
                  {o.value === value && !inherit?.active && <Check className="size-3 text-accent" />}
                </span>
              </MenuItem>
            </Fragment>
          ))}
        </div>
      )}
    </Popover>
  );
}
