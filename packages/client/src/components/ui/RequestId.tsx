import { Copy } from "lucide-react";
import { useCopyId } from "../../lib/useCopyId.js";
import { cn } from "../../lib/cn.js";
import { Button } from "./Button.js";

/**
 * The id that finds a failure in the server log, beside the failure. Spelled out
 * and not just a copy icon, because what people send is a screenshot.
 */
export function RequestId({ id, className }: { id: string; className?: string }) {
  const copy = useCopyId();
  return (
    <Button
      // Inline errors live inside forms, where a bare button submits.
      type="button"
      variant="link"
      leftIcon={<Copy />}
      aria-label={`Copy request id ${id}`}
      title="Find it with Settings → Server log, or dispatch logs --req"
      className={cn("cm-mono", className)}
      onClick={() => copy(id, "Request id")}
    >
      request {id}
    </Button>
  );
}
