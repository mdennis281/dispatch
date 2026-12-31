import type { ComponentType, ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { ActiveRail } from "./ActiveRail.js";

/** One control: a page of the project, which a second press leaves. */
export function NavButton({
  icon: Icon,
  label,
  tally,
  active,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  /** At the right edge: a {@link NavCount}, if anything. */
  tally?: ReactNode;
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
      {tally}
    </button>
  );
}

export function NavCount({ count }: { count: number }) {
  return <span className="cm-mono !text-2xs text-faint">{count}</span>;
}
