import { useEffect } from "react";
import { MonitorPlay } from "lucide-react";
import type { BrowserMcpServer } from "@dispatch/shared";
import { BROWSER_SERVER_LABEL, browserWindowName, browserWindowUrl, targetLabel } from "../../lib/browserPreview.js";
import { artifactWindowFeatures, isInstalledWindow } from "../../lib/artifactWindow.js";
import { useBrowserPreview, type OpenBrowserPreview } from "../../stores/browserPreview.js";
import { useNotices } from "../../stores/notices.js";
import { RegionErrorBoundary } from "../ErrorBoundary.js";
import { SidePaneHeader, SidePaneSlot } from "../layout/SidePane.js";
import { BrowserSurface, useBrowserSelection } from "./BrowserSurface.js";

/**
 * The browser preview in the side slot it shares with the artifact pane (see
 * {@link SidePaneSlot}). Mounted only while open, and the stream only while
 * mounted — closing the pane closes the socket.
 *
 * Like the artifact pane it only ever shows the chat on screen: switching chats
 * with it open closes it rather than leaving one chat's browser beside
 * another's conversation.
 */
export function BrowserPaneHost({ chatId }: { chatId: string }) {
  const open = useBrowserPreview((s) => s.open);
  const expanded = useBrowserPreview((s) => s.expanded);
  const close = useBrowserPreview((s) => s.close);

  useEffect(() => {
    if (open && open.chatId !== chatId) close();
  }, [open, chatId, close]);

  if (!open || open.chatId !== chatId) return null;
  return (
    <SidePaneSlot label="Live browser" expanded={expanded} onClose={close}>
      <RegionErrorBoundary scope="browser preview" resetKey={chatId}>
        <BrowserPane open={open} />
      </RegionErrorBoundary>
    </SidePaneSlot>
  );
}

function BrowserPane({ open }: { open: OpenBrowserPreview }) {
  const { chatId } = open;
  const expanded = useBrowserPreview((s) => s.expanded);
  const setExpanded = useBrowserPreview((s) => s.setExpanded);
  const close = useBrowserPreview((s) => s.close);
  const pick = useBrowserPreview((s) => s.pick);
  const sel = useBrowserSelection(chatId, open.server, open.targetId, open.strict);
  const server = sel.kind === "unknown" || sel.kind === "absent" ? open.server : sel.server;

  const title = sel.kind === "live" ? targetLabel(sel.target) : server ? `${BROWSER_SERVER_LABEL[server]} browser` : "Live browser";

  const popOut = () => {
    if (!server) return;
    // The pane's job is done once the window has it: two viewers of one page
    // are harmless, but a hidden second stream is bandwidth for nothing.
    if (openBrowserWindow(chatId, server)) close();
    else {
      useNotices.getState().push({
        level: "error",
        text: "The browser blocked the new window — allow pop-ups for this site and try again.",
      });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      <SidePaneHeader
        icon={<MonitorPlay />}
        title={title}
        onPopOut={server ? popOut : undefined}
        expanded={expanded}
        onToggleExpand={() => setExpanded(!expanded)}
        onClose={close}
      />
      <BrowserSurface chatId={chatId} server={open.server} targetId={open.targetId} onPick={pick} strictServer={open.strict} />
    </div>
  );
}

/**
 * Open (or focus) the pop-out viewer for one chat's server. Unlike an
 * artifact's window there is no single-live-view bookkeeping: a viewer holds no
 * state, so several on one page are fine — the window NAME only makes a
 * second click on the same browser focus the window that already shows it.
 */
export function openBrowserWindow(chatId: string, server: BrowserMcpServer): boolean {
  const target = { chatId, server };
  const win = window.open(
    browserWindowUrl(target, location.origin),
    browserWindowName(target),
    artifactWindowFeatures(isInstalledWindow()),
  );
  if (!win) return false;
  win.focus();
  return true;
}
