import { useEffect, type ReactNode } from "react";
import { Maximize2, Minimize2, SquareArrowOutUpRight, X } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { useLayout } from "../../stores/layout.js";
import { IconButton } from "../ui/IconButton.js";

/**
 * The slot beside the transcript that the artifact pane and the browser
 * preview pane share — one at a time; each store closes the other.
 *
 * At `lg` it is a column BESIDE the transcript, because the point of both is
 * to look at something while talking about it, and the right panel's 360px is
 * too narrow for a page. "Expand" lets it cover the transcript. Below `lg`
 * there is no room to share, so it is always a full sheet over the main area.
 *
 * Escape closes it only when it is covering the transcript (a sheet): beside
 * the chat, Escape belongs to whatever has focus there.
 */
export function SidePaneSlot({
  label,
  expanded,
  onClose,
  children,
}: {
  label: string;
  expanded: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const mode = useLayout((s) => s.mode);
  const sheet = mode !== "lg" || expanded;

  useEffect(() => {
    if (!sheet) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet, onClose]);

  return (
    <section
      aria-label={label}
      className={cn(
        "border-line bg-surface",
        sheet ? "absolute inset-0 z-30" : "relative w-[46%] min-w-[420px] max-w-[960px] shrink-0 border-l",
      )}
    >
      {children}
    </section>
  );
}

/**
 * The pane's title row: an icon, a title, the pane's own controls, then the
 * window buttons every side pane has — pop out (never on a phone, where
 * `window.open` is just another tab and the pane is already the whole
 * screen), expand (only at `lg`, where there is something to expand OVER) and
 * close.
 */
export function SidePaneHeader({
  icon,
  iconTone = "accent",
  title,
  children,
  onPopOut,
  popOutTip = "Open in window",
  expanded,
  onToggleExpand,
  onClose,
}: {
  icon: ReactNode;
  iconTone?: "accent" | "muted";
  title: string;
  children?: ReactNode;
  onPopOut?: () => void;
  popOutTip?: string;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onClose: () => void;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line px-2">
      <span
        className={cn(
          "flex size-6 shrink-0 items-center justify-center [&_svg]:size-3.5",
          iconTone === "accent" ? "text-accent-hi" : "text-muted",
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-primary" title={title}>
        {title}
      </span>
      {children}
      {onPopOut && (
        <IconButton tip={popOutTip} onClick={onPopOut} className="max-sm:hidden">
          <SquareArrowOutUpRight />
        </IconButton>
      )}
      {onToggleExpand && (
        <IconButton tip={expanded ? "Restore" : "Expand"} onClick={onToggleExpand} className="max-lg:hidden">
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      )}
      <IconButton tip="Close" onClick={onClose}>
        <X />
      </IconButton>
    </div>
  );
}
