import { useEffect, useRef } from "react";
import { useBrowserPreview } from "../../stores/browserPreview.js";
import { useConnection } from "../../stores/connection.js";
import { useChats } from "../../stores/chats.js";

/**
 * Keep one chat's browser-preview status current while it is on screen —
 * without polling. It probes:
 *
 *   • when the chat opens, and whenever the socket comes back: `chat-browser`
 *     only carries CHANGES, so a client that connected late (reload,
 *     reconnect, a chat opened after the event went by) must ask;
 *   • when the presence hint changes — the event says a browser appeared or
 *     the session ended; the probe says what is actually there;
 *   • when a turn ends in a chat that had one — the hint never notices the
 *     agent closing its browser, and the end of a turn is the cheapest moment
 *     that catches it before a human clicks a stale badge.
 */
export function useBrowserProbe(chatId: string): void {
  const presence = useBrowserPreview((s) => s.presence[chatId]);
  const connected = useConnection((s) => s.state === "open");
  const status = useChats((s) => s.byId[chatId]?.status);
  const hadBrowser = useRef(false);
  const presenceKey = presence?.join(",") ?? "";

  useEffect(() => {
    if (!connected) return;
    void useBrowserPreview.getState().probe(chatId);
  }, [chatId, connected, presenceKey]);

  useEffect(() => {
    const s = useBrowserPreview.getState();
    hadBrowser.current = (s.presence[chatId]?.length ?? 0) > 0 || (s.status[chatId]?.servers.length ?? 0) > 0;
    if (status === "running" || !hadBrowser.current || !connected) return;
    void s.probe(chatId);
    // `connected` deliberately absent: the effect above already probes on reconnect.
  }, [chatId, status]);
}
