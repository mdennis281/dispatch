import type { ComponentType } from "react";
import { cn } from "../../lib/cn.js";
import { ActiveRail } from "./ActiveRail.js";

/** One control: a page of the project, which a second press leaves. */
export function NavButton({
  icon: Icon,
  label,
  count,
  active,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  /** Right-aligned tally; hidden when undefined (never rendered as "0"). */
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "relative flex w-full items-center gap-2 px-2.5 py-1.5 text-sm font-medium transition-colors [&_svg]:size-3.5",
        active ? "bg-accent-ghost text-primary" : "text-secondary hover:bg-hover hover:text-primary",
      )}
    >
      {/* The same rail the selected chat row wears — one marker for "this is
          what you are looking at", wherever the selection happens to be. */}
      <ActiveRail active={active} />
      <Icon className={active ? "text-accent" : "text-muted"} />
      <span className="flex-1 text-left">{label}</span>
      {count !== undefined && (
        <span className="cm-mono !text-2xs text-faint">{count}</span>
      )}
    </button>
  );
}
