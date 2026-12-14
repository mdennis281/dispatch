/**
 * BrowserWindow — the agent's browser in a window of its own. `main.tsx`
 * mounts this INSTEAD of the app when the URL carries
 * `?browser=<chatId>/<server>`, the way `?artifact=` mounts ArtifactWindow:
 * same bundle, same origin, same auth, none of the shell.
 *
 * Stateless, unlike the artifact window: a viewer writes nothing anywhere, so
 * there is no hand-back protocol and several windows may watch at once. It has
 * its own socket (main.tsx starts live data for it), so `chat-browser` keeps
 * its status current exactly as it does in the app.
 */
import { useEffect, useMemo, useState } from "react";
import { MonitorPlay } from "lucide-react";
import type { BrowserMcpServer } from "@dispatch/shared";
import { cn } from "../../lib/cn.js";
import { BROWSER_SERVER_LABEL, browserWindowUrl, parseBrowserWindowParams, targetLabel } from "../../lib/browserPreview.js";
import { useWindowControlsOverlay } from "../../lib/windowControls.js";
import { Notice } from "../artifacts/ArtifactViewer.js";
import { BrowserSurface, useBrowserSelection } from "./BrowserSurface.js";
import { useBrowserProbe } from "./useBrowserProbe.js";

export function BrowserWindow() {
  const target = useMemo(() => parseBrowserWindowParams(location.search), []);
  if (!target) {
    return (
      <div className="flex h-dvh flex-col bg-surface text-primary">
        <Notice tone="danger">This window&rsquo;s address doesn&rsquo;t name a chat&rsquo;s browser.</Notice>
      </div>
    );
  }
  return <BrowserWindowView chatId={target.chatId} initialServer={target.server} />;
}

function BrowserWindowView({ chatId, initialServer }: { chatId: string; initialServer: BrowserMcpServer }) {
  const [server, setServer] = useState<BrowserMcpServer>(initialServer);
  const [targetId, setTargetId] = useState<string | null>(null);
  const wco = useWindowControlsOverlay();
  useBrowserProbe(chatId);
  const sel = useBrowserSelection(chatId, server, targetId, true);
  const title = sel.kind === "live" ? targetLabel(sel.target) : `${BROWSER_SERVER_LABEL[server]} browser`;

  // The OS window and taskbar entry are the only places this window's name
  // shows, and with the overlay up there is no title bar to show it at all.
  useEffect(() => {
    document.title = `${title} — Dispatch`;
  }, [title]);

  const pick = (s: BrowserMcpServer, id: string | null) => {
    setServer(s);
    setTargetId(id);
    // The server lives in the URL so a reload (or the OS restoring the
    // window) comes back to the same browser.
    if (s !== server) history.replaceState(null, "", browserWindowUrl({ chatId, server: s }, location.origin));
  };

  return (
    <div className="flex h-dvh flex-col bg-surface text-primary">
      <header
        className={cn(
          "flex shrink-0 border-b border-line bg-surface",
          // As in ArtifactWindow: with the overlay this bar IS the title bar.
          wco ? "cm-titlebar cm-artifact-titlebar" : "px-2 [--ab-line:2.5rem]",
        )}
      >
        <div className="flex h-(--ab-line) min-w-0 flex-1 items-center gap-1.5">
          <span className="flex size-6 shrink-0 items-center justify-center text-accent-hi [&_svg]:size-3.5">
            <MonitorPlay />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-primary" title={title}>
            {title}
          </span>
        </div>
      </header>
      <BrowserSurface chatId={chatId} server={server} targetId={targetId} onPick={pick} strictServer />
    </div>
  );
}
