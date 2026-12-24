/** The rows above the box: messages already handed over, and why this chat cannot run. */
import { Cpu, Layers, TriangleAlert } from "lucide-react";
import { providerFor, type HarnessKind } from "@dispatch/shared";
import type { HarnessInfo } from "../../../lib/api.js";
import { Button } from "../../ui/Button.js";
import { Chip } from "../../ui/Chip.js";
import { SEND_MODE_ICON } from "../SendModeMenu.js";

/**
 * Two different states, deliberately worded as such: a steered message is
 * already inside the running turn's input and may be read at any moment, where a
 * withheld one has not been handed over at all and cannot be seen until the next
 * turn starts. One chip for both would make the difference between Steer and
 * Queue invisible at exactly the moment it matters.
 */
export function QueuedNotices({ queued, pending }: { queued: number; pending: number }) {
  return (
    <>
      {queued > 0 && (
        <div className="mb-2 flex items-center gap-2">
          <Chip tone="accent" icon={<Layers />}>
            {queued} steering
          </Chip>
          <span className="text-xs text-muted">
            {queued === 1 ? "message" : "messages"} will inject into the current turn
          </span>
        </div>
      )}
      {pending > 0 && (
        <div className="mb-2 flex items-center gap-2">
          <Chip icon={SEND_MODE_ICON.queue}>{pending} waiting</Chip>
          <span className="text-xs text-muted">
            {pending === 1 ? "message" : "messages"} will send when this turn finishes
          </span>
        </div>
      )}
    </>
  );
}

/**
 * Provider unavailable — a STATE, not a toast (#426). It used to flash
 * "x is unavailable; using claude" and quietly move the chat to Claude for good.
 * Now the chat stays on its provider and says why it can't run; it clears by
 * itself when the provider comes back, and the way out — another provider — is
 * offered right here.
 */
export function ProviderUnavailableNotice({
  message,
  switchable,
  onSwitch,
}: {
  message: string;
  switchable: HarnessInfo[];
  onSwitch: (kind: HarnessKind) => void;
}) {
  return (
    <div
      role="status"
      data-testid="provider-unavailable"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-warn-line bg-warn-ghost px-3 py-2 text-xs text-secondary [&_svg]:size-3.5"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <TriangleAlert className="shrink-0 text-warn" />
        <span className="min-w-0">
          {message}{" "}
          <span className="text-muted">
            {switchable.length
              ? "Switch provider to keep going, or bring this one back."
              : "No other provider is available — enable one in Settings → Plugins."}
          </span>
        </span>
      </span>
      {switchable.slice(0, 3).map((h) => (
        <Button key={h.kind} size="sm" leftIcon={<Cpu />} onClick={() => onSwitch(h.kind)}>
          Switch to {providerFor(h.kind).label}
        </Button>
      ))}
    </div>
  );
}
