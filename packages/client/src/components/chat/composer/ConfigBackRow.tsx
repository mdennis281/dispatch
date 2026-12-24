import { ChevronLeft } from "lucide-react";
import { cn } from "../../../lib/cn.js";
import { Button } from "../../ui/Button.js";

/**
 * The header of a drilled-into options page. Shared by the popover and the
 * sheet, which differ only in row height — the popover is aimed with a pointer,
 * the sheet with a thumb.
 */
export function ConfigBackRow({
  title,
  dense,
  onBack,
}: {
  title: string;
  dense: boolean;
  onBack: () => void;
}) {
  return (
    <div className="mb-1 flex items-center gap-1 border-b border-line-soft pb-1.5">
      <Button
        variant="ghost"
        onClick={onBack}
        leftIcon={<ChevronLeft />}
        className={dense ? "h-7 px-1.5 text-sm" : "h-11 px-2 text-base"}
      >
        Back
      </Button>
      <span className={cn("font-medium text-primary", dense ? "text-sm" : "text-base")}>
        {title}
      </span>
    </div>
  );
}
