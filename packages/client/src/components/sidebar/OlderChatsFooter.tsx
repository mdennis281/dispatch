import { useState } from "react";
import { Button } from "../ui/Button.js";
import { useUnloadedChatCount } from "../../stores/chats.js";
import { loadOlderChats } from "../../lib/actions.js";

/**
 * "N older chats" — the one thing that keeps the load cap honest.
 *
 * The cap bounds what hydrates to the newest N per project (200 by default), and
 * without this the list just ends: on the install this was built for that is 674
 * chats of one project silently absent, which is indistinguishable from having
 * lost them. So the sidebar states the number and loads them on request.
 *
 * Renders nothing when there is nothing held back — see
 * {@link useUnloadedChatCount} for the four ways that happens.
 */
export function OlderChatsFooter({ projectId }: { projectId: string | null }) {
  const hidden = useUnloadedChatCount(projectId);
  const [loading, setLoading] = useState(false);
  if (!projectId || hidden === 0) return null;
  return (
    <Button
      variant="ghost"
      disabled={loading}
      onClick={() => {
        setLoading(true);
        // Caught, not reported: the footer simply stays, which is the honest
        // outcome of a failed load and re-offers the action. A notice for a
        // read that can be retried by clicking again is noise.
        //
        // Without the catch the rejection went to the server log as a crash of
        // this page, on top of the failed request logged there already.
        void loadOlderChats(projectId)
          .catch(() => {})
          .finally(() => setLoading(false));
      }}
      className="w-full justify-start px-2.5 text-xs !text-faint hover:!text-primary"
    >
      {loading ? "Loading…" : `${hidden} older chat${hidden === 1 ? "" : "s"}`}
    </Button>
  );
}
