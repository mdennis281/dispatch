/**
 * Whose browser is on a preview port? Answered from the process table, for
 * {@link BrowserPreviewService}, which must not hand a human another chat's.
 */
import type { BrowserProcessCheck } from "./browser-preview.js";
import type { ProcessTracker } from "./process-tracker.js";

// Attributes the Chrome on a preview port to the server that launched it
// (see `BrowserPreviewService.host`). The tracker's latest table first,
// and one fresh read only when that misses — a browser launched since the
// last sweep — so a click on the header badge costs a sweep at most.
export async function browserProcessOwner(
  processTracker: Pick<ProcessTracker, "latest" | "read">,
  d: Parameters<BrowserProcessCheck>[0],
): ReturnType<BrowserProcessCheck> {
  if (!d.pid || !d.port) return "unknown";
  const flag = `--remote-debugging-port=${d.port}`;
  const ours = (snap: { children: Map<number, number[]>; byPid: Map<number, { commandLine?: string }> }) =>
    (snap.children.get(d.pid!) ?? []).some((pid) => snap.byPid.get(pid)?.commandLine?.includes(flag));
  const latest = processTracker.latest();
  if (latest && ours(latest)) return "ours";
  const fresh = await processTracker.read(true).catch(() => undefined);
  if (!fresh?.rows.length) return "unknown";
  if (ours(fresh)) return "ours";
  // No command lines at all means this platform's table can't say.
  return fresh.rows.some((r) => r.commandLine) ? "absent" : "unknown";
}
