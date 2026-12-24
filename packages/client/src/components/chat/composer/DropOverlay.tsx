import type { ReactNode } from "react";
import { FileCode2, Paperclip } from "lucide-react";
import { cn } from "../../../lib/cn.js";
import type { DropIntent } from "../../../lib/dropPaths.js";

/**
 * What the drop overlay promises, per outcome. Phrased as the result the user
 * gets, not the mechanism: "insert its path" is checkable against what lands in
 * the box a moment later, "read via webUtils" is not.
 */
const DROP_COPY: Record<Exclude<DropIntent, null>, { icon: ReactNode; title: string; hint: string }> =
  {
    upload: {
      icon: <Paperclip />,
      title: "Drop to attach",
      hint: "the file is uploaded and sent with your message",
    },
    path: {
      icon: <FileCode2 />,
      title: "Drop to insert the file path",
      hint: "The agent reads the file itself — nothing is uploaded",
    },
  };

/**
 * The mid-drag overlay. Covers the composer so the promise is unmissable, and
 * is `pointer-events-none` so it can't eat the drop it's advertising or bounce
 * the dragleave/dragenter pair underneath it.
 */
export function DropOverlay({ intent, armed }: { intent: Exclude<DropIntent, null>; armed: boolean }) {
  const copy = DROP_COPY[intent];
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 rounded-lg",
        "border-2 border-dashed transition-colors duration-150",
        armed
          ? "border-accent bg-panel-2/95"
          : "border-accent-line bg-panel-2/80",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2 text-base font-medium transition-colors",
          armed ? "text-accent-hi" : "text-secondary",
          "[&_svg]:size-4",
        )}
      >
        {copy.icon}
        {copy.title}
      </div>
      <div className="px-4 text-center text-xs text-faint">{copy.hint}</div>
    </div>
  );
}
