import { Eye, Hand, MonitorPlay } from "lucide-react";
import type { BrowserMcpServer } from "@dispatch/shared";
import { cn } from "../../lib/cn.js";
import { useBrowserLive, useBrowserPreview } from "../../stores/browserPreview.js";
import { Button } from "../ui/Button.js";

/**
 * "Live" in the chat header while the chat has a browser up — the way into
 * the preview from anywhere in the transcript. Renders nothing otherwise, and
 * fetches nothing: it reads the probe `useBrowserProbe` keeps current.
 *
 * When the agent is asking for a human (`controlRequests`) it stops being a
 * status and becomes a call to action, in the accent and pulsing.
 */
export function BrowserBadge({ chatId, compact }: { chatId: string; compact: boolean }) {
  const live = useBrowserLive(chatId);
  const requested = useBrowserPreview((s) => !!s.controlRequests[chatId]);
  const showing = useBrowserPreview((s) => s.open?.chatId === chatId);
  const request = useBrowserPreview((s) => s.controlRequests[chatId]);
  if (!live) return null;
  const toggle = () => {
    const s = useBrowserPreview.getState();
    if (showing) s.close();
    else s.openPreview(chatId, request?.server ?? null);
  };
  const label = requested ? "The agent is asking you to take over its browser" : "Watch the agent's browser live";
  return (
    <Button
      size={compact ? "md" : "sm"}
      variant={requested ? "primary" : "ghost"}
      onClick={toggle}
      aria-label={label}
      aria-pressed={showing}
      title={label}
      leftIcon={requested ? <Hand /> : <MonitorPlay />}
      className={cn(
        "gap-1.5",
        !requested && "border-success/40 text-success hover:text-success",
        showing && !requested && "bg-success-ghost",
        requested && "cm-anim-ring",
        compact && "px-2.5",
      )}
    >
      {!compact && (
        <>
          <span aria-hidden className="relative flex size-1.5">
            <span className="absolute inline-flex size-full animate-ping rounded-full bg-current opacity-60" />
            <span className="relative inline-flex size-1.5 rounded-full bg-current" />
          </span>
          {requested ? "Take over" : "Live"}
        </>
      )}
    </Button>
  );
}

/**
 * "Watch live" on a `mcp__playwright__*` / `mcp__chrome-devtools__*` tool row,
 * shown only while that server's browser is up — and not while this chat's
 * preview is already open, which is also when the transcript is squeezed
 * narrowest: there the extra button pushed the row's duration and status chip
 * on top of each other. In a narrow row otherwise the label goes and the eye
 * stays.
 */
export function WatchLiveButton({ chatId, server }: { chatId: string; server: BrowserMcpServer }) {
  const live = useBrowserLive(chatId, server);
  const watching = useBrowserPreview((s) => s.open?.chatId === chatId);
  if (!live || watching) return null;
  return (
    <Button
      variant="ghost"
      onClick={() => useBrowserPreview.getState().openPreview(chatId, server)}
      title="Watch this browser live"
      aria-label="Watch live"
      leftIcon={<Eye />}
      className="mr-1.5 shrink-0 text-success hover:text-success @max-md/toolrow:px-1.5"
    >
      <span className="@max-md/toolrow:hidden">Watch live</span>
    </Button>
  );
}
