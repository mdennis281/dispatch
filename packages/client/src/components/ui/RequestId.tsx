import { Copy } from "lucide-react";
import { useCopyId } from "../../lib/useCopyId.js";
import { cn } from "../../lib/cn.js";
import { IconButton } from "./IconButton.js";

/**
 * Copies the id that finds a failure in the server log, from beside an inline
 * error. It copies and does not navigate, unlike a toast: most inline errors sit
 * in a dialog or a half-filled form, which opening the log would leave behind.
 */
export function RequestId({ id, className }: { id: string; className?: string }) {
  const copy = useCopyId();
  return (
    <IconButton
      // Inside a form, where a bare button submits.
      type="button"
      tip={`Copy request id ${id}`}
      className={cn("shrink-0", className)}
      onClick={() => copy(id, "Request id")}
    >
      <Copy />
    </IconButton>
  );
}
