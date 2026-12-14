import { Globe, Hand, MonitorPlay } from "lucide-react";
import type { BrowserTakeoverPayload, PermissionRow } from "@dispatch/shared";
import { RowShell } from "./RowShell.js";
import { Button } from "../../ui/Button.js";
import { Chip, type Tone } from "../../ui/Chip.js";
import { cn } from "../../../lib/cn.js";
import { useChats } from "../../../stores/chats.js";
import { useBrowserLive, useBrowserPreview } from "../../../stores/browserPreview.js";
import { attentionCardId } from "../../attention/focus.js";
import { rowHarnessLabel } from "../../../lib/harness.js";
import { takeoverCardState, takeoverResolvedText } from "../../../lib/browserTakeover.js";
import { TakeoverActions } from "../../browser/TakeoverActions.js";

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export interface BrowserTakeoverCardProps {
  row: PermissionRow;
  takeover: BrowserTakeoverPayload;
}

/**
 * A `request_browser_takeover` card: the agent wants the human to drive its
 * browser for a step only a person can do.
 *
 * The card grants nothing. Take-control lives in the viewer and is open to any
 * viewer at any time; this says why the agent wants it NOW, opens the viewer
 * on the right browser, and carries the two ways to hand back. While it is
 * pending the viewer and the header badge are made prominent too (the store's
 * `controlRequests`, raised from the same card).
 */
export function BrowserTakeoverCard({ row, takeover }: BrowserTakeoverCardProps) {
  const state = takeoverCardState(row);
  const open = state.kind === "open";
  const provider = rowHarnessLabel(row.harness, useChats((s) => s.byId[row.chatId]?.harness));
  const live = useBrowserLive(row.chatId, takeover.server);
  // Unprobed is not "down": only say the browser is gone once a probe said so.
  const probed = useBrowserPreview((s) => s.status[row.chatId] !== undefined);
  const showing = useBrowserPreview((s) => s.open?.chatId === row.chatId);

  const chip: { text: string; tone: Tone } =
    state.kind === "open"
      ? { text: "needs you", tone: "accent" }
      : state.kind === "resolved"
        ? state.outcome === "done"
          ? { text: "handed back", tone: "success" }
          : { text: "couldn't", tone: "danger" }
        : { text: "withdrawn", tone: "muted" };

  return (
    <RowShell
      gutter={
        <span
          className={cn(
            "flex size-6 items-center justify-center rounded-md ring-1 [&_svg]:size-3.5",
            open ? "bg-accent-ghost text-accent-hi ring-accent-line" : "bg-panel-2 text-muted ring-line",
          )}
        >
          <Hand />
        </span>
      }
    >
      <div
        id={attentionCardId(row.requestId)}
        className={cn(
          "overflow-hidden rounded-md border",
          open ? "border-accent-line bg-accent-ghost/20 cm-raise" : "border-line bg-panel-2/50",
        )}
      >
        <div className="flex items-start gap-2 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted">
              {provider} {open ? "is asking you to take over" : "asked you to take over"} its browser
            </p>
            <p className="whitespace-pre-wrap break-words text-base font-semibold text-primary">{takeover.reason}</p>
          </div>
          <Chip tone={chip.tone} className="mt-0.5 shrink-0">
            {chip.text}
          </Chip>
        </div>

        {open && (
          <div className="flex flex-col gap-2 border-t border-line-soft px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={showing ? "default" : "primary"}
                size="md"
                leftIcon={<MonitorPlay />}
                onClick={() => useBrowserPreview.getState().openPreview(row.chatId, takeover.server)}
              >
                {showing ? "Browser open" : "Open browser"}
              </Button>
              {takeover.page && (
                <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted" title={takeover.page.url}>
                  <Globe className="size-3.5 shrink-0" />
                  <span className="truncate">{takeover.page.title || hostOf(takeover.page.url)}</span>
                  <span className="cm-mono shrink-0 !text-2xs opacity-80">{hostOf(takeover.page.url)}</span>
                </span>
              )}
            </div>
            <p className="text-xs text-secondary">
              {probed && !live
                ? "The agent's browser isn't up right now — it may have closed it."
                : "Turn on Take control in the viewer, do it, then hand back here or from the viewer."}
            </p>
          </div>
        )}

        {open && (
          <div className="border-t border-line-soft bg-inset/60 px-3 py-2.5">
            <TakeoverActions chatId={row.chatId} requestId={row.requestId} />
          </div>
        )}

        {!open && (
          <div className="border-t border-line-soft px-3 py-2">
            <p className="break-words text-xs text-muted">
              {state.kind === "resolved" ? (
                <>
                  {takeoverResolvedText(state.outcome)}
                  {state.note ? (
                    <>
                      : <span className="text-secondary">“{state.note}”</span>
                    </>
                  ) : (
                    "."
                  )}
                </>
              ) : (
                state.why
              )}
            </p>
          </div>
        )}
      </div>
    </RowShell>
  );
}
