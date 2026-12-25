/**
 * What stands where something about a PR has not been read yet, or could not be.
 * An empty place would say there is nothing, which nobody knows at that point.
 */
import { AlertTriangle } from "lucide-react";
import { Button } from "../ui/Button.js";
import { Spinner } from "../ui/Spinner.js";
import type { PrLoad } from "../../stores/prs.js";

export function LoadNote({ load, loading, failed }: { load?: PrLoad; loading: string; failed: string }) {
  if (!load?.failed) {
    return (
      <p role="status" className="flex items-center gap-2 px-1.5 py-1 text-xs text-muted">
        <Spinner size={12} /> {loading}
      </p>
    );
  }
  return (
    <div role="alert" className="flex items-center gap-2 px-1.5 text-xs text-secondary">
      <AlertTriangle className="size-3.5 shrink-0 text-warn" />
      <span className="min-w-0 flex-1">{failed}</span>
      <Button variant="subtle" size="sm" onClick={load.retry}>
        Try again
      </Button>
    </div>
  );
}
